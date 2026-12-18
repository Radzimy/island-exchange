import type { Pool, PoolClient } from "pg";
import type { AgencyPools } from "../agencyPools.js";
import { inTransaction } from "../transaction.js";
import { appendAuditLog } from "./agencyAudit.js";
import {
  AgencyError,
  clean,
  findUinByBirthCertificate,
  required,
  toAllocatorChecks,
  withKnownUin,
  type ApprovalDecision,
} from "./agencyCommon.js";
import { findPermitFamily, supersedePermits } from "./immigration.js";
import { fullNameOf, recordIslanderEnded, recordIslanderGranted } from "./nprResidency.js";
import { recordParents } from "./relationships.js";
import { allocateUin, isCalendarDate, todayInTci } from "./uinAllocator.js";

/** Routes a person applies by alone. Families with permits apply by Grant. */
export const QUALIFYING_ROUTES = ["BORN_IN_TCI", "DESCENT"] as const;
export const RELATIVE_RELATIONS = ["PARENT", "GRANDPARENT", "GREAT_GRANDPARENT"] as const;

export interface IslanderApplication {
  qualifyingRoute: (typeof QUALIFYING_ROUTES)[number];
  firstName: string;
  middleName?: string | null;
  surname: string;
  sex: "M" | "F" | "U";
  dateOfBirth: string;
  address: string;
  motherUin?: string | null;
  fatherUin?: string | null;
  /** The Islander parent (BORN_IN_TCI) or the TCI-born ancestor (DESCENT). */
  relativeName: string;
  relativeRelation: (typeof RELATIVE_RELATIONS)[number];
  /** The applicant's own TCI birth certificate (BORN_IN_TCI) or the ancestor's (DESCENT). */
  birthCertificateNo: string;
}

interface ApplicationRow {
  application_no: string;
  qualifying_route: (typeof QUALIFYING_ROUTES)[number] | "GRANT" | "ADOPTION";
  family_ref: string | null;
  first_name: string;
  middle_name: string | null;
  surname: string;
  sex: string;
  date_of_birth: string;
  address: string;
  mother_uin: string | null;
  father_uin: string | null;
  birth_certificate_no: string | null;
  uin: string | null;
  status: "SUBMITTED" | "APPROVED" | "REJECTED";
}

export async function submitIslanderApplication(pools: AgencyPools, input: IslanderApplication) {
  if (!isCalendarDate(input.dateOfBirth) || input.dateOfBirth > todayInTci()) {
    throw new AgencyError(400, "dateOfBirth must be a valid YYYY-MM-DD date that is not in the future");
  }
  if (input.qualifyingRoute === "BORN_IN_TCI" && input.relativeRelation !== "PARENT") {
    throw new AgencyError(400, "A person born in the TCI qualifies through an Islander parent");
  }
  const firstName = required(input.firstName, "firstName");
  const surname = required(input.surname, "surname");
  const address = required(input.address, "address");
  const relativeName = required(input.relativeName, "relativeName");
  const birthCertificateNo = required(input.birthCertificateNo, "birthCertificateNo");

  const { id, applicationNo } = await nextApplicationNo(pools.islanderStatus);
  await pools.islanderStatus.query(
    `INSERT INTO islander_status_applications (
       id, application_no, qualifying_route, first_name, middle_name, surname, sex, date_of_birth,
       address, mother_uin, father_uin, relative_name, relative_relation, birth_certificate_no
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      id,
      applicationNo,
      input.qualifyingRoute,
      firstName,
      clean(input.middleName),
      surname,
      input.sex,
      input.dateOfBirth,
      address,
      clean(input.motherUin),
      clean(input.fatherUin),
      relativeName,
      input.relativeRelation,
      birthCertificateNo,
    ],
  );
  return { applicationNo, status: "SUBMITTED" as const };
}

async function nextApplicationNo(db: Pool | PoolClient): Promise<{ id: string; applicationNo: string }> {
  const seq = await db.query<{ id: string }>(
    "SELECT nextval(pg_get_serial_sequence('islander_status_applications', 'id')) AS id",
  );
  const id = seq.rows[0]!.id;
  return { id, applicationNo: `ISA-${todayInTci().slice(0, 4)}-${id.padStart(5, "0")}` };
}

/**
 * Applies by Grant for a permit holder and their endorsee family. Everyone's details
 * come from Immigration, and the whole family is later approved or rejected together.
 */
export async function submitFamilyGrant(pools: AgencyPools, permit: string) {
  const family = await findPermitFamily(pools, required(permit, "permitNo"));

  return inTransaction(pools.islanderStatus, async (client) => {
    const open = await client.query<{ uin: string; family_ref: string }>(
      `SELECT uin, family_ref FROM islander_status_applications
        WHERE uin = ANY($1) AND qualifying_route = 'GRANT' AND status = 'SUBMITTED'`,
      [family.map((member) => member.uin)],
    );
    if (open.rows[0]) {
      throw new AgencyError(409, `${open.rows[0].uin} is already part of application ${open.rows[0].family_ref}`);
    }

    const applicationNos: string[] = [];
    for (const member of family) {
      const { id, applicationNo } = await nextApplicationNo(client);
      applicationNos.push(applicationNo);
      await client.query(
        `INSERT INTO islander_status_applications (
           id, application_no, qualifying_route, family_ref, uin,
           first_name, middle_name, surname, sex, date_of_birth, address
         ) VALUES ($1,$2,'GRANT',$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          id,
          applicationNo,
          applicationNos[0],
          member.uin,
          member.first_name,
          member.middle_name,
          member.surname,
          member.sex,
          member.date_of_birth,
          member.address,
        ],
      );
    }
    return { applicationNo: applicationNos[0]!, status: "SUBMITTED" as const, people: family.length };
  });
}

/** Locks an application, with the rest of the family if it is a Grant. */
async function lockSubmitted(client: PoolClient, applicationNo: string): Promise<ApplicationRow[]> {
  const res = await client.query<ApplicationRow>(
    `SELECT * FROM islander_status_applications
      WHERE application_no = $1 OR family_ref = $1
      ORDER BY id
        FOR UPDATE`,
    [applicationNo],
  );
  const application = res.rows.find((row) => row.application_no === applicationNo);
  if (!application) throw new AgencyError(404, `Application ${applicationNo} not found`);
  if (application.family_ref && application.family_ref !== applicationNo) {
    throw new AgencyError(409, `${applicationNo} is decided with its family, under ${application.family_ref}`);
  }
  if (application.status !== "SUBMITTED") {
    throw new AgencyError(409, `Application ${applicationNo} is already ${application.status.toLowerCase()}`);
  }
  return res.rows;
}

/** Finds or issues the applicant's UIN, and refuses someone who already has a card. */
async function resolveUin(
  pools: AgencyPools,
  client: PoolClient,
  application: ApplicationRow,
  decision: ApprovalDecision,
  officerId: string,
): Promise<{ uin: string; outcome: string }> {
  // For DESCENT the certificate is the ancestor's, so it doesn't identify the applicant.
  const ownCertificate = application.qualifying_route === "BORN_IN_TCI" ? application.birth_certificate_no : null;
  const knownUin = application.uin ?? (await findUinByBirthCertificate(pools, ownCertificate));
  const source = application.uin ? "The permit" : `Birth certificate ${ownCertificate}`;

  const { uin, outcome } = await allocateUin(pools.nprNid, {
    idempotencyKey: `ISLANDER_STATUS:${application.application_no}`,
    entryPoint: "ISLANDER_STATUS",
    agencyRecordRef: application.application_no,
    fullName: fullNameOf({
      firstName: application.first_name,
      middleName: application.middle_name,
      surname: application.surname,
    }),
    dateOfBirth: application.date_of_birth,
    sex: application.sex,
    motherUin: application.mother_uin,
    fatherUin: application.father_uin,
    ...toAllocatorChecks(withKnownUin(decision, knownUin, source), officerId),
  });

  const held = await client.query<{ card_no: string }>(
    "SELECT card_no FROM islander_status_applications WHERE uin = $1 AND card_status = 'ACTIVE'",
    [uin],
  );
  if (held.rows[0]) throw new AgencyError(409, `${uin} already holds Islander Status card ${held.rows[0].card_no}`);
  return { uin, outcome };
}

function audit(action: string, cardNo: string, uin: string): Promise<void> {
  return appendAuditLog({
    sourceSystem: "ISLANDER_STATUS",
    targetSystem: "NPR",
    action,
    requestId: cardNo,
    uinOrRef: uin,
    outcome: "SUCCESS",
  });
}

/**
 * Grants Islander Status to an applicant, or to a whole family applying by Grant:
 * finds or issues the UIN, issues the card, updates the NPR and ends any permit they
 * hold. The applications stay locked until all of it succeeds; the writes to the
 * other databases are repeatable, so an approval that fails part-way can be retried.
 */
export async function approveIslanderApplication(
  pools: AgencyPools,
  applicationNo: string,
  decision: ApprovalDecision,
) {
  const officerId = required(decision.officerId, "officerId");

  return inTransaction(pools.islanderStatus, async (client) => {
    const applications = await lockSubmitted(client, applicationNo);
    const isGrant = applications[0]!.qualifying_route === "GRANT";

    const granted: { application: ApplicationRow; uin: string; outcome: string; cardNo: string }[] = [];
    for (const application of applications) {
      // A Grant's UINs come from the permits, so an officer's entry is not used for them.
      const checks = isGrant ? { officerId } : decision;
      const { uin, outcome } = await resolveUin(pools, client, application, checks, officerId);
      const cardNo = application.application_no.replace("ISA", "ISL");
      await client.query(
        `UPDATE islander_status_applications
            SET status = 'APPROVED', uin = $2, card_no = $3, card_status = 'ACTIVE',
                decided_by = $4, decided_at = NOW()
          WHERE application_no = $1`,
        [application.application_no, uin, cardNo, officerId],
      );
      granted.push({ application, uin, outcome, cardNo });
    }

    const permitsEnded = await supersedePermits(
      pools,
      { uins: granted.map((person) => person.uin), applicationNo, permitsRequired: isGrant },
      async () => {
        for (const { application, uin, cardNo } of granted) {
          await recordIslanderGranted(
            pools.nprNid,
            cardNo,
            {
              uin,
              firstName: application.first_name,
              middleName: application.middle_name,
              surname: application.surname,
              sex: application.sex,
              address: application.address,
            },
            // Someone born here to an Islander has been a citizen since birth.
            application.qualifying_route === "BORN_IN_TCI" ? application.date_of_birth : todayInTci(),
          );
          await audit("ISLANDER_STATUS_GRANTED", cardNo, uin);
          await recordParents(
            pools,
            {
              uin,
              dateOfBirth: application.date_of_birth,
              motherUin: application.mother_uin,
              fatherUin: application.father_uin,
            },
            { evidence: "DECLARED", agency: "ISLANDER_STATUS", ref: application.application_no, officerId },
          );
        }
      },
    );

    const [first, ...family] = granted.map(({ uin, outcome, cardNo }) => ({ cardNo, uin, outcome }));
    return { applicationNo, ...first!, family, permitsEnded };
  });
}

export interface ChildOfIslander {
  uin: string;
  route: "BORN_IN_TCI" | "ADOPTION";
  dateOfBirth: string;
  motherUin: string | null;
  fatherUin: string | null;
  /** The parent the status comes from. */
  parentName: string | null;
  birthCertificateNo: string;
}

/**
 * Issues the card of a named child who is an Islander by birth or adoption, with no
 * application needed, and ends any permit they hold. A card they have already is kept,
 * with their current name.
 */
export async function issueCardToChild(
  pools: AgencyPools,
  islander: ChildOfIslander,
  officerId: string,
): Promise<string> {
  const { uin } = islander;
  const child = (
    await pools.nprNid.query<{
      first_name: string;
      middle_name: string | null;
      surname: string;
      sex: string | null;
      address: string | null;
    }>("SELECT first_name, middle_name, surname, sex, address FROM persons WHERE uin = $1", [uin])
  ).rows[0]!;

  return inTransaction(pools.islanderStatus, async (client) => {
    const held = await client.query<{ card_no: string }>(
      "SELECT card_no FROM islander_status_applications WHERE uin = $1 AND card_status = 'ACTIVE'",
      [uin],
    );
    if (held.rows[0]) {
      // An adoption changes the name, and an earlier attempt may have used another spelling.
      await client.query(
        "UPDATE islander_status_applications SET first_name = $2, middle_name = $3, surname = $4 WHERE card_no = $1",
        [held.rows[0].card_no, child.first_name, child.middle_name, child.surname],
      );
      return held.rows[0].card_no;
    }

    const { id, applicationNo } = await nextApplicationNo(client);
    const cardNo = applicationNo.replace("ISA", "ISL");
    await client.query(
      `INSERT INTO islander_status_applications (
         id, application_no, qualifying_route, first_name, middle_name, surname, sex, date_of_birth,
         address, mother_uin, father_uin, relative_name, relative_relation, birth_certificate_no,
         status, uin, card_no, card_status, decided_by, decided_at
       ) VALUES ($1,$2,$16,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PARENT',$12,
                 'APPROVED',$13,$14,'ACTIVE',$15,NOW())`,
      [
        id,
        applicationNo,
        child.first_name,
        child.middle_name,
        child.surname,
        child.sex ?? "U",
        islander.dateOfBirth,
        child.address ?? "Not recorded",
        islander.motherUin,
        islander.fatherUin,
        islander.parentName ?? "Not recorded",
        islander.birthCertificateNo,
        uin,
        cardNo,
        officerId,
        islander.route,
      ],
    );
    await supersedePermits(pools, { uins: [uin], applicationNo, permitsRequired: false }, () =>
      audit("ISLANDER_STATUS_GRANTED", cardNo, uin),
    );
    return cardNo;
  });
}

export async function rejectIslanderApplication(pools: AgencyPools, applicationNo: string, officer: string) {
  const officerId = required(officer, "officerId");
  return inTransaction(pools.islanderStatus, async (client) => {
    const applications = await lockSubmitted(client, applicationNo);
    await client.query(
      `UPDATE islander_status_applications
          SET status = 'REJECTED', decided_by = $2, decided_at = NOW()
        WHERE application_no = ANY($1)`,
      [applications.map((application) => application.application_no), officerId],
    );
    return { applicationNo, status: "REJECTED" as const };
  });
}

/** Ways Islander Status ends: taken away by the department, or given up by the holder. */
export const STATUS_ENDINGS = ["REVOKED", "RENOUNCED"] as const;

export interface EndStatusRequest {
  ending: (typeof STATUS_ENDINGS)[number];
  officerId: string;
  reason: string;
}

interface CardRow {
  application_no: string;
  family_ref: string | null;
  card_no: string;
  card_status: "ACTIVE" | "REVOKED" | "RENOUNCED";
  uin: string;
}

/**
 * Ends a person's Islander Status. Revoking the main applicant of a Grant also revokes
 * everyone still holding status through it. Old permits do not return.
 */
export async function endIslanderStatus(pools: AgencyPools, cardNo: string, request: EndStatusRequest) {
  const officerId = required(request.officerId, "officerId");
  const reason = required(request.reason, "reason");

  return inTransaction(pools.islanderStatus, async (client) => {
    const res = await client.query<CardRow>(
      "SELECT * FROM islander_status_applications WHERE card_no = $1 FOR UPDATE",
      [cardNo],
    );
    const card = res.rows[0];
    if (!card) throw new AgencyError(404, `Card ${cardNo} not found`);
    if (card.card_status !== "ACTIVE") {
      throw new AgencyError(409, `Card ${cardNo} is already ${card.card_status.toLowerCase()}`);
    }
    const end = async (person: CardRow, why: string) => {
      await client.query(
        `UPDATE islander_status_applications
            SET card_status = $2, ended_by = $3, ended_reason = $4, ended_at = NOW()
          WHERE card_no = $1`,
        [person.card_no, request.ending, officerId, why],
      );
      await recordIslanderEnded(pools.nprNid, person.card_no, person.uin, request.ending, todayInTci());
      await audit(`ISLANDER_STATUS_${request.ending}`, person.card_no, person.uin);
    };
    await end(card, reason);

    const familyCardsEnded: string[] = [];
    if (request.ending === "REVOKED" && card.family_ref === card.application_no) {
      const family = await client.query<CardRow>(
        `SELECT * FROM islander_status_applications
          WHERE family_ref = $1 AND card_status = 'ACTIVE'
          ORDER BY id
            FOR UPDATE`,
        [card.family_ref],
      );
      for (const member of family.rows) {
        await end(member, `Main applicant's status ${cardNo} was revoked: ${reason}`);
        familyCardsEnded.push(member.card_no);
      }
    }
    return { cardNo, uin: card.uin, status: request.ending, familyCardsEnded };
  });
}

export async function islanderState(pools: AgencyPools) {
  const [applications, events] = await Promise.all([
    pools.islanderStatus.query("SELECT * FROM islander_status_applications ORDER BY id DESC LIMIT 100"),
    pools.nprNid.query(
      "SELECT * FROM residency_events WHERE event_type LIKE 'ISLANDER%' ORDER BY id DESC LIMIT 50",
    ),
  ]);
  return { applications: applications.rows, nprEvents: events.rows };
}

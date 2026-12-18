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
import {
  fullNameOf,
  recordPermitChange,
  type ImmigrationRecord,
  type PermitStatus,
  type ResidencyEventType,
} from "./nprResidency.js";
import { recordParents, recordSponsorFamily } from "./relationships.js";
import { allocateUin, isCalendarDate, todayInTci } from "./uinAllocator.js";

export const PERMIT_TYPES = ["WORK", "ENDORSEE", "HOME_OWNER"] as const;
export type PermitType = (typeof PERMIT_TYPES)[number];
export const MARITAL_STATUSES = ["SINGLE", "MARRIED", "SEPARATED", "DIVORCED", "WIDOWED"] as const;

/** What an endorsee is to their sponsor. OTHER, such as a stepchild, makes no legal relationship. */
export const SPONSOR_RELATIONSHIPS = ["SPOUSE", "CHILD", "OTHER"] as const;
export type SponsorRelationship = (typeof SPONSOR_RELATIONSHIPS)[number];

const PERMIT_PREFIX: Record<PermitType, string> = { WORK: "WP", ENDORSEE: "EP", HOME_OWNER: "HO" };

/** Details that may change between permits. Omitted ones are carried over on renewal. */
export interface PersonDetails {
  firstName: string;
  middleName?: string | null;
  surname: string;
  citizenship: string;
  maritalStatus: (typeof MARITAL_STATUSES)[number];
  address: string;
}

export interface NewApplication extends PersonDetails {
  permitType: PermitType;
  sex: "M" | "F" | "U";
  dateOfBirth: string;
  sponsorPermitNo?: string | null;
  /** Required for an endorsee permit. */
  sponsorRelationship?: SponsorRelationship | null;
  motherUin?: string | null;
  fatherUin?: string | null;
  /** For someone born in the TCI, who already has a UIN from birth. */
  birthCertificateNo?: string | null;
  validFrom: string;
  validUntil: string;
}

export interface RenewalApplication extends Partial<PersonDetails> {
  previousPermitNo: string;
  /** Endorsee permits: kept from the last application if left out. */
  sponsorRelationship?: SponsorRelationship | null;
  validFrom: string;
  validUntil: string;
}

export interface PermitDecision extends ApprovalDecision {
  /** The marriage or birth certificate that proves an endorsee's relationship to the sponsor. */
  relationshipCertificateNo?: string | null;
}

interface ApplicationRow {
  application_no: string;
  application_type: "NEW" | "RENEWAL";
  permit_type: PermitType;
  previous_permit_no: string | null;
  sponsor_permit_no: string | null;
  sponsor_relationship: SponsorRelationship | null;
  first_name: string;
  middle_name: string | null;
  surname: string;
  sex: string;
  date_of_birth: string;
  citizenship: string;
  marital_status: string;
  address: string;
  mother_uin: string | null;
  father_uin: string | null;
  birth_certificate_no: string | null;
  valid_from: string;
  valid_until: string;
  status: "SUBMITTED" | "APPROVED" | "REJECTED";
}

interface PermitRow {
  permit_no: string;
  application_no: string;
  uin: string;
  permit_type: PermitType;
  valid_until: string;
  status: PermitStatus;
}

function checkValidity(validFrom: string, validUntil: string): void {
  if (!isCalendarDate(validFrom) || !isCalendarDate(validUntil)) {
    throw new AgencyError(400, "validFrom and validUntil must be valid YYYY-MM-DD dates");
  }
  if (validUntil < validFrom) throw new AgencyError(400, "validUntil must not be before validFrom");
  if (validUntil < todayInTci()) throw new AgencyError(400, "validUntil must not be in the past");
}

/**
 * Finds the work permit an endorsee depends on. The sponsor may have renewed since,
 * so any of their work permit numbers leads to the one that is active now. Inside an
 * approval the lock makes a withdrawal of that permit wait, so it ends this one too.
 */
async function requireActiveSponsor(
  db: Pool | PoolClient,
  sponsorPermitNo: string,
  endorseeValidUntil: string,
): Promise<PermitRow> {
  const res = await db.query<PermitRow>(
    `SELECT active.*
       FROM permits given
       JOIN permits active ON active.uin = given.uin
      WHERE given.permit_no = $1 AND given.permit_type = 'WORK'
        AND active.permit_type = 'WORK' AND active.status = 'ACTIVE' AND active.valid_until >= $2
      ORDER BY active.valid_until DESC
      LIMIT 1
        FOR SHARE OF active`,
    [sponsorPermitNo, todayInTci()],
  );
  const sponsor = res.rows[0];
  if (!sponsor) {
    throw new AgencyError(409, `${sponsorPermitNo} does not lead to an active work permit to sponsor an endorsee`);
  }
  if (endorseeValidUntil > sponsor.valid_until) {
    throw new AgencyError(
      409,
      `An endorsee permit cannot outlast the sponsor's work permit ${sponsor.permit_no}, valid until ${sponsor.valid_until}`,
    );
  }
  return sponsor;
}

async function insertApplication(
  pool: Pool,
  row: Omit<ApplicationRow, "application_no" | "status">,
): Promise<{ applicationNo: string; status: "SUBMITTED" }> {
  const seq = await pool.query<{ id: string }>(
    "SELECT nextval(pg_get_serial_sequence('permit_applications', 'id')) AS id",
  );
  const id = seq.rows[0]!.id;
  const applicationNo = `IMM-${todayInTci().slice(0, 4)}-${id.padStart(5, "0")}`;
  await pool.query(
    `INSERT INTO permit_applications (
       id, application_no, application_type, permit_type, previous_permit_no, sponsor_permit_no,
       first_name, middle_name, surname, sex, date_of_birth, citizenship, marital_status, address,
       mother_uin, father_uin, birth_certificate_no, valid_from, valid_until, sponsor_relationship
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [
      id,
      applicationNo,
      row.application_type,
      row.permit_type,
      row.previous_permit_no,
      row.sponsor_permit_no,
      row.first_name,
      row.middle_name,
      row.surname,
      row.sex,
      row.date_of_birth,
      row.citizenship,
      row.marital_status,
      row.address,
      row.mother_uin,
      row.father_uin,
      row.birth_certificate_no,
      row.valid_from,
      row.valid_until,
      row.sponsor_relationship,
    ],
  );
  return { applicationNo, status: "SUBMITTED" };
}

export async function submitNewApplication(pools: AgencyPools, input: NewApplication) {
  checkValidity(input.validFrom, input.validUntil);
  if (!isCalendarDate(input.dateOfBirth) || input.dateOfBirth > todayInTci()) {
    throw new AgencyError(400, "dateOfBirth must be a valid YYYY-MM-DD date that is not in the future");
  }
  const sponsorPermitNo = clean(input.sponsorPermitNo);
  if (input.permitType === "ENDORSEE") {
    if (!input.sponsorRelationship) {
      throw new AgencyError(400, "sponsorRelationship is required for an endorsee permit");
    }
    if (!sponsorPermitNo) throw new AgencyError(400, "sponsorPermitNo is required for an endorsee permit");
    await requireActiveSponsor(pools.immigration, sponsorPermitNo, input.validUntil);
  } else if (sponsorPermitNo || input.sponsorRelationship) {
    throw new AgencyError(400, "sponsorPermitNo and sponsorRelationship only apply to endorsee permits");
  }
  // Refused here, because an unknown certificate could lead to a second UIN.
  const birthCertificateNo = clean(input.birthCertificateNo);
  if (birthCertificateNo && !(await findUinByBirthCertificate(pools, birthCertificateNo))) {
    throw new AgencyError(404, `Birth certificate ${birthCertificateNo} is not in the Civil Registry`);
  }

  return insertApplication(pools.immigration, {
    application_type: "NEW",
    permit_type: input.permitType,
    previous_permit_no: null,
    sponsor_permit_no: sponsorPermitNo,
    sponsor_relationship: input.sponsorRelationship ?? null,
    first_name: required(input.firstName, "firstName"),
    middle_name: clean(input.middleName),
    surname: required(input.surname, "surname"),
    sex: input.sex,
    date_of_birth: input.dateOfBirth,
    citizenship: required(input.citizenship, "citizenship"),
    marital_status: input.maritalStatus,
    address: required(input.address, "address"),
    mother_uin: clean(input.motherUin),
    father_uin: clean(input.fatherUin),
    birth_certificate_no: birthCertificateNo,
    valid_from: input.validFrom,
    valid_until: input.validUntil,
  });
}

function requireRenewable(permit: PermitRow | undefined, permitNo: string): PermitRow {
  if (!permit) throw new AgencyError(404, `Permit ${permitNo} not found`);
  if (permit.status === "WITHDRAWN") {
    throw new AgencyError(409, `Permit ${permitNo} was withdrawn; a new application is needed`);
  }
  if (permit.status === "RENEWED") throw new AgencyError(409, `Permit ${permitNo} has already been renewed`);
  if (permit.status === "SUPERSEDED") {
    throw new AgencyError(409, `Permit ${permitNo} ended when its holder became an Islander`);
  }
  return permit;
}

export async function submitRenewal(pools: AgencyPools, input: RenewalApplication) {
  checkValidity(input.validFrom, input.validUntil);
  const permitNo = required(input.previousPermitNo, "previousPermitNo");
  const res = await pools.immigration.query<PermitRow>("SELECT * FROM permits WHERE permit_no = $1", [permitNo]);
  const permit = requireRenewable(res.rows[0], permitNo);

  const prior = (
    await pools.immigration.query<ApplicationRow>("SELECT * FROM permit_applications WHERE application_no = $1", [
      permit.application_no,
    ])
  ).rows[0]!;
  if (prior.sponsor_permit_no) {
    await requireActiveSponsor(pools.immigration, prior.sponsor_permit_no, input.validUntil);
  } else if (input.sponsorRelationship) {
    throw new AgencyError(400, "sponsorRelationship only applies to endorsee permits");
  }

  return insertApplication(pools.immigration, {
    ...prior,
    application_type: "RENEWAL",
    previous_permit_no: permitNo,
    sponsor_relationship: input.sponsorRelationship ?? prior.sponsor_relationship,
    first_name: clean(input.firstName) ?? prior.first_name,
    // null clears the middle name; leaving it out keeps it.
    middle_name: input.middleName === undefined ? prior.middle_name : clean(input.middleName),
    surname: clean(input.surname) ?? prior.surname,
    citizenship: clean(input.citizenship) ?? prior.citizenship,
    marital_status: input.maritalStatus ?? prior.marital_status,
    address: clean(input.address) ?? prior.address,
    valid_from: input.validFrom,
    valid_until: input.validUntil,
  });
}

async function lockSubmitted(client: PoolClient, applicationNo: string): Promise<ApplicationRow> {
  const res = await client.query<ApplicationRow>(
    "SELECT * FROM permit_applications WHERE application_no = $1 FOR UPDATE",
    [applicationNo],
  );
  const application = res.rows[0];
  if (!application) throw new AgencyError(404, `Application ${applicationNo} not found`);
  if (application.status !== "SUBMITTED") {
    throw new AgencyError(409, `Application ${applicationNo} is already ${application.status.toLowerCase()}`);
  }
  return application;
}

async function markDecided(
  client: PoolClient,
  applicationNo: string,
  status: "APPROVED" | "REJECTED",
  officerId: string,
): Promise<void> {
  await client.query(
    "UPDATE permit_applications SET status = $2, decided_by = $3, decided_at = NOW() WHERE application_no = $1",
    [applicationNo, status, officerId],
  );
}

function toRecord(
  application: ApplicationRow,
  permit: { permitNo: string; uin: string; status: PermitStatus; validUntil: string },
): ImmigrationRecord {
  return {
    uin: permit.uin,
    firstName: application.first_name,
    middleName: application.middle_name,
    surname: application.surname,
    sex: application.sex,
    citizenship: application.citizenship,
    maritalStatus: application.marital_status,
    address: application.address,
    permitType: application.permit_type,
    permitNo: permit.permitNo,
    permitStatus: permit.status,
    expiryDate: permit.validUntil,
  };
}

/** Sends a permit change to the NPR and audits it. Both steps are safe to repeat. */
async function publish(
  pools: AgencyPools,
  eventType: ResidencyEventType,
  record: ImmigrationRecord,
  effectiveDate: string,
  replacesPermitNo: string | null = null,
): Promise<void> {
  await recordPermitChange(pools.nprNid, { eventType, effectiveDate, record, replacesPermitNo });
  await appendAuditLog({
    sourceSystem: "IMMIGRATION",
    targetSystem: "NPR",
    action: eventType,
    requestId: record.permitNo,
    uinOrRef: record.uin,
    outcome: "SUCCESS",
  });
}

/**
 * Approves an application: finds or issues the UIN, creates the permit and sends the
 * person's data to the NPR. The application stays locked until all of it succeeds.
 * The NPR can't share this transaction, but its writes are repeatable, so an
 * approval that fails part-way can simply be retried.
 */
export async function approveApplication(
  pools: AgencyPools,
  applicationNo: string,
  decision: PermitDecision,
) {
  const officerId = required(decision.officerId, "officerId");
  const relationshipCertificateNo = clean(decision.relationshipCertificateNo);

  return inTransaction(pools.immigration, async (client) => {
    const application = await lockSubmitted(client, applicationNo);
    if (application.valid_until < todayInTci()) {
      throw new AgencyError(409, `Application ${applicationNo} asks for a permit that would already have expired`);
    }
    const sponsor = application.sponsor_permit_no
      ? await requireActiveSponsor(client, application.sponsor_permit_no, application.valid_until)
      : null;
    const relationship = application.sponsor_relationship;
    if (relationshipCertificateNo && relationship !== "SPOUSE" && relationship !== "CHILD") {
      throw new AgencyError(400, "relationshipCertificateNo only applies to the spouse or child of a sponsor");
    }

    let uin: string;
    let outcome: string;
    if (application.previous_permit_no) {
      const previous = await client.query<PermitRow>("SELECT * FROM permits WHERE permit_no = $1 FOR UPDATE", [
        application.previous_permit_no,
      ]);
      uin = requireRenewable(previous.rows[0], application.previous_permit_no).uin;
      outcome = "RENEWED";
      const person = await pools.nprNid.query<{ life_status: string }>(
        "SELECT life_status FROM persons WHERE uin = $1",
        [uin],
      );
      if (person.rows[0]?.life_status === "DECEASED") {
        throw new AgencyError(409, `${uin} is registered as deceased; the permit cannot be renewed`);
      }
      await client.query("UPDATE permits SET status = 'RENEWED', updated_at = NOW() WHERE permit_no = $1", [
        application.previous_permit_no,
      ]);
    } else {
      const birthUin = await findUinByBirthCertificate(pools, application.birth_certificate_no);
      const checks = withKnownUin(decision, birthUin, `Birth certificate ${application.birth_certificate_no}`);
      const allocation = await allocateUin(pools.nprNid, {
        idempotencyKey: `IMMIGRATION:${applicationNo}`,
        entryPoint: "IMMIGRATION",
        agencyRecordRef: applicationNo,
        fullName: fullNameOf({
          firstName: application.first_name,
          middleName: application.middle_name,
          surname: application.surname,
        }),
        dateOfBirth: application.date_of_birth,
        sex: application.sex,
        motherUin: application.mother_uin,
        fatherUin: application.father_uin,
        ...toAllocatorChecks(checks, officerId),
      });
      uin = allocation.uin;
      outcome = allocation.outcome;
      if (uin === sponsor?.uin) throw new AgencyError(409, `${uin} cannot be their own sponsor`);

      const held = await client.query<{ permit_no: string }>(
        "SELECT permit_no FROM permits WHERE uin = $1 AND permit_type = $2 AND status = 'ACTIVE'",
        [uin, application.permit_type],
      );
      if (held.rows[0]) {
        throw new AgencyError(409, `${uin} already holds active permit ${held.rows[0].permit_no}; renew it instead`);
      }
    }

    const permitNo = applicationNo.replace("IMM", PERMIT_PREFIX[application.permit_type]);
    await client.query(
      `INSERT INTO permits (permit_no, application_no, uin, permit_type, sponsor_permit_no, valid_from, valid_until)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        permitNo,
        applicationNo,
        uin,
        application.permit_type,
        sponsor?.permit_no ?? null,
        application.valid_from,
        application.valid_until,
      ],
    );
    await markDecided(client, applicationNo, "APPROVED", officerId);

    await publish(
      pools,
      application.previous_permit_no ? "PERMIT_RENEWED" : "PERMIT_GRANTED",
      toRecord(application, { permitNo, uin, status: "ACTIVE", validUntil: application.valid_until }),
      application.valid_from,
      application.previous_permit_no,
    );
    const source = { agency: "IMMIGRATION", ref: applicationNo, officerId } as const;
    // A renewal carries the parents its first application already recorded.
    if (!application.previous_permit_no) {
      await recordParents(
        pools,
        {
          uin,
          dateOfBirth: application.date_of_birth,
          motherUin: application.mother_uin,
          fatherUin: application.father_uin,
        },
        { ...source, evidence: "DECLARED" },
      );
    }
    if (sponsor && (relationship === "SPOUSE" || relationship === "CHILD")) {
      await recordSponsorFamily(
        pools,
        { uin, dateOfBirth: application.date_of_birth, sponsorUin: sponsor.uin, relationship },
        {
          ...source,
          evidence: relationshipCertificateNo ? "CERTIFICATE" : "DECLARED",
          certificateNo: relationshipCertificateNo,
        },
      );
    }
    return { applicationNo, permitNo, uin, outcome, validUntil: application.valid_until };
  });
}

export async function rejectApplication(pools: AgencyPools, applicationNo: string, officer: string) {
  const officerId = required(officer, "officerId");
  return inTransaction(pools.immigration, async (client) => {
    await lockSubmitted(client, applicationNo);
    await markDecided(client, applicationNo, "REJECTED", officerId);
    return { applicationNo, status: "REJECTED" as const };
  });
}

/**
 * Locks the active endorsee permits of these work permit holders' families. Matched on
 * the holder, since a family member may be linked to an earlier permit of theirs.
 */
async function lockFamilyPermits(client: PoolClient, holderUins: string[]): Promise<PermitRow[]> {
  const res = await client.query<PermitRow>(
    `SELECT * FROM permits
      WHERE permit_type = 'ENDORSEE' AND status = 'ACTIVE'
        AND sponsor_permit_no IN (SELECT permit_no FROM permits WHERE uin = ANY($1) AND permit_type = 'WORK')
      ORDER BY id
        FOR UPDATE`,
    [holderUins],
  );
  return res.rows;
}

/**
 * Ends a permit and tells the NPR. Ending a work permit also ends the active
 * endorsee permits of the holder's family. Returns every permit number ended.
 */
async function endPermit(
  pools: AgencyPools,
  client: PoolClient,
  permit: PermitRow,
  status: "EXPIRED" | "WITHDRAWN" | "SUPERSEDED",
  reason: string | null,
): Promise<string[]> {
  await client.query(
    "UPDATE permits SET status = $2, ended_reason = $3, updated_at = NOW() WHERE permit_no = $1",
    [permit.permit_no, status, reason],
  );
  const application = (
    await client.query<ApplicationRow>("SELECT * FROM permit_applications WHERE application_no = $1", [
      permit.application_no,
    ])
  ).rows[0]!;
  await publish(
    pools,
    `PERMIT_${status}`,
    toRecord(application, { permitNo: permit.permit_no, uin: permit.uin, status, validUntil: permit.valid_until }),
    status === "EXPIRED" ? permit.valid_until : todayInTci(),
  );

  const ended = [permit.permit_no];
  if (permit.permit_type !== "WORK") return ended;

  for (const endorsee of await lockFamilyPermits(client, [permit.uin])) {
    const ownExpiryPassed = endorsee.valid_until < todayInTci();
    ended.push(
      ...(await endPermit(
        pools,
        client,
        endorsee,
        ownExpiryPassed ? "EXPIRED" : "WITHDRAWN",
        ownExpiryPassed ? null : `Sponsor's work permit ${permit.permit_no} ended (${status.toLowerCase()})`,
      )),
    );
  }
  return ended;
}

export async function withdrawPermit(pools: AgencyPools, permitNo: string, reasonText: string) {
  const reason = required(reasonText, "reason");
  return inTransaction(pools.immigration, async (client) => {
    const res = await client.query<PermitRow>("SELECT * FROM permits WHERE permit_no = $1 FOR UPDATE", [permitNo]);
    const permit = res.rows[0];
    if (!permit) throw new AgencyError(404, `Permit ${permitNo} not found`);
    if (permit.status !== "ACTIVE") {
      throw new AgencyError(409, `Permit ${permitNo} is already ${permit.status.toLowerCase()}`);
    }
    const [, ...familyPermitsEnded] = await endPermit(pools, client, permit, "WITHDRAWN", reason);
    return { permitNo, uin: permit.uin, status: "WITHDRAWN" as const, familyPermitsEnded };
  });
}

export interface PermitHolder {
  uin: string;
  first_name: string;
  middle_name: string | null;
  surname: string;
  sex: string;
  date_of_birth: string;
  address: string;
}

/** The holder of an active Work or Home Owner permit, followed by their endorsee family. */
export async function findPermitFamily(pools: AgencyPools, permitNo: string): Promise<PermitHolder[]> {
  const given = (
    await pools.immigration.query<PermitRow & { sponsor_permit_no: string | null }>(
      "SELECT * FROM permits WHERE permit_no = $1",
      [permitNo],
    )
  ).rows[0];
  if (!given) throw new AgencyError(404, `Permit ${permitNo} not found`);
  if (given.permit_type === "ENDORSEE") {
    throw new AgencyError(409, `${permitNo} is a family member's permit; apply with the work permit ${given.sponsor_permit_no}`);
  }
  if (given.status !== "ACTIVE" || given.valid_until < todayInTci()) {
    throw new AgencyError(409, `Permit ${permitNo} is not active`);
  }
  const res = await pools.immigration.query<PermitHolder>(
    `SELECT p.uin, a.first_name, a.middle_name, a.surname, a.sex, a.date_of_birth, a.address
       FROM permits p JOIN permit_applications a USING (application_no)
      WHERE p.permit_no = $1
         OR (p.permit_type = 'ENDORSEE' AND p.status = 'ACTIVE' AND p.sponsor_permit_no IN
              (SELECT permit_no FROM permits WHERE uin = $2 AND permit_type = 'WORK'))
      ORDER BY (p.permit_no = $1) DESC, p.id`,
    [permitNo, given.uin],
  );
  return res.rows;
}

/**
 * Ends the permits of people becoming Islanders. `grant` records their new status
 * first, while the permits are locked, so nobody is left without either. Refuses to
 * leave out family members whose endorsee permits depend on one of these people.
 * Safe to repeat with the same applicationNo.
 */
export async function supersedePermits(
  pools: AgencyPools,
  opts: { uins: string[]; applicationNo: string; permitsRequired: boolean },
  grant: () => Promise<void>,
): Promise<string[]> {
  const reason = `Islander Status granted (${opts.applicationNo})`;
  return inTransaction(pools.immigration, async (client) => {
    // Work permits first: the order a withdrawal locks them in.
    const permits = await client.query<PermitRow>(
      `SELECT * FROM permits WHERE uin = ANY($1) AND status = 'ACTIVE'
        ORDER BY (permit_type = 'ENDORSEE'), id
          FOR UPDATE`,
      [opts.uins],
    );
    const leftOut = (await lockFamilyPermits(client, opts.uins)).filter((p) => !opts.uins.includes(p.uin));
    if (leftOut.length > 0) {
      throw new AgencyError(
        409,
        `Family permits ${leftOut.map((p) => p.permit_no).join(", ")} are not covered by this application; ` +
          "reject it and apply by Grant with the work permit, so the whole family is included",
      );
    }
    if (opts.permitsRequired) {
      const done = await client.query<{ uin: string }>(
        "SELECT uin FROM permits WHERE uin = ANY($1) AND status = 'SUPERSEDED' AND ended_reason = $2",
        [opts.uins, reason],
      );
      const covered = new Set([...permits.rows.filter((p) => p.valid_until >= todayInTci()), ...done.rows].map((p) => p.uin));
      const missing = opts.uins.filter((uin) => !covered.has(uin));
      if (missing.length > 0) throw new AgencyError(409, `No active permit for ${missing.join(", ")}`);
    }

    await grant();

    // Family permits first, or ending the work permit would withdraw them.
    const ended: string[] = [];
    for (const permit of permits.rows.reverse()) {
      ended.push(...(await endPermit(pools, client, permit, "SUPERSEDED", reason)));
    }
    return ended;
  });
}

/** Cancels every active permit whose last valid day has passed. Meant to run daily. */
export async function expireDuePermits(pools: AgencyPools): Promise<{ expired: string[] }> {
  const due = await pools.immigration.query<{ permit_no: string }>(
    "SELECT permit_no FROM permits WHERE status = 'ACTIVE' AND valid_until < $1 ORDER BY id",
    [todayInTci()],
  );
  const expired: string[] = [];
  for (const { permit_no } of due.rows) {
    // One transaction each, so a failure doesn't undo the permits already expired.
    const ended = await inTransaction(pools.immigration, async (client) => {
      const res = await client.query<PermitRow>(
        "SELECT * FROM permits WHERE permit_no = $1 AND status = 'ACTIVE' FOR UPDATE",
        [permit_no],
      );
      return res.rows[0] ? endPermit(pools, client, res.rows[0], "EXPIRED", null) : [];
    });
    expired.push(...ended);
  }
  return { expired };
}

export async function immigrationState(pools: AgencyPools) {
  const [applications, permits, events] = await Promise.all([
    pools.immigration.query("SELECT * FROM permit_applications ORDER BY id DESC LIMIT 100"),
    pools.immigration.query(
      `SELECT p.*, a.first_name, a.middle_name, a.surname, a.sponsor_relationship
         FROM permits p JOIN permit_applications a USING (application_no)
        ORDER BY p.id DESC LIMIT 100`,
    ),
    pools.nprNid.query("SELECT * FROM residency_events WHERE permit_no IS NOT NULL ORDER BY id DESC LIMIT 50"),
  ]);
  return { applications: applications.rows, permits: permits.rows, nprEvents: events.rows };
}

import type { PoolClient } from "pg";
import type { AgencyPools } from "../agencyPools.js";
import { inTransaction } from "../transaction.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError, clean, required } from "./agencyCommon.js";
import { certificateDocument, issueCertificate, newNumber, sendDownloadCode } from "./certificates.js";
import { findInNpr, recordMarriage } from "./civilStatus.js";
import { verifyCard } from "./nid.js";
import { fullNameOf } from "./nprResidency.js";
import { requireActive, requireEmail, requireOfficer, type Account } from "./portalAccounts.js";
import { addYears, isCalendarDate, todayInTci } from "./uinAllocator.js";

// Marriage: licence application on the portal, licence from the Registrar General's office,
// the marriage officer's record of the ceremony, and registration with a certificate.

const MIN_MARRIAGE_AGE = 18;
const LICENCE_VALID_DAYS = 90;

/** One of the couple, as entered on the portal. */
export type PartyInput =
  /** Simulates tapping an NID card: the reader sends the card number and the digital ID. */
  | { method: "DIGITAL_ID"; cardNo: string; digitalId: string }
  /** The marriage officer or registrar checked the person's document themselves. */
  | {
      method: "MANUAL";
      identityDocumentNo: string;
      dateOfBirth: string;
      /** For someone registered in the TCI. The rest is then taken from the NPR. */
      uin?: string | null;
      firstName?: string | null;
      middleName?: string | null;
      surname?: string | null;
      sex?: string | null;
      nationality?: string | null;
      maritalStatus?: string | null;
      freeToMarryDocNo?: string | null;
    };

export interface Party {
  position: number;
  uin: string | null;
  first_name: string;
  middle_name: string | null;
  surname: string;
  sex: string | null;
  date_of_birth: string;
  nationality: string | null;
  marital_status: string | null;
  free_to_marry_doc_no: string | null;
  identity_method: PartyInput["method"];
  identity_document_no: string;
  identity_checked_by: string | null;
}

interface ApplicationRow {
  application_no: string;
  status: "SUBMITTED" | "REJECTED" | "LICENSED" | "SOLEMNIZED" | "REGISTERED";
  submitted_by: number;
  contact_email: string;
  licence_no: string | null;
  licence_issued_on: string | null;
  licence_valid_until: string | null;
  marriage_date: string | null;
  marriage_place: string | null;
  witness_one: string | null;
  witness_two: string | null;
  officer_name: string | null;
  officer_authorisation_no: string | null;
}

export const nameOf = (p: { first_name: string; middle_name: string | null; surname: string }): string =>
  fullNameOf({ firstName: p.first_name, middleName: p.middle_name, surname: p.surname });

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** A real date that is not in the future. */
export function requirePastDate(value: string | null | undefined, field: string): string {
  const date = required(value, field);
  if (!isCalendarDate(date) || date > todayInTci()) {
    throw new AgencyError(400, `${field} must be a valid YYYY-MM-DD date that is not in the future`);
  }
  return date;
}

/** One decision about who is married to whom at a time, so two can't both find someone free. */
export async function lockCivilStatus(client: PoolClient): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('civil_status', 0))");
}

const audit = (source: "PORTAL" | "CIV_REG", action: string, requestId: string) =>
  appendAuditLog({ sourceSystem: source, targetSystem: "CIV_REG", action, requestId, outcome: "SUCCESS" });

// --- Who may marry -------------------------------------------------------------

async function readParty(pools: AgencyPools, input: PartyInput, account: Account): Promise<Omit<Party, "position">> {
  let uin: string | null;
  let identityDocumentNo: string;
  if (input.method === "DIGITAL_ID") {
    const cardNo = required(input.cardNo, "cardNo");
    const digitalId = required(input.digitalId, "digitalId");
    const holder = await pools.nid.query<{ uin: string }>(
      "SELECT uin FROM nid_cards JOIN nid_holders USING (uin) WHERE card_no = $1 AND digital_id = $2",
      [cardNo, digitalId],
    );
    if (!holder.rows[0]) throw new AgencyError(403, "The NID card and digital ID don't match");
    uin = (await verifyCard(pools, cardNo)).uin;
    identityDocumentNo = cardNo;
  } else {
    if (account.accountType === "COUPLE") {
      throw new AgencyError(
        403,
        "Without an NID card and digital ID, a marriage officer or registrar has to check the identity and apply",
      );
    }
    uin = clean(input.uin);
    identityDocumentNo = required(input.identityDocumentNo, "identityDocumentNo").toUpperCase();
  }
  const identity = {
    identity_method: input.method,
    identity_document_no: identityDocumentNo,
    identity_checked_by: input.method === "MANUAL" ? account.fullName : null,
  };

  if (uin) {
    const person = await findInNpr(pools, uin);
    if (input.method === "MANUAL" && person.date_of_birth !== input.dateOfBirth) {
      throw new AgencyError(409, `${uin} has a different date of birth in the population registry`);
    }
    if (!person.first_name || !person.surname) {
      throw new AgencyError(409, `${uin} has no first name and surname in the NPR yet`);
    }
    return {
      uin,
      first_name: person.first_name,
      middle_name: person.middle_name,
      surname: person.surname,
      sex: person.sex,
      date_of_birth: person.date_of_birth,
      nationality: person.citizenship,
      marital_status: person.marital_status,
      free_to_marry_doc_no: null,
      ...identity,
    };
  }
  if (input.method !== "MANUAL") throw new Error("A digital ID always belongs to a UIN");
  return {
    uin: null,
    first_name: required(input.firstName, "firstName"),
    middle_name: clean(input.middleName),
    surname: required(input.surname, "surname"),
    sex: clean(input.sex),
    date_of_birth: requirePastDate(input.dateOfBirth, "dateOfBirth"),
    nationality: required(input.nationality, "nationality"),
    marital_status: required(input.maritalStatus, "maritalStatus"),
    // The TCI's registers can't show whether a visitor is already married.
    free_to_marry_doc_no: required(input.freeToMarryDocNo, "freeToMarryDocNo"),
    ...identity,
  };
}

type Identified = Pick<Party, "uin" | "identity_document_no" | "nationality">;

/** Matches someone on an earlier marriage: by UIN, or a visitor by document and nationality. */
const SAME_PERSON = `(p.uin = $1 OR ($1::text IS NULL AND p.uin IS NULL
  AND p.identity_document_no = $2 AND lower(p.nationality) = lower($3)))`;

/** Whether the registers show a current marriage, other than the one with the number `exceptRef`. */
export async function isMarried(
  pools: AgencyPools,
  client: PoolClient,
  person: Identified,
  exceptRef: string | null,
  /** Two people registering their own marriage may already be declared as spouses. */
  spouseUin: string | null = null,
): Promise<boolean> {
  const registered = await client.query(
    `SELECT 1 FROM marriage_records r JOIN marriage_parties p USING (application_no)
      WHERE r.status = 'REGISTERED' AND ${SAME_PERSON} AND r.application_no IS DISTINCT FROM $4 LIMIT 1`,
    [person.uin, person.identity_document_no, person.nationality, exceptRef],
  );
  if (registered.rows.length > 0) return true;
  if (!person.uin) return false;
  const known = await pools.nprNid.query(
    `SELECT 1 FROM person_relationships
      WHERE relationship_type = 'SPOUSE_OF' AND end_date IS NULL AND $1 IN (person_uin, related_uin)
        AND source_ref IS DISTINCT FROM $2
        AND ($3::text IS NULL OR $3 NOT IN (person_uin, related_uin)) LIMIT 1`,
    [person.uin, exceptRef, spouseUin],
  );
  return known.rows.length > 0;
}

/** Parent and child, grandparent and grandchild, or brothers and sisters, by birth or adoption. */
async function areCloseRelatives(pools: AgencyPools, a: string, b: string): Promise<boolean> {
  const res = await pools.nprNid.query(
    `WITH parent_of AS (
       SELECT person_uin AS parent, related_uin AS child FROM person_relationships WHERE relationship_type = 'PARENT_OF'
     )
     SELECT 1 FROM parent_of p1
       LEFT JOIN parent_of p2 ON p2.child = p1.parent OR p2.parent = p1.parent
      WHERE (p1.child = $1 AND (p1.parent = $2 OR (p2.child = p1.parent AND p2.parent = $2)
                                OR (p2.parent = p1.parent AND p2.child = $2)))
         OR (p1.child = $2 AND (p1.parent = $1 OR (p2.child = p1.parent AND p2.parent = $1)))
      LIMIT 1`,
    [a, b],
  );
  return res.rows.length > 0;
}

/** Why these two can't be given a licence. Empty when nothing in the registers stands in the way. */
async function problemsFor(
  pools: AgencyPools,
  client: PoolClient,
  parties: Omit<Party, "position">[],
  ownApplicationNo: string | null,
): Promise<string[]> {
  const [one, two] = parties as [Party, Party];
  const problems: string[] = [];
  for (const party of [one, two]) {
    const name = nameOf(party);
    if (addYears(party.date_of_birth, MIN_MARRIAGE_AGE) > todayInTci()) {
      problems.push(`${name} is under ${MIN_MARRIAGE_AGE}`);
    }
    if (party.uin && (await findInNpr(pools, party.uin)).life_status === "DECEASED") {
      problems.push(`${name} is registered as deceased`);
    }
    if (await isMarried(pools, client, party, ownApplicationNo)) problems.push(`${name} is already married`);
    const open = await client.query(
      `SELECT 1 FROM marriage_applications a JOIN marriage_parties p USING (application_no)
        WHERE ${SAME_PERSON} AND a.application_no IS DISTINCT FROM $4
          AND (a.status IN ('SUBMITTED', 'SOLEMNIZED') OR (a.status = 'LICENSED' AND a.licence_valid_until >= $5))
        LIMIT 1`,
      [party.uin, party.identity_document_no, party.nationality, ownApplicationNo, todayInTci()],
    );
    if (open.rows.length > 0) problems.push(`${name} is on another marriage application`);
  }
  if (one.uin && two.uin && (await areCloseRelatives(pools, one.uin, two.uin))) {
    problems.push("They are too closely related to marry");
  }
  return problems;
}

/** Things a registrar should look into, which don't stop the licence. */
async function warningsFor(pools: AgencyPools, parties: Party[]): Promise<string[]> {
  const warnings: string[] = [];
  for (const party of parties) {
    if (party.uin) {
      const { marital_status } = await findInNpr(pools, party.uin);
      if (marital_status === "MARRIED" || marital_status === "SEPARATED") {
        warnings.push(`${nameOf(party)} is ${marital_status.toLowerCase()} in the NPR, with no spouse on record`);
      }
      continue;
    }
    const known = await pools.nprNid.query<{ uin: string }>(
      "SELECT uin FROM persons WHERE date_of_birth = $1 AND lower(surname) = lower($2) AND lower(first_name) = lower($3)",
      [party.date_of_birth, party.surname, party.first_name],
    );
    for (const { uin } of known.rows) warnings.push(`${nameOf(party)} may be ${uin} in the NPR`);
  }
  return warnings;
}

// --- Application and licence -----------------------------------------------------

const partiesOf = async (client: PoolClient, applicationNo: string): Promise<[Party, Party]> =>
  (
    await client.query<Party>("SELECT * FROM marriage_parties WHERE application_no = $1 ORDER BY position", [
      applicationNo,
    ])
  ).rows as [Party, Party];

export async function submitMarriageApplication(
  pools: AgencyPools,
  account: Account,
  input: { parties: [PartyInput, PartyInput]; contactEmail?: string | null },
) {
  requireActive(account);
  // The certificate's once-off code goes to the couple, so an officer has to give their address.
  const contactEmail = requireEmail(
    clean(input.contactEmail) ?? (account.accountType === "COUPLE" ? account.email : null),
    "contactEmail",
  );
  const one = await readParty(pools, input.parties[0], account);
  const two = await readParty(pools, input.parties[1], account);
  const samePerson = one.uin
    ? one.uin === two.uin
    : !two.uin && one.identity_document_no === two.identity_document_no && one.nationality === two.nationality;
  if (samePerson) throw new AgencyError(400, "The couple must be two different people");

  const applicationNo = newNumber("MA");
  await inTransaction(pools.civilRegistry, async (client) => {
    await lockCivilStatus(client);
    const problems = await problemsFor(pools, client, [one, two], null);
    if (problems.length > 0) throw new AgencyError(409, problems.join(". "));
    await client.query(
      "INSERT INTO marriage_applications (application_no, submitted_by, contact_email) VALUES ($1,$2,$3)",
      [applicationNo, account.id, contactEmail],
    );
    for (const [i, party] of [one, two].entries()) {
      await client.query(
        `INSERT INTO marriage_parties (
           application_no, position, uin, first_name, middle_name, surname, sex, date_of_birth, nationality,
           marital_status, free_to_marry_doc_no, identity_method, identity_document_no, identity_checked_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          applicationNo,
          i + 1,
          party.uin,
          party.first_name,
          party.middle_name,
          party.surname,
          party.sex,
          party.date_of_birth,
          party.nationality,
          party.marital_status,
          party.free_to_marry_doc_no,
          party.identity_method,
          party.identity_document_no,
          party.identity_checked_by,
        ],
      );
    }
  });
  await audit("PORTAL", "MARRIAGE_LICENCE_REQUESTED", applicationNo);
  return { applicationNo, status: "SUBMITTED" as const, parties: [nameOf(one), nameOf(two)] };
}

async function lockApplication(
  client: PoolClient,
  applicationNo: string,
  status: ApplicationRow["status"],
): Promise<ApplicationRow> {
  await lockCivilStatus(client);
  const application = (
    await client.query<ApplicationRow>("SELECT * FROM marriage_applications WHERE application_no = $1 FOR UPDATE", [
      applicationNo,
    ])
  ).rows[0];
  if (!application) throw new AgencyError(404, `Marriage application ${applicationNo} not found`);
  if (application.status !== status) {
    throw new AgencyError(409, `${applicationNo} is ${application.status.toLowerCase()}, not ${status.toLowerCase()}`);
  }
  return application;
}

/** What the registrar sees before deciding on a licence. */
export async function reviewMarriageApplication(pools: AgencyPools, applicationNo: string) {
  return inTransaction(pools.civilRegistry, async (client) => {
    await lockApplication(client, applicationNo, "SUBMITTED");
    const parties = await partiesOf(client, applicationNo);
    return {
      applicationNo,
      problems: await problemsFor(pools, client, parties, applicationNo),
      warnings: await warningsFor(pools, parties),
    };
  });
}

export async function issueMarriageLicence(pools: AgencyPools, applicationNo: string, officer: string) {
  const officerId = required(officer, "officerId");
  return inTransaction(pools.civilRegistry, async (client) => {
    await lockApplication(client, applicationNo, "SUBMITTED");
    const [one, two] = await partiesOf(client, applicationNo);
    const problems = await problemsFor(pools, client, [one, two], applicationNo);
    if (problems.length > 0) throw new AgencyError(409, problems.join(". "));

    const licenceNo = newNumber("ML");
    const issuedOn = todayInTci();
    const validUntil = addDays(issuedOn, LICENCE_VALID_DAYS);
    await client.query(
      `UPDATE marriage_applications
          SET status = 'LICENSED', decided_by = $2, licence_no = $3, licence_issued_on = $4,
              licence_valid_until = $5, updated_at = NOW()
        WHERE application_no = $1`,
      [applicationNo, officerId, licenceNo, issuedOn, validUntil],
    );
    await issueCertificate(client, {
      certificateNo: licenceNo,
      kind: "MARRIAGE_LICENCE",
      recordRef: applicationNo,
      content: {
        title: "Marriage licence",
        fields: [
          ["First party", nameOf(one)],
          ["Date of birth", one.date_of_birth],
          ["Second party", nameOf(two)],
          ["Date of birth", two.date_of_birth],
          ["Valid from", issuedOn],
          ["Valid until", validUntil],
        ],
        note: "Give this licence to the marriage officer before the ceremony.",
      },
      issuedBy: officerId,
    });
    await audit("CIV_REG", "MARRIAGE_LICENCE_ISSUED", licenceNo);
    return { applicationNo, licenceNo, validUntil };
  });
}

export async function rejectMarriageApplication(
  pools: AgencyPools,
  applicationNo: string,
  input: { officerId: string; reason: string },
) {
  const officerId = required(input.officerId, "officerId");
  const reason = required(input.reason, "reason");
  return inTransaction(pools.civilRegistry, async (client) => {
    await lockApplication(client, applicationNo, "SUBMITTED");
    await client.query(
      `UPDATE marriage_applications
          SET status = 'REJECTED', decided_by = $2, decision_reason = $3, updated_at = NOW()
        WHERE application_no = $1`,
      [applicationNo, officerId, reason],
    );
    await audit("CIV_REG", "MARRIAGE_LICENCE_REFUSED", applicationNo);
    return { applicationNo, status: "REJECTED" as const };
  });
}

// --- Ceremony and registration -----------------------------------------------------

/** For the marriage officer to check the couple's licence before the ceremony. */
export async function findLicence(pools: AgencyPools, account: Account, licenceNoInput: string) {
  requireOfficer(account);
  const licenceNo = required(licenceNoInput, "licenceNo").toUpperCase();
  const found = await pools.civilRegistry.query<{ status: string; validUntil: string; parties: string[] }>(
    `SELECT a.status, a.licence_valid_until AS "validUntil",
            array_agg(concat_ws(' ', p.first_name, p.middle_name, p.surname) ORDER BY p.position) AS parties
       FROM marriage_applications a JOIN marriage_parties p USING (application_no)
      WHERE a.licence_no = $1 GROUP BY a.id`,
    [licenceNo],
  );
  if (!found.rows[0]) throw new AgencyError(404, `Marriage licence ${licenceNo} not found`);
  return { licenceNo, ...found.rows[0] };
}

/** The marriage officer's record of the ceremony, which the civil registrar then checks. */
export async function submitMarriageRecord(
  pools: AgencyPools,
  account: Account,
  licenceNoInput: string,
  input: { marriageDate: string; marriagePlace: string; witnessOne: string; witnessTwo: string },
) {
  requireOfficer(account);
  const { licenceNo } = await findLicence(pools, account, licenceNoInput);
  const marriageDate = requirePastDate(input.marriageDate, "marriageDate");
  const marriagePlace = required(input.marriagePlace, "marriagePlace");
  const witnessOne = required(input.witnessOne, "witnessOne");
  const witnessTwo = required(input.witnessTwo, "witnessTwo");
  if (witnessOne.toLowerCase() === witnessTwo.toLowerCase()) {
    throw new AgencyError(400, "The witnesses must be two different people");
  }
  return inTransaction(pools.civilRegistry, async (client) => {
    const { application_no: applicationNo } = (
      await client.query<{ application_no: string }>(
        "SELECT application_no FROM marriage_applications WHERE licence_no = $1",
        [licenceNo],
      )
    ).rows[0]!;
    const licence = await lockApplication(client, applicationNo, "LICENSED");
    if (marriageDate < licence.licence_issued_on! || marriageDate > licence.licence_valid_until!) {
      throw new AgencyError(
        409,
        `Licence ${licenceNo} is valid from ${licence.licence_issued_on} until ${licence.licence_valid_until}`,
      );
    }
    await client.query(
      `UPDATE marriage_applications
          SET status = 'SOLEMNIZED', marriage_date = $2, marriage_place = $3, witness_one = $4, witness_two = $5,
              officer_account = $6, officer_name = $7, officer_authorisation_no = $8, decision_reason = NULL,
              updated_at = NOW()
        WHERE application_no = $1`,
      [
        applicationNo,
        marriageDate,
        marriagePlace,
        witnessOne,
        witnessTwo,
        account.id,
        account.fullName,
        account.authorisationNo,
      ],
    );
    return { applicationNo, licenceNo, status: "SOLEMNIZED" as const };
  });
}

/** Sends the record back to the marriage officer to correct. */
export async function returnMarriageRecord(
  pools: AgencyPools,
  applicationNo: string,
  input: { officerId: string; reason: string },
) {
  const officerId = required(input.officerId, "officerId");
  const reason = required(input.reason, "reason");
  return inTransaction(pools.civilRegistry, async (client) => {
    await lockApplication(client, applicationNo, "SOLEMNIZED");
    await client.query(
      `UPDATE marriage_applications
          SET status = 'LICENSED', decided_by = $2, decision_reason = $3, updated_at = NOW()
        WHERE application_no = $1`,
      [applicationNo, officerId, reason],
    );
    return { applicationNo, status: "LICENSED" as const };
  });
}

/**
 * Registers the marriage, tells the NPR, creates the certificate and emails the couple a
 * once-off code for it. A registration that fails part-way can be retried.
 */
export async function registerMarriage(pools: AgencyPools, applicationNo: string, officer: string) {
  const officerId = required(officer, "officerId");
  return inTransaction(pools.civilRegistry, async (client) => {
    const application = await lockApplication(client, applicationNo, "SOLEMNIZED");
    const marriageDate = application.marriage_date!;
    const parties = await partiesOf(client, applicationNo);
    const deathDates: string[] = [];
    for (const [i, party] of parties.entries()) {
      const name = nameOf(party);
      if (await isMarried(pools, client, party, applicationNo, parties[1 - i]!.uin)) {
        throw new AgencyError(409, `${name} is already married`);
      }
      const died = party.uin ? (await findInNpr(pools, party.uin)).date_of_death : null;
      if (died && died < marriageDate) throw new AgencyError(409, `${name} died on ${died}, before the marriage`);
      if (died) deathDates.push(died);
    }
    const endedOn = deathDates.sort()[0] ?? null;

    const marriageRegNo = newNumber("MR");
    const certificateNo = newNumber("MC");
    await client.query(
      `INSERT INTO marriage_records (
         marriage_reg_no, application_no, certificate_no, marriage_date, marriage_place, status, ended_on, registered_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        marriageRegNo,
        applicationNo,
        certificateNo,
        marriageDate,
        application.marriage_place,
        endedOn ? "ENDED_BY_DEATH" : "REGISTERED",
        endedOn,
        officerId,
      ],
    );
    await issueCertificate(client, {
      certificateNo,
      kind: "MARRIAGE",
      recordRef: applicationNo,
      content: {
        title: "Marriage certificate",
        fields: [
          ["First party", nameOf(parties[0])],
          ["Date of birth", parties[0].date_of_birth],
          ["Second party", nameOf(parties[1])],
          ["Date of birth", parties[1].date_of_birth],
          ["Date of marriage", marriageDate],
          ["Place of marriage", application.marriage_place],
          ["Solemnized by", `${application.officer_name} (${application.officer_authorisation_no})`],
          ["Witnesses", `${application.witness_one}, ${application.witness_two}`],
          ["Licence number", application.licence_no],
          ["Registration number", marriageRegNo],
        ],
      },
      issuedBy: officerId,
    });
    await sendDownloadCode(client, certificateNo, application.contact_email);
    await client.query(
      "UPDATE marriage_applications SET status = 'REGISTERED', updated_at = NOW() WHERE application_no = $1",
      [applicationNo],
    );
    await recordMarriage(pools, {
      ref: applicationNo,
      certificateNo,
      officerId,
      date: marriageDate,
      uins: parties.flatMap((party) => party.uin ?? []),
    });
    return { applicationNo, marriageRegNo, certificateNo };
  });
}

/** The Civil Registry's own record of a marriage also ends with a death. Safe to repeat. */
export async function closeMarriageRecordsAtDeath(client: PoolClient, uin: string, dateOfDeath: string): Promise<void> {
  await lockCivilStatus(client);
  await client.query(
    `UPDATE marriage_records SET status = 'ENDED_BY_DEATH', ended_on = $2
      WHERE status = 'REGISTERED' AND marriage_date <= $2
        AND application_no IN (SELECT application_no FROM marriage_parties WHERE uin = $1)`,
    [uin, dateOfDeath],
  );
}

// --- Lists --------------------------------------------------------------------------

const WITH_PARTIES = `
  SELECT a.*, r.certificate_no, r.marriage_reg_no, r.status AS marriage_status,
         (SELECT json_agg(json_build_object(
                   'uin', p.uin, 'name', concat_ws(' ', p.first_name, p.middle_name, p.surname),
                   'identityMethod', p.identity_method, 'identityDocumentNo', p.identity_document_no,
                   'identityCheckedBy', p.identity_checked_by, 'nationality', p.nationality,
                   'dateOfBirth', p.date_of_birth, 'freeToMarryDocNo', p.free_to_marry_doc_no
                 ) ORDER BY p.position)
            FROM marriage_parties p WHERE p.application_no = a.application_no) AS parties
    FROM marriage_applications a LEFT JOIN marriage_records r USING (application_no)`;

/** Those waiting for the registrar come first. */
export async function marriageWorklist(pools: AgencyPools): Promise<unknown[]> {
  return (
    await pools.civilRegistry.query(
      `${WITH_PARTIES} ORDER BY (a.status IN ('SUBMITTED', 'SOLEMNIZED')) DESC, a.id DESC LIMIT 100`,
    )
  ).rows;
}

/** The applications an account submitted, and the ceremonies it conducted. */
export async function accountApplications(pools: AgencyPools, account: Account) {
  const res = await pools.civilRegistry.query(
    `SELECT application_no AS "applicationNo", status, licence_no AS "licenceNo",
            licence_valid_until AS "validUntil", decision_reason AS "reason", certificate_no AS "certificateNo",
            ARRAY(SELECT party->>'name' FROM json_array_elements(parties) party) AS parties
       FROM (${WITH_PARTIES} WHERE $1 IN (a.submitted_by, a.officer_account)) mine
      ORDER BY id DESC LIMIT 100`,
    [account.id],
  );
  return res.rows;
}

/** The licence, for the account that applied for it. */
export async function licenceDocument(pools: AgencyPools, account: Account, licenceNo: string): Promise<string> {
  const own = await pools.civilRegistry.query(
    "SELECT 1 FROM marriage_applications WHERE licence_no = $1 AND submitted_by = $2",
    [licenceNo, account.id],
  );
  if (own.rows.length === 0) throw new AgencyError(404, `Marriage licence ${licenceNo} not found`);
  return certificateDocument(pools, licenceNo, "PORTAL");
}

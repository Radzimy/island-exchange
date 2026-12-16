import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { AgencyPools } from "../agencyPools.js";
import { inTransaction } from "../transaction.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError, clean, required } from "./agencyCommon.js";
import { ineligibility, readNprPersons, requireResident, type NprPerson } from "./nprPerson.js";
import { addYears, BIOMETRIC_MIN_AGE, ensureUinTables, todayInTci } from "./uinAllocator.js";

export const DIGITAL_ID_MIN_AGE = 14;
const CARD_YEARS = 10;

export interface Enrolment {
  uin: string;
  /** What the person presents, checked against the NPR. */
  firstName: string;
  surname: string;
  dateOfBirth: string;
  officerId: string;
  /** References to the captures; needed once, from age 12. */
  faceRef?: string | null;
  fingerprintRef?: string | null;
  abisSearchRef?: string | null;
  /** The UIN the ABIS search found, if any. */
  abisMatchedUin?: string | null;
  /** Needed when the person's current card is still valid: lost, damaged, details changed. */
  replaceReason?: string | null;
}

interface HolderRow {
  uin: string;
  biometrics_taken_at: Date | null;
  digital_id: string | null;
}

interface CardRow {
  card_no: string;
  uin: string;
  date_of_birth: string;
  valid_until: string;
  status: "ACTIVE" | "EXPIRED" | "REPLACED" | "CANCELLED";
}

function hasReachedAge(dateOfBirth: string, age: number): boolean {
  return addYears(dateOfBirth, age) <= todayInTci();
}

const sameText = (a: string, b: string | null) =>
  b !== null && a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();

function requireMatchingDetails(input: Enrolment, person: NprPerson): void {
  const different = [
    sameText(input.firstName, person.first_name) ? null : "first name",
    sameText(input.surname, person.surname) ? null : "surname",
    input.dateOfBirth === person.date_of_birth ? null : "date of birth",
  ].filter(Boolean);
  if (different.length > 0) {
    throw new AgencyError(409, `The ${different.join(", ")} given for ${input.uin} does not match the NPR`);
  }
}

/** The card ends with the permit, after 10 years, or at 12 when biometrics are due, whichever is first. */
function cardExpiry(person: NprPerson): string {
  const limits = [addYears(todayInTci(), CARD_YEARS)];
  if (person.permit_expiry) limits.push(person.permit_expiry);
  if (!hasReachedAge(person.date_of_birth, BIOMETRIC_MIN_AGE)) {
    limits.push(addYears(person.date_of_birth, BIOMETRIC_MIN_AGE));
  }
  return limits.sort()[0]!;
}

/** Stores the biometric references, and tells the NPR that ABIS can now find this person. */
async function recordBiometrics(pools: AgencyPools, client: PoolClient, input: Enrolment): Promise<void> {
  const faceRef = clean(input.faceRef);
  const fingerprintRef = clean(input.fingerprintRef);
  const abisSearchRef = clean(input.abisSearchRef);
  if (!faceRef || !fingerprintRef || !abisSearchRef) {
    throw new AgencyError(
      400,
      `From age ${BIOMETRIC_MIN_AGE}, faceRef, fingerprintRef and abisSearchRef are required`,
    );
  }
  await client.query(
    `UPDATE nid_holders
        SET face_ref = $2, fingerprint_ref = $3, abis_search_ref = $4, biometrics_taken_at = NOW()
      WHERE uin = $1`,
    [input.uin, faceRef, fingerprintRef, abisSearchRef],
  );
  await ensureUinTables(pools.nprNid);
  await pools.nprNid.query(
    "INSERT INTO person_biometrics (uin, abis_search_ref) VALUES ($1,$2) ON CONFLICT (uin) DO NOTHING",
    [input.uin, abisSearchRef],
  );
}

async function issueDigitalIdTo(client: PoolClient, uin: string): Promise<string> {
  const digitalId = `DID-${randomUUID()}`;
  await client.query("UPDATE nid_holders SET digital_id = $2, digital_id_issued_at = NOW() WHERE uin = $1", [
    uin,
    digitalId,
  ]);
  return digitalId;
}

async function endCard(client: PoolClient, cardNo: string, status: CardRow["status"], reason: string): Promise<void> {
  await client.query("UPDATE nid_cards SET status = $2, ended_reason = $3 WHERE card_no = $1", [
    cardNo,
    status,
    reason,
  ]);
}

/**
 * Checks a person against the NPR and issues their card: a first card, a renewal or a
 * replacement. Biometrics are taken once, from age 12. From 14 they also get a digital ID.
 */
export async function enrol(pools: AgencyPools, request: Enrolment) {
  const officerId = required(request.officerId, "officerId");
  const input = { ...request, uin: required(request.uin, "uin") };
  const person = await requireResident(pools, input.uin);
  requireMatchingDetails(input, person);
  const matchedUin = clean(input.abisMatchedUin);
  if (matchedUin && matchedUin !== input.uin) {
    throw new AgencyError(409, `These biometrics belong to ${matchedUin}, not ${input.uin}; no card can be issued`);
  }

  return inTransaction(pools.nid, async (client) => {
    await client.query("INSERT INTO nid_holders (uin) VALUES ($1) ON CONFLICT (uin) DO NOTHING", [input.uin]);
    const holder = (
      await client.query<HolderRow>("SELECT * FROM nid_holders WHERE uin = $1 FOR UPDATE", [input.uin])
    ).rows[0]!;

    const current = (
      await client.query<CardRow>("SELECT * FROM nid_cards WHERE uin = $1 AND status = 'ACTIVE'", [input.uin])
    ).rows[0];
    if (current && current.valid_until < todayInTci()) {
      await endCard(client, current.card_no, "EXPIRED", "Past its expiry date");
    } else if (current) {
      const reason = clean(input.replaceReason);
      if (!reason) {
        throw new AgencyError(
          409,
          `${input.uin} already holds card ${current.card_no}, valid until ${current.valid_until}; give a reason to replace it`,
        );
      }
      await endCard(client, current.card_no, "REPLACED", reason);
    }

    if (!holder.biometrics_taken_at && hasReachedAge(person.date_of_birth, BIOMETRIC_MIN_AGE)) {
      await recordBiometrics(pools, client, input);
    }
    const digitalId =
      holder.digital_id ??
      (hasReachedAge(person.date_of_birth, DIGITAL_ID_MIN_AGE) ? await issueDigitalIdTo(client, input.uin) : null);

    const seq = await client.query<{ id: string }>("SELECT nextval(pg_get_serial_sequence('nid_cards', 'id')) AS id");
    const id = seq.rows[0]!.id;
    const cardNo = `NID-${todayInTci().slice(0, 4)}-${id.padStart(5, "0")}`;
    const validUntil = cardExpiry(person);
    await client.query(
      `INSERT INTO nid_cards (
         id, card_no, uin, full_name, date_of_birth, sex, citizenship, residency_basis,
         valid_from, valid_until, issued_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        id,
        cardNo,
        input.uin,
        person.full_name,
        person.date_of_birth,
        person.sex,
        person.citizenship,
        person.residency_basis,
        todayInTci(),
        validUntil,
        officerId,
      ],
    );
    await audit("NID_CARD_ISSUED", cardNo, input.uin);
    return { cardNo, uin: input.uin, validUntil, digitalId };
  });
}

/**
 * Issues the card of a newly named child without a separate enrolment. Returns the card
 * they already hold if it is still right, or null from age 12, when they must come in
 * for biometrics.
 */
export async function issueCardToNamedChild(pools: AgencyPools, uin: string, officerId: string): Promise<string | null> {
  const person = await requireResident(pools, uin);
  if (hasReachedAge(person.date_of_birth, BIOMETRIC_MIN_AGE)) return null;

  const current = await pools.nid.query<CardRow>(
    `SELECT * FROM nid_cards
      WHERE uin = $1 AND status = 'ACTIVE' AND valid_until >= $2 AND full_name = $3 AND residency_basis = $4`,
    [uin, todayInTci(), person.full_name, person.residency_basis],
  );
  if (current.rows[0]) return current.rows[0].card_no;

  const card = await enrol(pools, {
    uin,
    firstName: person.first_name ?? "",
    surname: person.surname ?? "",
    dateOfBirth: person.date_of_birth,
    officerId,
    replaceReason: "Details changed when the child's name was registered",
  });
  return card.cardNo;
}

function audit(action: string, requestId: string, uin: string): Promise<void> {
  return appendAuditLog({
    sourceSystem: "NID",
    targetSystem: "NPR",
    action,
    requestId,
    uinOrRef: uin,
    outcome: "SUCCESS",
  });
}

/** For a holder who has turned 14 since their card was issued. */
export async function issueDigitalId(pools: AgencyPools, cardNo: string) {
  const { uin, date_of_birth } = await verifyCard(pools, cardNo);
  if (!hasReachedAge(date_of_birth, DIGITAL_ID_MIN_AGE)) {
    throw new AgencyError(409, `A digital ID is issued from age ${DIGITAL_ID_MIN_AGE}`);
  }
  return inTransaction(pools.nid, async (client) => {
    const holder = (await client.query<HolderRow>("SELECT * FROM nid_holders WHERE uin = $1 FOR UPDATE", [uin])).rows[0]!;
    if (holder.digital_id) throw new AgencyError(409, `${uin} already has a digital ID`);
    if (!holder.biometrics_taken_at) throw new AgencyError(409, `${uin} has no biometrics yet; issue a new card first`);
    const digitalId = await issueDigitalIdTo(client, uin);
    await audit("NID_DIGITAL_ID_ISSUED", uin, uin);
    return { uin, digitalId };
  });
}

/**
 * Checks that a card is genuine, in date, and that its holder may still live in the TCI
 * according to the NPR right now. Returns the holder as the NPR knows them.
 */
export async function verifyCard(pools: AgencyPools, cardNo: string) {
  const card = (await pools.nid.query<CardRow>("SELECT * FROM nid_cards WHERE card_no = $1", [cardNo])).rows[0];
  if (!card) throw new AgencyError(404, `NID card ${cardNo} not found`);
  if (card.status !== "ACTIVE") throw new AgencyError(409, `NID card ${cardNo} is ${card.status.toLowerCase()}`);
  if (card.valid_until < todayInTci()) throw new AgencyError(409, `NID card ${cardNo} expired on ${card.valid_until}`);
  return requireResident(pools, card.uin);
}

/** Closes cards that have expired or whose holder died or lost the right to stay. Meant to run daily. */
export async function refreshCards(pools: AgencyPools): Promise<{ closed: string[] }> {
  const cards = (await pools.nid.query<CardRow>("SELECT * FROM nid_cards WHERE status = 'ACTIVE' ORDER BY id")).rows;
  const persons = await readNprPersons(pools, cards.map((card) => card.uin));

  const closed: string[] = [];
  for (const card of cards) {
    const problem = ineligibility(persons.get(card.uin));
    const expired = card.valid_until < todayInTci();
    if (!problem && !expired) continue;

    await inTransaction(pools.nid, async (client) => {
      const still = await client.query("SELECT 1 FROM nid_cards WHERE card_no = $1 AND status = 'ACTIVE' FOR UPDATE", [
        card.card_no,
      ]);
      if (still.rows.length === 0) return;
      await endCard(client, card.card_no, problem ? "CANCELLED" : "EXPIRED", problem ?? "Past its expiry date");
      await audit(problem ? "NID_CARD_CANCELLED" : "NID_CARD_EXPIRED", card.card_no, card.uin);
      closed.push(card.card_no);
    });
  }
  return { closed };
}

export async function nidState(pools: AgencyPools) {
  const cards = await pools.nid.query(
    `SELECT c.*, h.biometrics_taken_at IS NOT NULL AS has_biometrics, h.digital_id
       FROM nid_cards c JOIN nid_holders h USING (uin)
      ORDER BY c.id DESC LIMIT 100`,
  );
  return { cards: cards.rows };
}

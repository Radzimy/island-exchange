import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { AgencyPools } from "../agencyPools.js";
import { inTransaction } from "../transaction.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError, clean, required } from "./agencyCommon.js";
import type { MemberAgency } from "./memberIdentity.js";
import { ineligibility, readNprPersons, requireResident, type NprPerson, type Resident } from "./nprPerson.js";
import { addYears, BIOMETRIC_MIN_AGE, todayInTci } from "./uinAllocator.js";

export const DIGITAL_ID_MIN_AGE = 14;
const CARD_YEARS = 10;

export interface Enrolment {
  uin: string;
  officerId: string;
  /** Needed once, from age 12: a JPEG of the face in base64, and a reference to the fingerprint scan. */
  photo?: string | null;
  fingerprintRef?: string | null;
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

/** Someone the NPR knows by name and who may hold a card; the name is printed on it. */
async function requireCardHolder(pools: AgencyPools, uin: string): Promise<Resident> {
  const person = await requireResident(pools, uin);
  if (!person.first_name || !person.surname) {
    throw new AgencyError(409, `${uin} has no first name and surname in the NPR yet`);
  }
  return person;
}

type Biometrics = "NEEDED" | "ON_FILE" | "NOT_NEEDED";

/** Face and fingerprints are taken once, from age 12. */
function biometricsFor(person: NprPerson, holder: HolderRow | undefined): Biometrics {
  if (holder?.biometrics_taken_at) return "ON_FILE";
  return hasReachedAge(person.date_of_birth, BIOMETRIC_MIN_AGE) ? "NEEDED" : "NOT_NEEDED";
}

/** The card a person can use today, or null. */
export async function validCard(pools: AgencyPools, uin: string) {
  const res = await pools.nid.query<{ cardNo: string; validUntil: string; hasPhoto: boolean }>(
    `SELECT card_no AS "cardNo", valid_until AS "validUntil",
            EXISTS (SELECT 1 FROM nid_photos p WHERE p.uin = c.uin) AS "hasPhoto"
       FROM nid_cards c
      WHERE uin = $1 AND status = 'ACTIVE' AND valid_until >= $2`,
    [uin, todayInTci()],
  );
  return res.rows[0] ?? null;
}

/** The person's details from the NPR, and what is needed to issue their card. */
export async function findPerson(pools: AgencyPools, uinInput: string) {
  const uin = required(uinInput, "uin");
  const person = await requireCardHolder(pools, uin);
  const holder = (await pools.nid.query<HolderRow>("SELECT * FROM nid_holders WHERE uin = $1", [uin])).rows[0];
  const card = await validCard(pools, uin);
  // The unique part makes every search an entry of its own, not a retry of the first.
  await audit("NID_PERSON_LOOKUP", `${uin}:${randomUUID()}`, uin);
  return {
    uin,
    firstName: person.first_name,
    surname: person.surname,
    dateOfBirth: person.date_of_birth,
    sex: person.sex,
    citizenship: person.citizenship,
    residencyBasis: person.residency_basis,
    biometrics: biometricsFor(person, holder),
    cardValidUntil: cardExpiry(person),
    currentCard: card && { cardNo: card.cardNo, validUntil: card.validUntil },
  };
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

function readJpeg(base64: string): Buffer {
  const jpeg = Buffer.from(base64, "base64");
  const isJpeg = jpeg.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  if (!isJpeg) throw new AgencyError(400, "photo must be a JPEG in base64");
  return jpeg;
}

/**
 * Stores the photo and a reference to the fingerprints. They are not searched in ABIS, so the NPR is not told
 * that ABIS can find this person: the duplicate check keeps comparing their details.
 */
async function recordBiometrics(client: PoolClient, input: Enrolment): Promise<void> {
  const photo = clean(input.photo);
  const fingerprintRef = clean(input.fingerprintRef);
  if (!photo || !fingerprintRef) {
    throw new AgencyError(400, `From age ${BIOMETRIC_MIN_AGE}, photo and fingerprintRef are required`);
  }
  const jpeg = readJpeg(photo);
  await client.query(
    "UPDATE nid_holders SET face_ref = $2, fingerprint_ref = $3, biometrics_taken_at = NOW() WHERE uin = $1",
    [input.uin, `FACE-${randomUUID()}`, fingerprintRef],
  );
  await client.query("INSERT INTO nid_photos (uin, jpeg) VALUES ($1,$2)", [input.uin, jpeg]);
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
 * Issues a card with the person's details from the NPR: a first card, a renewal or a
 * replacement. Biometrics are taken once, from age 12. From 14 they also get a digital ID.
 */
export async function enrol(pools: AgencyPools, request: Enrolment) {
  const officerId = required(request.officerId, "officerId");
  const input = { ...request, uin: required(request.uin, "uin") };
  const person = await requireCardHolder(pools, input.uin);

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

    if (biometricsFor(person, holder) === "NEEDED") await recordBiometrics(client, input);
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

/** The holder's photo, for the card or for another agency to check who they are. Every view is in the audit log. */
export async function cardPhoto(pools: AgencyPools, cardNo: string, viewer: "NID" | MemberAgency): Promise<Buffer> {
  const res = await pools.nid.query<{ uin: string; jpeg: Buffer }>(
    "SELECT uin, jpeg FROM nid_cards JOIN nid_photos USING (uin) WHERE card_no = $1",
    [cardNo],
  );
  const photo = res.rows[0];
  if (!photo) throw new AgencyError(404, `There is no photo for card ${cardNo}`);
  await appendAuditLog({
    sourceSystem: viewer,
    targetSystem: "NID",
    action: "NID_PHOTO_VIEWED",
    requestId: `${cardNo}:${randomUUID()}`,
    uinOrRef: photo.uin,
    outcome: "SUCCESS",
  });
  return photo.jpeg;
}

export async function nidState(pools: AgencyPools) {
  const cards = await pools.nid.query(
    `SELECT c.*, h.biometrics_taken_at IS NOT NULL AS has_biometrics, h.digital_id,
            EXISTS (SELECT 1 FROM nid_photos p WHERE p.uin = c.uin) AS has_photo
       FROM nid_cards c JOIN nid_holders h USING (uin)
      ORDER BY c.id DESC LIMIT 100`,
  );
  return { cards: cards.rows };
}

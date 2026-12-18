import type { Pool, PoolClient } from "pg";
import { inTransaction } from "../transaction.js";
import { AgencyError } from "./agencyCommon.js";

/** The citizenship the NPR shows for everyone with Islander Status. */
export const TCI_CITIZENSHIP = "Turks and Caicos Islands";

export type PermitStatus = "ACTIVE" | "EXPIRED" | "WITHDRAWN" | "RENEWED" | "SUPERSEDED";
export type ResidencyEventType =
  | "PERMIT_GRANTED"
  | "PERMIT_RENEWED"
  | "PERMIT_EXPIRED"
  | "PERMIT_WITHDRAWN"
  | "PERMIT_SUPERSEDED";

/** The personal details Islander Status sends to the NPR (docs/agency-databases.md). */
export interface IslanderRecord {
  uin: string;
  firstName: string;
  middleName: string | null;
  surname: string;
  sex: string;
  address: string;
}

/** The minimum data set Immigration sends to the NPR (docs/agency-databases.md). */
export interface ImmigrationRecord {
  uin: string;
  firstName: string;
  middleName: string | null;
  surname: string;
  sex: string;
  citizenship: string;
  maritalStatus: string;
  address: string;
  permitType: string;
  permitNo: string;
  permitStatus: PermitStatus;
  expiryDate: string;
}

export function fullNameOf(p: { firstName: string; middleName: string | null; surname: string }): string {
  return [p.firstName, p.middleName, p.surname].filter(Boolean).join(" ");
}

/**
 * Applies one permit change to the NPR and records it as an event. Safe to repeat:
 * an event already recorded changes nothing.
 *
 * Personal details are updated only by a grant or renewal, when Immigration has
 * just checked them; when a permit ends, the event carries the NPR's own details.
 * Life status is never taken from Immigration, because the NPR learns of deaths
 * from the Civil Registry.
 */
export async function recordPermitChange(
  nprPool: Pool,
  change: {
    eventType: ResidencyEventType;
    effectiveDate: string;
    record: ImmigrationRecord;
    replacesPermitNo?: string | null;
  },
): Promise<void> {
  const { eventType, record } = change;
  await inTransaction(nprPool, async (client) => {
    const res = await client.query<{
      life_status: string;
      islander_status: string | null;
      details: Partial<ImmigrationRecord>;
    }>(
      `SELECT life_status, islander_status,
              json_build_object('firstName', first_name, 'middleName', middle_name, 'surname', surname,
                                'sex', sex, 'citizenship', citizenship, 'maritalStatus', marital_status,
                                'address', address) AS details
         FROM persons WHERE uin = $1 FOR UPDATE`,
      [record.uin],
    );
    const person = res.rows[0];
    if (!person) throw new Error(`UIN ${record.uin} is not in the population registry`);

    const eventId = `RES-${record.permitNo}-${eventType}`;
    const seen = await client.query("SELECT 1 FROM residency_events WHERE event_id = $1", [eventId]);
    if (seen.rows.length > 0) return;

    const issued = eventType === "PERMIT_GRANTED" || eventType === "PERMIT_RENEWED";
    let details = person.details;
    if (issued) {
      if (person.islander_status === "ISLANDER") {
        throw new AgencyError(409, `${record.uin} has Islander Status and does not need a permit`);
      }
      // A name or marital status the Civil Registry has registered is not overwritten.
      const updated = await client.query<{ details: Partial<ImmigrationRecord> }>(
        `UPDATE persons
            SET full_name = CASE WHEN name_registered THEN full_name ELSE $2 END,
                first_name = CASE WHEN name_registered THEN first_name ELSE $3 END,
                middle_name = CASE WHEN name_registered THEN middle_name ELSE $4 END,
                surname = CASE WHEN name_registered THEN surname ELSE $5 END,
                marital_status = CASE WHEN marital_status_registered THEN marital_status ELSE $8 END,
                sex = $6, citizenship = $7, address = $9, updated_at = NOW()
          WHERE uin = $1
      RETURNING json_build_object('firstName', first_name, 'middleName', middle_name, 'surname', surname,
                                  'maritalStatus', marital_status) AS details`,
        [
          record.uin,
          fullNameOf(record),
          record.firstName,
          record.middleName,
          record.surname,
          record.sex,
          record.citizenship,
          record.maritalStatus,
          record.address,
        ],
      );
      details = updated.rows[0]!.details;
    }

    await client.query(
      `INSERT INTO person_permits (permit_no, uin, permit_type, permit_status, expiry_date)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (permit_no) DO UPDATE
         SET permit_status = EXCLUDED.permit_status, updated_at = NOW()`,
      [record.permitNo, record.uin, record.permitType, record.permitStatus, record.expiryDate],
    );
    if (change.replacesPermitNo) {
      await client.query(
        "UPDATE person_permits SET permit_status = 'RENEWED', updated_at = NOW() WHERE permit_no = $1",
        [change.replacesPermitNo],
      );
    }

    await client.query(
      `INSERT INTO residency_events (event_id, event_type, uin, permit_no, effective_date, payload)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        eventId,
        eventType,
        record.uin,
        record.permitNo,
        change.effectiveDate,
        JSON.stringify({ ...record, ...details, lifeStatus: person.life_status }),
      ],
    );
  });
}

/**
 * Marks a person as an Islander with TCI citizenship in the NPR and records it as
 * an event. Safe to repeat. The citizenship held before is kept, in case the
 * status ends. Marital status is not sent, so the NPR keeps what it has.
 */
export async function recordIslanderGranted(
  nprPool: Pool,
  cardNo: string,
  record: IslanderRecord,
  effectiveDate: string,
): Promise<void> {
  await inTransaction(nprPool, async (client) => {
    const updated = await client.query<{ details: Partial<IslanderRecord> }>(
      `UPDATE persons
          SET full_name = CASE WHEN name_registered THEN full_name ELSE $2 END,
              first_name = CASE WHEN name_registered THEN first_name ELSE $3 END,
              middle_name = CASE WHEN name_registered THEN middle_name ELSE $4 END,
              surname = CASE WHEN name_registered THEN surname ELSE $5 END,
              sex = $6, address = $7, updated_at = NOW(),
              prior_citizenship = CASE WHEN islander_status = 'ISLANDER' THEN prior_citizenship
                                       ELSE citizenship END,
              citizenship = $8,
              islander_status = 'ISLANDER'
        WHERE uin = $1
    RETURNING json_build_object('firstName', first_name, 'middleName', middle_name, 'surname', surname) AS details`,
      [
        record.uin,
        fullNameOf(record),
        record.firstName,
        record.middleName,
        record.surname,
        record.sex,
        record.address,
        TCI_CITIZENSHIP,
      ],
    );
    if (updated.rowCount === 0) throw new Error(`UIN ${record.uin} is not in the population registry`);
    await insertIslanderEvent(client, "GRANTED", cardNo, record.uin, effectiveDate, {
      ...record,
      ...updated.rows[0]!.details,
      islanderStatus: "ISLANDER",
      citizenship: TCI_CITIZENSHIP,
    });
  });
}

export interface IslanderParent {
  uin: string;
  full_name: string;
  address: string | null;
}

/** The first of these parents who was an Islander on a date: of the child's birth, or adoption. */
export async function findIslanderParent(
  nprPool: Pool,
  parentUins: (string | null)[],
  onDate: string,
): Promise<IslanderParent | null> {
  // Births can be registered before the Islander Status tables are set up.
  const ready = await nprPool.query<{ ok: boolean }>("SELECT to_regclass('residency_events') IS NOT NULL AS ok");
  if (!ready.rows[0]?.ok) return null;

  const res = await nprPool.query<IslanderParent>(
    `SELECT p.uin, p.full_name, p.address
       FROM persons p
       JOIN LATERAL (
         SELECT event_type FROM residency_events
          WHERE uin = p.uin AND event_type LIKE 'ISLANDER_STATUS_%' AND effective_date <= $2
          ORDER BY effective_date DESC, id DESC
          LIMIT 1
       ) latest ON latest.event_type = 'ISLANDER_STATUS_GRANTED'
      WHERE p.uin = ANY($1::text[])
      ORDER BY array_position($1::text[], p.uin)
      LIMIT 1`,
    [parentUins, onDate],
  );
  return res.rows[0] ?? null;
}

/**
 * Makes a child an Islander through a parent, from their birth or adoption. Safe to repeat.
 * A status that has ended can be acquired again by adoption, but not by birth. Returns
 * whether the child is an Islander now.
 */
export async function recordIslanderThroughParent(
  nprPool: Pool,
  child: { uin: string; by: "BIRTH" | "ADOPTION"; eventRef: string; effectiveDate: string; address: string | null },
): Promise<boolean> {
  const { uin } = child;
  return inTransaction(nprPool, async (client) => {
    const granted = await client.query(
      `UPDATE persons
          SET islander_status = 'ISLANDER', prior_citizenship = citizenship, citizenship = $2,
              address = COALESCE(address, $3), updated_at = NOW()
        WHERE uin = $1
          AND (islander_status IS NULL OR ($4 AND islander_status <> 'ISLANDER'))`,
      [uin, TCI_CITIZENSHIP, child.address, child.by === "ADOPTION"],
    );
    const person = (
      await client.query<{ islander_status: string | null; details: object }>(
        `SELECT islander_status,
                json_build_object('uin', uin, 'firstName', first_name, 'middleName', middle_name,
                                  'surname', surname, 'sex', sex, 'address', address,
                                  'islanderStatus', islander_status, 'citizenship', citizenship) AS details
           FROM persons WHERE uin = $1`,
        [uin],
      )
    ).rows[0];
    if (!person) throw new Error(`UIN ${uin} is not in the population registry`);
    if (granted.rowCount === 1) {
      await insertIslanderEvent(client, "GRANTED", child.eventRef, uin, child.effectiveDate, person.details);
    }
    return person.islander_status === "ISLANDER";
  });
}

export async function recordChildName(
  nprPool: Pool,
  uin: string,
  name: { firstName: string; middleName: string | null; surname: string },
): Promise<void> {
  const res = await nprPool.query(
    `UPDATE persons
        SET full_name = $2, first_name = $3, middle_name = $4, surname = $5, updated_at = NOW()
      WHERE uin = $1`,
    [uin, fullNameOf(name), name.firstName, name.middleName, name.surname],
  );
  if (res.rowCount === 0) throw new Error(`UIN ${uin} is not in the population registry`);
}

export const DETAIL_FIELDS = ["ADDRESS", "SURNAME"] as const;

/**
 * Simulates a correction to someone's details in the NPR, so that there is a change to
 * push to the agencies. Deaths, permits and statuses come from their own agencies.
 */
export async function changeDetails(
  nprPool: Pool,
  uin: string,
  field: (typeof DETAIL_FIELDS)[number],
  value: string,
): Promise<void> {
  await inTransaction(nprPool, async (client) => {
    const person = (
      await client.query<{
        first_name: string | null;
        middle_name: string | null;
        surname: string | null;
        address: string | null;
        life_status: string;
      }>("SELECT first_name, middle_name, surname, address, life_status FROM persons WHERE uin = $1 FOR UPDATE", [uin])
    ).rows[0];
    if (!person) throw new AgencyError(404, `${uin}: Not in the population registry`);
    if (person.life_status === "DECEASED") throw new AgencyError(409, `${uin}: Registered as deceased`);
    if (value === (field === "ADDRESS" ? person.address : person.surname)) {
      throw new AgencyError(409, "The NPR already has that value");
    }

    if (field === "ADDRESS") {
      await client.query("UPDATE persons SET address = $2, updated_at = NOW() WHERE uin = $1", [uin, value]);
      return;
    }
    if (!person.first_name || !person.surname) {
      throw new AgencyError(409, `${uin} has no first name and surname in the NPR yet`);
    }
    const fullName = fullNameOf({ firstName: person.first_name, middleName: person.middle_name, surname: value });
    await client.query("UPDATE persons SET surname = $2, full_name = $3, updated_at = NOW() WHERE uin = $1", [
      uin,
      value,
      fullName,
    ]);
  });
}

/** Records the end of Islander Status and puts back the earlier citizenship. Safe to repeat. */
export async function recordIslanderEnded(
  nprPool: Pool,
  cardNo: string,
  uin: string,
  islanderStatus: "REVOKED" | "RENOUNCED",
  effectiveDate: string,
): Promise<void> {
  await inTransaction(nprPool, async (client) => {
    await client.query(
      `UPDATE persons
          SET islander_status = $2, citizenship = prior_citizenship, prior_citizenship = NULL, updated_at = NOW()
        WHERE uin = $1 AND islander_status = 'ISLANDER'`,
      [uin, islanderStatus],
    );
    const person = await client.query<{ citizenship: string | null }>(
      "SELECT citizenship FROM persons WHERE uin = $1",
      [uin],
    );
    await insertIslanderEvent(client, islanderStatus, cardNo, uin, effectiveDate, {
      uin,
      islanderStatus,
      citizenship: person.rows[0]?.citizenship ?? null,
    });
  });
}

async function insertIslanderEvent(
  client: PoolClient,
  change: "GRANTED" | "REVOKED" | "RENOUNCED",
  cardNo: string,
  uin: string,
  effectiveDate: string,
  payload: object,
): Promise<void> {
  const eventType = `ISLANDER_STATUS_${change}`;
  await client.query(
    `INSERT INTO residency_events (event_id, event_type, uin, effective_date, payload)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (event_id) DO NOTHING`,
    [`RES-${cardNo}-${eventType}`, eventType, uin, effectiveDate, JSON.stringify(payload)],
  );
}

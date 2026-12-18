import type { PoolClient } from "pg";
import type { AgencyPools } from "../agencyPools.js";
import { inTransaction } from "../transaction.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError } from "./agencyCommon.js";
import { fullNameOf } from "./nprResidency.js";
import { endMarriageAtDeath, setUnmarried, writeRelationship, type RelationshipSource } from "./relationships.js";

// What the Civil Registry sends the NPR when it registers a marriage, divorce or adoption.
// Each is one transaction on the NPR and safe to repeat with the same reference.

interface Registered {
  /** The Civil Registry's own number for the marriage, divorce or adoption. */
  ref: string;
  certificateNo: string;
  officerId: string;
}

export interface NprRecord {
  uin: string;
  full_name: string;
  first_name: string | null;
  middle_name: string | null;
  surname: string | null;
  sex: string | null;
  date_of_birth: string;
  date_of_death: string | null;
  life_status: string;
  citizenship: string | null;
  marital_status: string | null;
  islander_status: string | null;
}

export async function findInNpr(pools: AgencyPools, uin: string): Promise<NprRecord> {
  const person = (
    await pools.nprNid.query<NprRecord>(
      `SELECT uin, full_name, first_name, middle_name, surname, sex, date_of_birth, date_of_death,
              life_status, citizenship, marital_status, islander_status
         FROM persons WHERE uin = $1`,
      [uin],
    )
  ).rows[0];
  if (!person) throw new AgencyError(404, `${uin}: Not in the population registry`);
  return person;
}

const sourceOf = (registered: Registered): RelationshipSource => ({
  evidence: "CIVIL_REGISTRY",
  agency: "CIVIL_REGISTRY",
  ...registered,
});

async function recordEvent(
  client: PoolClient,
  type: "MARRIAGE" | "DIVORCE" | "ADOPTION",
  uin: string,
  date: string,
  registered: Registered,
): Promise<void> {
  await client.query(
    `INSERT INTO vital_events (event_id, event_type, uin, event_date, certificate_no, source_system, nhip_synced)
     VALUES ($1,$2,$3,$4,$5,'CIV_REG',false)
     ON CONFLICT (event_id) DO UPDATE SET certificate_no = EXCLUDED.certificate_no`,
    [`EVT-${registered.ref}-${uin}`, `${type}_REGISTERED`, uin, date, registered.certificateNo],
  );
}

const audit = (action: string, ref: string) =>
  appendAuditLog({ sourceSystem: "CIV_REG", targetSystem: "NPR", action, requestId: ref, outcome: "SUCCESS" });

/** `uins` holds one or two people: a visitor who marries here has no UIN. */
export async function recordMarriage(
  pools: AgencyPools,
  marriage: Registered & { date: string; uins: string[] },
): Promise<void> {
  const { uins, date } = marriage;
  const deaths = await inTransaction(pools.nprNid, async (client) => {
    const [first, second] = uins;
    if (first && second) {
      await writeRelationship(
        client,
        { type: "SPOUSE_OF", personUin: first, relatedUin: second, basis: "MARRIAGE", startDate: date },
        sourceOf(marriage),
      );
    }
    for (const uin of uins) await recordEvent(client, "MARRIAGE", uin, date, marriage);
    const people = await client.query<{ uin: string; date_of_death: string | null }>(
      `UPDATE persons SET marital_status = 'MARRIED', marital_status_registered = TRUE, updated_at = NOW()
        WHERE uin = ANY($1) RETURNING uin, date_of_death`,
      [uins],
    );
    return people.rows;
  });
  // Someone may die between the wedding and its registration.
  for (const { uin, date_of_death } of deaths) {
    if (date_of_death) await endMarriageAtDeath(pools, uin, date_of_death);
  }
  await audit("MARRIAGE_REGISTERED", marriage.ref);
}

/** Ends the marriage in the NPR, and keeps a record of it if the NPR never knew of it. */
export async function recordDivorce(
  pools: AgencyPools,
  divorce: Registered & { decreeDate: string; uins: string[] },
): Promise<void> {
  const { uins, decreeDate, ref } = divorce;
  await inTransaction(pools.nprNid, async (client) => {
    if (uins.length === 2) {
      const pair = [...uins].sort();
      await client.query(
        `UPDATE person_relationships
            SET end_date = $3, end_reason = 'DIVORCE', ended_by_ref = $4, updated_at = NOW()
          WHERE relationship_type = 'SPOUSE_OF' AND end_date IS NULL
            AND person_uin IN ($1, $2) AND related_uin IN ($1, $2)`,
        [...pair, decreeDate, ref],
      );
      await client.query(
        `INSERT INTO person_relationships (
           relationship_type, person_uin, related_uin, basis, evidence, end_date, end_reason, ended_by_ref,
           source_agency, source_ref, certificate_no, approved_by
         )
         SELECT 'SPOUSE_OF', LEAST($1::text, $2::text), GREATEST($1::text, $2::text), 'MARRIAGE', 'CIVIL_REGISTRY',
                $3::date, 'DIVORCE', $4::text, 'CIVIL_REGISTRY', $4::text, $5, $6
          WHERE NOT EXISTS (SELECT 1 FROM person_relationships WHERE ended_by_ref = $4)`,
        [...pair, decreeDate, ref, divorce.certificateNo, divorce.officerId],
      );
    }
    await setUnmarried(client, uins, "DIVORCED");
    await client.query("UPDATE persons SET marital_status_registered = TRUE WHERE uin = ANY($1)", [uins]);
    for (const uin of uins) await recordEvent(client, "DIVORCE", uin, decreeDate, divorce);
  });
  await audit("DIVORCE_REGISTERED", ref);
}

/**
 * Gives the child the new name and makes `parents` their only current parents. A birth
 * parent on the list, as in an adoption by a step-parent, stays a parent by birth.
 */
export async function recordAdoption(
  pools: AgencyPools,
  adoption: Registered & {
    childUin: string;
    decreeDate: string;
    name: { firstName: string; middleName: string | null; surname: string };
    /** For a child who had no record before. */
    citizenship: string | null;
    /** Those who are not adopting are birth parents who stay parents. */
    parents: { uin: string; sex: string | null; adopting: boolean }[];
  },
): Promise<void> {
  const { childUin, name, parents, ref, decreeDate } = adoption;
  const parentUins = parents.map((parent) => parent.uin);
  // "Mother" and "father" only tell two parents apart when there is one of each.
  const sameSex = parents.length === 2 && parents[0]!.sex === parents[1]!.sex;
  const roleOf = (sex: string | null) => (sameSex ? null : sex === "F" ? "MOTHER" : sex === "M" ? "FATHER" : null);
  const parentAs = (role: "MOTHER" | "FATHER") => parents.find((parent) => roleOf(parent.sex) === role)?.uin ?? null;

  await inTransaction(pools.nprNid, async (client) => {
    await client.query("SELECT 1 FROM persons WHERE uin = $1 FOR UPDATE", [childUin]);
    await client.query(
      `UPDATE person_relationships
          SET end_date = $3, end_reason = 'ADOPTION', ended_by_ref = $4, updated_at = NOW()
        WHERE relationship_type = 'PARENT_OF' AND related_uin = $1 AND end_date IS NULL
          AND person_uin <> ALL($2::text[])`,
      [childUin, parentUins, decreeDate, ref],
    );
    const staying = await client.query<{ person_uin: string }>(
      `SELECT person_uin FROM person_relationships
        WHERE relationship_type = 'PARENT_OF' AND related_uin = $1 AND end_date IS NULL
          AND evidence = 'CIVIL_REGISTRY' AND source_ref IS DISTINCT FROM $2`,
      [childUin, ref],
    );
    for (const parent of parents) {
      if (staying.rows.some((row) => row.person_uin === parent.uin)) continue;
      await writeRelationship(
        client,
        {
          type: "PARENT_OF",
          personUin: parent.uin,
          relatedUin: childUin,
          parentRole: roleOf(parent.sex),
          basis: parent.adopting ? "ADOPTION" : "BIRTH",
          startDate: parent.adopting ? decreeDate : null,
        },
        sourceOf(adoption),
      );
    }
    await client.query(
      `UPDATE persons
          SET full_name = $2, first_name = $3, middle_name = $4, surname = $5, name_registered = TRUE,
              mother_uin = $6, father_uin = $7, citizenship = COALESCE(citizenship, $8), updated_at = NOW()
        WHERE uin = $1`,
      [
        childUin,
        fullNameOf(name),
        name.firstName,
        name.middleName,
        name.surname,
        parentAs("MOTHER"),
        parentAs("FATHER"),
        adoption.citizenship,
      ],
    );
    await recordEvent(client, "ADOPTION", childUin, decreeDate, adoption);
  });
  await audit("ADOPTION_REGISTERED", `${ref}:${childUin}`);
}

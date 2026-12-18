import type { PoolClient } from "pg";
import type { AgencyPools } from "../agencyPools.js";
import { inTransaction } from "../transaction.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError } from "./agencyCommon.js";

// Legal relationships between people, kept in the NPR (docs/agency-databases.md). They are
// recorded when an officer approves the birth, permit or status that shows them.

/** Weakest first. A stronger record of the same relationship replaces a weaker one. */
const EVIDENCE = ["DECLARED", "CERTIFICATE", "CIVIL_REGISTRY"] as const;
export type Evidence = (typeof EVIDENCE)[number];

/** Where a relationship comes from. */
export interface RelationshipSource {
  evidence: Evidence;
  agency: "CIVIL_REGISTRY" | "IMMIGRATION" | "ISLANDER_STATUS";
  /** The agency's own number for what was approved. */
  ref: string;
  certificateNo?: string | null;
  officerId: string;
}

interface Relationship {
  type: "PARENT_OF" | "SPOUSE_OF";
  personUin: string;
  relatedUin: string;
  parentRole?: "MOTHER" | "FATHER" | null;
  basis?: "BIRTH" | "ADOPTION" | "MARRIAGE" | null;
  startDate?: string | null;
}

/**
 * Writes the relationship inside the caller's transaction on the NPR. Safe to repeat: a
 * record that is no stronger than the one held changes nothing.
 */
export async function writeRelationship(
  client: PoolClient,
  rel: Relationship,
  source: RelationshipSource,
): Promise<void> {
  if (rel.personUin === rel.relatedUin) {
    throw new AgencyError(409, `${rel.personUin} cannot be recorded as their own relative`);
  }
  // What the Civil Registry ended is not brought back by an old application, such as a
  // permit renewal that still names the former spouse or the birth parent.
  const ended = await client.query(
    `SELECT 1 FROM person_relationships
      WHERE relationship_type = $1 AND end_date IS NOT NULL
        AND person_uin IN ($2, $3) AND related_uin IN ($2, $3)
        AND (source_ref = $4
             OR ($5 <> 'CIVIL_REGISTRY' AND end_reason = 'ADOPTION')
             OR ($5 = 'DECLARED' AND end_reason = 'DIVORCE'))
      LIMIT 1`,
    [rel.type, rel.personUin, rel.relatedUin, source.ref, source.evidence],
  );
  if (ended.rows.length > 0) return;
  await client.query(
    `INSERT INTO person_relationships AS held (
       relationship_type, person_uin, related_uin, parent_role, basis, evidence, start_date,
       source_agency, source_ref, certificate_no, approved_by
     ) VALUES (
       $1,
       CASE WHEN $1 = 'SPOUSE_OF' THEN LEAST($2::text, $3::text) ELSE $2 END,
       CASE WHEN $1 = 'SPOUSE_OF' THEN GREATEST($2::text, $3::text) ELSE $3 END,
       $4,$5,$6,$7,$8,$9,$10,$11
     )
     ON CONFLICT (person_uin, related_uin, relationship_type) WHERE end_date IS NULL DO UPDATE SET
       parent_role = COALESCE(EXCLUDED.parent_role, held.parent_role),
       basis = COALESCE(EXCLUDED.basis, held.basis),
       start_date = COALESCE(EXCLUDED.start_date, held.start_date),
       evidence = EXCLUDED.evidence, source_agency = EXCLUDED.source_agency,
       source_ref = EXCLUDED.source_ref, certificate_no = EXCLUDED.certificate_no,
       approved_by = EXCLUDED.approved_by, updated_at = NOW()
     WHERE array_position($12::text[], EXCLUDED.evidence) > array_position($12::text[], held.evidence)
        -- A retried approval may carry a new certificate number.
        OR (EXCLUDED.evidence = held.evidence AND EXCLUDED.source_ref = held.source_ref)`,
    [
      rel.type,
      rel.personUin,
      rel.relatedUin,
      rel.parentRole ?? null,
      rel.basis ?? null,
      source.evidence,
      rel.startDate ?? null,
      source.agency,
      source.ref,
      source.certificateNo ?? null,
      source.officerId,
      EVIDENCE,
    ],
  );
  // The duplicate check compares the parents held on the person.
  if (rel.parentRole) {
    const column = rel.parentRole === "MOTHER" ? "mother_uin" : "father_uin";
    await client.query(
      `UPDATE persons SET ${column} = $2, updated_at = NOW() WHERE uin = $1 AND ${column} IS NULL`,
      [rel.relatedUin, rel.personUin],
    );
  }
}

async function recordRelationship(pools: AgencyPools, rel: Relationship, source: RelationshipSource): Promise<void> {
  await inTransaction(pools.nprNid, (client) => writeRelationship(client, rel, source));
  await appendAuditLog({
    sourceSystem: source.agency,
    targetSystem: "NPR",
    action: "RELATIONSHIP_RECORDED",
    requestId: `${source.ref}:${rel.type}:${rel.personUin}:${rel.relatedUin}`,
    uinOrRef: rel.relatedUin,
    outcome: "SUCCESS",
  });
}

/** Links a child to the parents named on a birth record or an application. */
export async function recordParents(
  pools: AgencyPools,
  child: { uin: string; dateOfBirth: string; motherUin: string | null; fatherUin: string | null },
  source: RelationshipSource,
): Promise<void> {
  for (const [parentRole, parentUin] of [["MOTHER", child.motherUin], ["FATHER", child.fatherUin]] as const) {
    if (!parentUin) continue;
    await recordRelationship(
      pools,
      {
        type: "PARENT_OF",
        personUin: parentUin,
        relatedUin: child.uin,
        parentRole,
        basis: source.evidence === "CIVIL_REGISTRY" ? "BIRTH" : null,
        startDate: child.dateOfBirth,
      },
      source,
    );
  }
}

/** Links an endorsee to the work permit holder who sponsors them. */
export async function recordSponsorFamily(
  pools: AgencyPools,
  endorsee: { uin: string; dateOfBirth: string; sponsorUin: string; relationship: "SPOUSE" | "CHILD" },
  source: RelationshipSource,
): Promise<void> {
  const { uin, sponsorUin } = endorsee;
  const people = await pools.nprNid.query<{ uin: string; sex: string | null; life_status: string }>(
    "SELECT uin, sex, life_status FROM persons WHERE uin = ANY($1)",
    [[uin, sponsorUin]],
  );
  if (endorsee.relationship === "SPOUSE") {
    // A death has already ended the marriage, so it must not be recorded as a current one.
    if (people.rows.some((person) => person.life_status === "DECEASED")) return;
    await recordRelationship(
      pools,
      { type: "SPOUSE_OF", personUin: sponsorUin, relatedUin: uin, basis: "MARRIAGE" },
      source,
    );
    return;
  }
  const sex = people.rows.find((person) => person.uin === sponsorUin)?.sex;
  await recordRelationship(
    pools,
    {
      type: "PARENT_OF",
      personUin: sponsorUin,
      relatedUin: uin,
      parentRole: sex === "F" ? "MOTHER" : sex === "M" ? "FATHER" : null,
      startDate: endorsee.dateOfBirth,
    },
    source,
  );
}

/** A death ends the person's marriage and widows the spouse. Parents stay parents. Safe to repeat. */
export async function endMarriageAtDeath(pools: AgencyPools, uin: string, dateOfDeath: string): Promise<void> {
  await inTransaction(pools.nprNid, async (client) => {
    const ended = await client.query<{ spouse: string }>(
      `UPDATE person_relationships
          SET end_date = $2, end_reason = 'DEATH_OF_SPOUSE', updated_at = NOW()
        WHERE relationship_type = 'SPOUSE_OF' AND end_date IS NULL AND $1 IN (person_uin, related_uin)
    RETURNING CASE WHEN person_uin = $1 THEN related_uin ELSE person_uin END AS spouse`,
      [uin, dateOfDeath],
    );
    await setUnmarried(client, ended.rows.map((row) => row.spouse), "WIDOWED");
  });
}

/** Leaves alone anyone who still has a current spouse, or has died. */
export async function setUnmarried(
  client: PoolClient,
  uins: string[],
  maritalStatus: "DIVORCED" | "WIDOWED",
): Promise<void> {
  await client.query(
    `UPDATE persons p SET marital_status = $2, updated_at = NOW()
      WHERE uin = ANY($1) AND life_status <> 'DECEASED'
        AND NOT EXISTS (SELECT 1 FROM person_relationships
                         WHERE relationship_type = 'SPOUSE_OF' AND end_date IS NULL
                           AND p.uin IN (person_uin, related_uin))`,
    [uins, maritalStatus],
  );
}

interface RelativeRow {
  relationship_type: "PARENT_OF" | "SPOUSE_OF" | "GUARDIAN_OF";
  subject_is_person: boolean;
  uin: string;
  full_name: string;
  sex: string | null;
  parent_role: string | null;
  evidence: Evidence;
  start_date: string | null;
  end_date: string | null;
  end_reason: string | null;
  source_agency: string;
  source_ref: string | null;
  certificate_no: string | null;
  needs_review: boolean;
}

/** What the relative is to the person looked up. */
function relationOf(row: RelativeRow): string {
  const bySex = (female: string, male: string, unknown: string) =>
    row.sex === "F" ? female : row.sex === "M" ? male : unknown;
  switch (row.relationship_type) {
    case "SPOUSE_OF":
      return bySex("WIFE", "HUSBAND", "SPOUSE");
    case "GUARDIAN_OF":
      return row.subject_is_person ? "WARD" : "GUARDIAN";
    case "PARENT_OF":
      return row.subject_is_person
        ? bySex("DAUGHTER", "SON", "CHILD")
        : (row.parent_role ?? bySex("MOTHER", "FATHER", "PARENT"));
  }
}

/**
 * A person's family, past and present. needsReview marks a relationship that another one
 * at least as well evidenced contradicts: a second mother, father or current spouse.
 * Parents an adoption has replaced are left out: only the Adoption Register shows them.
 */
export async function readRelationships(pools: AgencyPools, uin: string) {
  const person = (
    await pools.nprNid.query<{ full_name: string }>("SELECT full_name FROM persons WHERE uin = $1", [uin])
  ).rows[0];
  if (!person) throw new AgencyError(404, `${uin}: Not in the population registry`);

  const res = await pools.nprNid.query<RelativeRow>(
    `SELECT r.relationship_type, r.person_uin = $1 AS subject_is_person,
            p.uin, p.full_name, p.sex, r.parent_role, r.evidence, r.start_date, r.end_date, r.end_reason,
            r.source_agency, r.source_ref, r.certificate_no,
            r.end_date IS NULL AND EXISTS (
              SELECT 1 FROM person_relationships rival
               WHERE rival.id <> r.id AND rival.end_date IS NULL
                 AND rival.relationship_type = r.relationship_type
                 AND array_position($2::text[], rival.evidence) >= array_position($2::text[], r.evidence)
                 AND CASE r.relationship_type
                       WHEN 'PARENT_OF' THEN rival.related_uin = r.related_uin AND rival.parent_role = r.parent_role
                       WHEN 'SPOUSE_OF' THEN r.person_uin IN (rival.person_uin, rival.related_uin)
                                          OR r.related_uin IN (rival.person_uin, rival.related_uin)
                       ELSE FALSE
                     END
            ) AS needs_review
       FROM person_relationships r
       JOIN persons p ON p.uin = CASE WHEN r.person_uin = $1 THEN r.related_uin ELSE r.person_uin END
      WHERE $1 IN (r.person_uin, r.related_uin) AND r.end_reason IS DISTINCT FROM 'ADOPTION'
      ORDER BY (r.end_date IS NOT NULL), r.relationship_type DESC, subject_is_person, r.start_date, r.id`,
    [uin, EVIDENCE],
  );
  return {
    uin,
    fullName: person.full_name,
    relationships: res.rows.map((row) => ({
      relation: relationOf(row),
      uin: row.uin,
      fullName: row.full_name,
      evidence: row.evidence,
      needsReview: row.needs_review,
      startDate: row.start_date,
      endDate: row.end_date,
      endReason: row.end_reason,
      sourceAgency: row.source_agency,
      sourceRef: row.source_ref,
      certificateNo: row.certificate_no,
    })),
  };
}

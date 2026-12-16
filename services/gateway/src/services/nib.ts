import type { AgencyPools } from "../agencyPools.js";
import { inTransaction } from "../transaction.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError, required } from "./agencyCommon.js";
import { verifyCard } from "./nid.js";
import { ineligibility, readNprPersons } from "./nprPerson.js";
import { todayInTci } from "./uinAllocator.js";

interface MemberRow {
  member_no: string;
  uin: string;
  full_name: string;
  date_of_birth: string;
  sex: string | null;
  citizenship: string | null;
  address: string | null;
  residency_basis: string;
  status: "ACTIVE" | "INACTIVE";
  inactive_reason: string | null;
}

const audit = (targetSystem: "NID" | "NPR", action: string, requestId: string, uin: string) =>
  appendAuditLog({ sourceSystem: "NIB", targetSystem, action, requestId, uinOrRef: uin, outcome: "SUCCESS" });

/**
 * Registers a member: verifies their card with the NID, then takes their details from
 * the NPR. Open to every Islander and permit holder, children and family included.
 */
export async function registerMember(
  pools: AgencyPools,
  input: { nidCardNo: string; dateOfBirth: string; officerId: string },
) {
  const officerId = required(input.officerId, "officerId");
  const nidCardNo = required(input.nidCardNo, "nidCardNo");
  const person = await verifyCard(pools, nidCardNo);
  if (person.date_of_birth !== input.dateOfBirth) {
    throw new AgencyError(409, `The date of birth does not match NID card ${nidCardNo}`);
  }

  return inTransaction(pools.nib, async (client) => {
    const seq = await client.query<{ id: string }>("SELECT nextval(pg_get_serial_sequence('nib_members', 'id')) AS id");
    const id = seq.rows[0]!.id;
    const memberNo = `NIB-${todayInTci().slice(0, 4)}-${id.padStart(5, "0")}`;
    const inserted = await client.query(
      `INSERT INTO nib_members (
         id, member_no, uin, nid_card_no, full_name, date_of_birth, sex, citizenship, address,
         residency_basis, registered_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (uin) DO NOTHING`,
      [
        id,
        memberNo,
        person.uin,
        nidCardNo,
        person.full_name,
        person.date_of_birth,
        person.sex,
        person.citizenship,
        person.address,
        person.residency_basis,
        officerId,
      ],
    );
    if (inserted.rowCount === 0) {
      const member = await client.query<MemberRow>("SELECT * FROM nib_members WHERE uin = $1", [person.uin]);
      throw new AgencyError(409, `${person.uin} is already member ${member.rows[0]?.member_no}`);
    }
    await audit("NID", "NIB_ID_VERIFIED", memberNo, person.uin);
    await audit("NPR", "NIB_MEMBER_REGISTERED", memberNo, person.uin);
    return { memberNo, uin: person.uin };
  });
}

/** Registers a newly named child, or returns the membership they already have. */
export async function registerNamedChild(
  pools: AgencyPools,
  child: { uin: string; nidCardNo: string; dateOfBirth: string; officerId: string },
): Promise<string> {
  const existing = await pools.nib.query<MemberRow>("SELECT * FROM nib_members WHERE uin = $1", [child.uin]);
  return existing.rows[0]?.member_no ?? (await registerMember(pools, child)).memberNo;
}

/**
 * Brings members up to date with the NPR. Someone who died or lost the right to stay
 * becomes inactive, and active again if they regain it. Meant to run daily.
 */
export async function refreshMembers(pools: AgencyPools): Promise<{ updated: string[] }> {
  const members = (await pools.nib.query<MemberRow>("SELECT * FROM nib_members ORDER BY id")).rows;
  const persons = await readNprPersons(pools, members.map((member) => member.uin));

  const updated: string[] = [];
  for (const member of members) {
    const person = persons.get(member.uin);
    const problem = ineligibility(person);
    const details = person ?? member;
    const res = await pools.nib.query(
      `UPDATE nib_members
          SET full_name = $2, date_of_birth = $3, sex = $4, citizenship = $5, address = $6,
              residency_basis = $7, status = $8, inactive_reason = $9, updated_at = NOW()
        WHERE member_no = $1
          AND (full_name, date_of_birth, sex, citizenship, address, residency_basis, status, inactive_reason)
              IS DISTINCT FROM ($2, $3::date, $4, $5, $6, $7, $8, $9)`,
      [
        member.member_no,
        details.full_name,
        details.date_of_birth,
        details.sex,
        details.citizenship,
        details.address,
        details.residency_basis ?? member.residency_basis,
        problem ? "INACTIVE" : "ACTIVE",
        problem,
      ],
    );
    if (res.rowCount === 0) continue;
    updated.push(member.member_no);
    await audit("NPR", "NIB_MEMBER_REFRESHED", `${member.member_no}:${new Date().toISOString()}`, member.uin);
  }
  return { updated };
}

export async function nibState(pools: AgencyPools) {
  const members = await pools.nib.query("SELECT * FROM nib_members ORDER BY id DESC LIMIT 100");
  return { members: members.rows };
}

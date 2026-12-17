import type { AgencyPools } from "../agencyPools.js";
import { inTransaction } from "../transaction.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError, required } from "./agencyCommon.js";
import { findPersonToJoin, requireIdentified } from "./memberIdentity.js";
import { ineligibility, readNprPersons } from "./nprPerson.js";
import { changesBetween, receivedUpdates, recordReceived, type NprUpdate } from "./nprUpdates.js";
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

const memberNoOf = async (pools: AgencyPools, uin: string): Promise<string | null> =>
  (await pools.nib.query<MemberRow>("SELECT * FROM nib_members WHERE uin = $1", [uin])).rows[0]?.member_no ?? null;

/** What the officer sees before registering someone, and their membership if they have one. */
export async function findPerson(pools: AgencyPools, uin: string) {
  const person = await findPersonToJoin(pools, "NIB", uin);
  return { ...person, memberNo: await memberNoOf(pools, person.uin) };
}

/**
 * Registers a member: checks that they hold a valid NID card, and takes their details from
 * the NPR. Open to every Islander and permit holder, children and family included.
 */
export async function registerMember(pools: AgencyPools, input: { uin: string; officerId: string }) {
  const officerId = required(input.officerId, "officerId");
  const { person, cardNo } = await requireIdentified(pools, input.uin);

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
        cardNo,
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
      throw new AgencyError(409, `${person.uin} is already member ${await memberNoOf(pools, person.uin)}`);
    }
    await audit("NID", "NIB_ID_VERIFIED", memberNo, person.uin);
    await audit("NPR", "NIB_MEMBER_REGISTERED", memberNo, person.uin);
    return { memberNo, uin: person.uin };
  });
}

/** Registers a newly named child, or returns the membership they already have. */
export async function registerNamedChild(
  pools: AgencyPools,
  child: { uin: string; officerId: string },
): Promise<string> {
  return (await memberNoOf(pools, child.uin)) ?? (await registerMember(pools, child)).memberNo;
}

/** Members whose details or right to stay have changed in the NPR since the NIB last heard. */
async function membersToUpdate(pools: AgencyPools) {
  const members = (await pools.nib.query<MemberRow>("SELECT * FROM nib_members ORDER BY id")).rows;
  const persons = await readNprPersons(pools, members.map((member) => member.uin));
  return members
    .map((member) => {
      const person = persons.get(member.uin);
      const problem = ineligibility(person);
      const details = person ?? member;
      const next = {
        full_name: details.full_name,
        date_of_birth: details.date_of_birth,
        sex: details.sex,
        citizenship: details.citizenship,
        address: details.address,
        residency_basis: details.residency_basis ?? member.residency_basis,
        status: problem ? "INACTIVE" : "ACTIVE",
        inactive_reason: problem,
      };
      return { memberNo: member.member_no, uin: member.uin, next, changes: changesBetween(member, next) };
    })
    .filter(({ changes }) => changes.length > 0);
}

/**
 * Receives what has changed in the NPR. Someone who died or lost the right to stay
 * becomes inactive, and active again if they regain it. Also runs daily.
 */
export async function refreshMembers(pools: AgencyPools): Promise<{ updated: string[] }> {
  const updated: string[] = [];
  for (const { memberNo, uin, next, changes } of await membersToUpdate(pools)) {
    const applied = await inTransaction(pools.nib, async (client) => {
      const res = await client.query(
        `UPDATE nib_members
            SET full_name = $2, date_of_birth = $3, sex = $4, citizenship = $5, address = $6,
                residency_basis = $7, status = $8, inactive_reason = $9, updated_at = NOW()
          WHERE member_no = $1
            AND (full_name, date_of_birth, sex, citizenship, address, residency_basis, status, inactive_reason)
                IS DISTINCT FROM ($2, $3::date, $4, $5, $6, $7, $8, $9)`,
        [
          memberNo,
          next.full_name,
          next.date_of_birth,
          next.sex,
          next.citizenship,
          next.address,
          next.residency_basis,
          next.status,
          next.inactive_reason,
        ],
      );
      if (res.rowCount === 0) return false;
      await recordReceived(client, { memberNo, uin, fullName: next.full_name, changes });
      return true;
    });
    if (!applied) continue;
    updated.push(memberNo);
    await audit("NPR", "NIB_MEMBER_REFRESHED", `${memberNo}:${new Date().toISOString()}`, uin);
  }
  return { updated };
}

export async function nibState(pools: AgencyPools) {
  const members = await pools.nib.query("SELECT * FROM nib_members ORDER BY id DESC LIMIT 100");
  const waiting: NprUpdate[] = (await membersToUpdate(pools)).map(({ memberNo, uin, next, changes }) => ({
    memberNo,
    uin,
    fullName: next.full_name,
    changes,
  }));
  return { members: members.rows, waiting, received: await receivedUpdates(pools.nib) };
}

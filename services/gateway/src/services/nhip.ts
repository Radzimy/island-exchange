import type { PoolClient } from "pg";
import type { AgencyPools } from "../agencyPools.js";
import { inTransaction } from "../transaction.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError, required } from "./agencyCommon.js";
import { findPersonToJoin, requireIdentified } from "./memberIdentity.js";
import { readNprPersons, type NprPerson } from "./nprPerson.js";
import { changesBetween, receivedUpdates, recordReceived, type NprUpdate } from "./nprUpdates.js";
import { todayInTci } from "./uinAllocator.js";

/** Why coverage is on hold when a permit or Islander Status has ended. */
const NO_RIGHT_TO_STAY = "NO_RIGHT_TO_STAY";

interface MemberRow {
  member_no: string;
  uin: string;
  full_name: string;
  date_of_birth: string;
  sex: string | null;
  citizenship: string | null;
  address: string | null;
  residency_basis: string | null;
  coverage_status: string;
  hold_reason: string | null;
}

/** A birth or death the NPR has not sent to NHIP yet. */
interface VitalEvent {
  event_id: string;
  event_type: "BIRTH_REGISTERED" | "DEATH_REGISTERED";
  uin: string;
  event_date: string;
  certificate_no: string;
  full_name: string | null;
  date_of_birth: string | null;
}

const audit = (targetSystem: "NID" | "NPR" | "NHIP", action: string, requestId: string, uin: string | null) =>
  appendAuditLog({ sourceSystem: "NHIP", targetSystem, action, requestId, uinOrRef: uin, outcome: "SUCCESS" });

const memberNoOf = async (pools: AgencyPools, uin: string): Promise<string | null> =>
  (await pools.nhip.query<MemberRow>("SELECT * FROM members WHERE uin = $1", [uin])).rows[0]?.member_no ?? null;

/** Adds a member, unless the person already is one. */
async function insertMember(
  client: PoolClient,
  person: Pick<NprPerson, "uin" | "full_name" | "date_of_birth"> & Partial<NprPerson>,
  enrolment: { nidCardNo: string; officerId: string } | null,
): Promise<string | null> {
  const seq = await client.query<{ n: string }>("SELECT nextval('nhip_member_seq') AS n");
  const memberNo = `NHIP-${todayInTci().slice(0, 4)}-${seq.rows[0]!.n.padStart(5, "0")}`;
  const res = await client.query(
    `INSERT INTO members (
       member_no, uin, full_name, date_of_birth, sex, citizenship, address, residency_basis,
       nid_card_no, enrolled_by, last_npr_sync_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
     ON CONFLICT (uin) DO NOTHING`,
    [
      memberNo,
      person.uin,
      person.full_name,
      person.date_of_birth,
      person.sex ?? null,
      person.citizenship ?? null,
      person.address ?? null,
      person.residency_basis ?? null,
      enrolment?.nidCardNo ?? null,
      enrolment?.officerId ?? null,
    ],
  );
  return res.rowCount === 1 ? memberNo : null;
}

/** What the officer sees before enrolling someone, and their membership if they have one. */
export async function findPerson(pools: AgencyPools, uin: string) {
  const person = await findPersonToJoin(pools, "NHIP", uin);
  return { ...person, memberNo: await memberNoOf(pools, person.uin) };
}

/** Enrols a member, with the same checks as the NIB: a valid NID card and the NPR's details. */
export async function enrolMember(pools: AgencyPools, input: { uin: string; officerId: string }) {
  const officerId = required(input.officerId, "officerId");
  const { person, cardNo } = await requireIdentified(pools, input.uin);
  const memberNo = await inTransaction(pools.nhip, (client) =>
    insertMember(client, person, { nidCardNo: cardNo, officerId }),
  );
  if (!memberNo) {
    throw new AgencyError(409, `${person.uin} is already member ${await memberNoOf(pools, person.uin)}`);
  }
  await audit("NID", "NHIP_ID_VERIFIED", memberNo, person.uin);
  await audit("NPR", "NHIP_MEMBER_ENROLLED", memberNo, person.uin);
  return { memberNo, uin: person.uin };
}

async function eventsToSend(pools: AgencyPools): Promise<VitalEvent[]> {
  const res = await pools.nprNid.query<VitalEvent>(
    `SELECT ve.event_id, ve.event_type, ve.uin, ve.event_date, ve.certificate_no, p.full_name, p.date_of_birth
       FROM vital_events ve
       LEFT JOIN persons p ON p.uin = ve.uin
      WHERE NOT ve.nhip_synced AND ve.event_type IN ('BIRTH_REGISTERED', 'DEATH_REGISTERED')
      ORDER BY ve.id`,
  );
  return res.rows;
}

/**
 * Members whose details or right to stay have changed in the NPR since NHIP last heard.
 * Members from before NHIP kept a residency basis are not put on hold for having none.
 */
async function membersToUpdate(pools: AgencyPools) {
  const members = (
    await pools.nhip.query<MemberRow>("SELECT * FROM members WHERE coverage_status <> 'TERMINATED' ORDER BY member_no")
  ).rows;
  const persons = await readNprPersons(pools, members.map((member) => member.uin));
  return members.flatMap((member) => {
    const person = persons.get(member.uin);
    if (!person) return [];
    const lostRight = member.residency_basis !== null && person.residency_basis === null;
    let { coverage_status, hold_reason } = member;
    if (lostRight && coverage_status === "ACTIVE") {
      [coverage_status, hold_reason] = ["BILLING_HOLD", NO_RIGHT_TO_STAY];
    } else if (!lostRight && hold_reason === NO_RIGHT_TO_STAY) {
      [coverage_status, hold_reason] = ["ACTIVE", null];
    }
    const next = {
      full_name: person.full_name,
      date_of_birth: person.date_of_birth,
      sex: person.sex,
      citizenship: person.citizenship,
      address: person.address,
      residency_basis: person.residency_basis ?? member.residency_basis,
      coverage_status,
      hold_reason,
    };
    const changes = changesBetween(member, next);
    return changes.length > 0 ? [{ memberNo: member.member_no, uin: member.uin, next, changes }] : [];
  });
}

/** Puts coverage on hold until an officer has reviewed the death. Returns false if already done. */
async function holdForDeath(client: PoolClient, event: VitalEvent): Promise<boolean> {
  const queued = await client.query(
    `INSERT INTO event_review_queue (event_id, uin, event_type, payload)
     SELECT $1, $2, $3, $4 WHERE NOT EXISTS (SELECT 1 FROM event_review_queue WHERE event_id = $1)`,
    [event.event_id, event.uin, event.event_type, JSON.stringify(event)],
  );
  if (queued.rowCount === 0) return false;
  const held = await client.query<MemberRow>(
    `UPDATE members
        SET coverage_status = 'BILLING_HOLD', hold_reason = 'PENDING_DEATH_VERIFICATION', date_of_death = $1,
            last_npr_sync_at = NOW(), updated_at = NOW()
      WHERE uin = $2
      RETURNING *`,
    [event.event_date, event.uin],
  );
  const member = held.rows[0];
  if (member) {
    await recordReceived(client, {
      memberNo: member.member_no,
      uin: member.uin,
      fullName: member.full_name,
      changes: [{ field: "Death", from: null, to: `${event.event_date}, coverage on hold until reviewed` }],
    });
  }
  return true;
}

/**
 * Sends NHIP what has changed in the NPR: births (enrolled), deaths (held for review) and
 * members' details. Safe to repeat: an event is marked as sent only once NHIP has it.
 */
export async function pushToNhip(pools: AgencyPools) {
  const result = await inTransaction(pools.nhip, async (client) => {
    // One push at a time, so two can't both apply the same change.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('npr-push'))");
    const events = await eventsToSend(pools);
    const persons = await readNprPersons(pools, events.map((event) => event.uin));
    let queuedForReview = 0;
    let enrolledBirths = 0;
    const updated: string[] = [];

    for (const event of events) {
      if (event.event_type === "DEATH_REGISTERED") {
        if (await holdForDeath(client, event)) queuedForReview += 1;
        continue;
      }
      const child = persons.get(event.uin) ?? {
        uin: event.uin,
        full_name: `Member ${event.uin}`,
        date_of_birth: event.event_date,
      };
      const memberNo = await insertMember(client, child, null);
      if (!memberNo) continue;
      enrolledBirths += 1;
      await recordReceived(client, {
        memberNo,
        uin: child.uin,
        fullName: child.full_name,
        changes: [{ field: "Birth", from: null, to: `${child.date_of_birth}, enrolled` }],
      });
    }

    for (const { memberNo, uin, next, changes } of await membersToUpdate(pools)) {
      const res = await client.query(
        `UPDATE members
            SET full_name = $2, date_of_birth = $3, sex = $4, citizenship = $5, address = $6, residency_basis = $7,
                -- A death found in this same push has already decided the coverage.
                coverage_status = CASE WHEN hold_reason = 'PENDING_DEATH_VERIFICATION' THEN coverage_status ELSE $8 END,
                hold_reason = CASE WHEN hold_reason = 'PENDING_DEATH_VERIFICATION' THEN hold_reason ELSE $9 END,
                last_npr_sync_at = NOW(), updated_at = NOW()
          WHERE member_no = $1`,
        [
          memberNo,
          next.full_name,
          next.date_of_birth,
          next.sex,
          next.citizenship,
          next.address,
          next.residency_basis,
          next.coverage_status,
          next.hold_reason,
        ],
      );
      if (res.rowCount === 0) continue;
      await recordReceived(client, { memberNo, uin, fullName: next.full_name, changes });
      updated.push(memberNo);
    }
    return { eventIds: events.map((event) => event.event_id), queuedForReview, enrolledBirths, updated };
  });

  const { eventIds, ...counts } = result;
  await pools.nprNid.query("UPDATE vital_events SET nhip_synced = TRUE WHERE event_id = ANY($1)", [eventIds]);
  if (eventIds.length > 0 || counts.updated.length > 0) {
    await appendAuditLog({
      sourceSystem: "NPR",
      targetSystem: "NHIP",
      action: "SYNC_NPR_VITAL_EVENTS",
      requestId: `SYNC-STEP2-${Date.now()}`,
      outcome: "SUCCESS",
    });
  }
  return { syncedEvents: eventIds.length, ...counts };
}

/** An officer's decision on a death: approving it ends the coverage, rejecting it restores it. */
export async function reviewDeath(pools: AgencyPools, queueId: number, decision: "APPROVE" | "REJECT") {
  const approved = decision === "APPROVE";
  const item = await inTransaction(pools.nhip, async (client) => {
    const res = await client.query<{ event_id: string; uin: string }>(
      `UPDATE event_review_queue
          SET review_status = $2, reviewed_by = 'NHIP-ADJUDICATOR-01', reviewed_at = NOW()
        WHERE id = $1 AND review_status = 'PENDING_REVIEW'
        RETURNING event_id, uin`,
      [queueId, approved ? "APPROVED" : "REJECTED"],
    );
    const reviewed = res.rows[0];
    if (!reviewed) throw new AgencyError(409, `Death review ${queueId} is not waiting for a decision`);
    await client.query(
      "UPDATE members SET coverage_status = $2, hold_reason = $3, updated_at = NOW() WHERE uin = $1",
      [reviewed.uin, approved ? "TERMINATED" : "ACTIVE", approved ? "DECEASED_VERIFIED" : null],
    );
    return reviewed;
  });
  await audit("NHIP", approved ? "TERMINATE_COVERAGE_DEATH" : "RESTORE_COVERAGE_REJECT_DEATH", item.event_id, item.uin);
  return { queueId, uin: item.uin, decision };
}

export async function nhipState(pools: AgencyPools) {
  const [members, reviews, events, updates] = await Promise.all([
    pools.nhip.query("SELECT * FROM members ORDER BY updated_at DESC, member_no DESC LIMIT 100"),
    pools.nhip.query(
      `SELECT q.id, q.uin, m.member_no, m.full_name, m.date_of_death
         FROM event_review_queue q LEFT JOIN members m USING (uin)
        WHERE q.review_status = 'PENDING_REVIEW' ORDER BY q.id`,
    ),
    eventsToSend(pools),
    membersToUpdate(pools),
  ]);
  const waiting: NprUpdate[] = [
    ...events.map((event) => ({
      memberNo: null,
      uin: event.uin,
      fullName: event.full_name ?? event.uin,
      changes: [{ field: event.event_type === "BIRTH_REGISTERED" ? "Birth" : "Death", from: null, to: event.event_date }],
    })),
    ...updates.map(({ memberNo, uin, next, changes }) => ({ memberNo, uin, fullName: next.full_name, changes })),
  ];
  return { members: members.rows, reviews: reviews.rows, waiting, received: await receivedUpdates(pools.nhip) };
}

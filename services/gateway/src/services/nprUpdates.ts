import type { Pool, PoolClient } from "pg";

// What the NPR pushes to the agencies that keep a copy of its data (NIB and NHIP).

export interface Change {
  field: string;
  from: string | null;
  to: string | null;
}

/** One person's changes, waiting to be pushed or already received. */
export interface NprUpdate {
  /** null for someone the push will enrol. */
  memberNo: string | null;
  uin: string;
  fullName: string;
  changes: Change[];
}

const LABELS = {
  full_name: "Name",
  date_of_birth: "Date of birth",
  sex: "Sex",
  citizenship: "Citizenship",
  address: "Address",
  residency_basis: "Entitled by",
  status: "Status",
  inactive_reason: "Reason",
  coverage_status: "Coverage",
  hold_reason: "Hold",
};
type Field = keyof typeof LABELS;

/** Compares the agency's copy with what it should hold, for every field in `after`. */
export function changesBetween<F extends Field>(
  before: NoInfer<Record<F, string | null>>,
  after: Record<F, string | null>,
): Change[] {
  return (Object.keys(after) as F[])
    .filter((field) => before[field] !== after[field])
    .map((field) => ({ field: LABELS[field], from: before[field], to: after[field] }));
}

export async function recordReceived(client: PoolClient, update: NprUpdate & { memberNo: string }): Promise<void> {
  await client.query("INSERT INTO npr_updates (member_no, uin, full_name, changes) VALUES ($1,$2,$3,$4)", [
    update.memberNo,
    update.uin,
    update.fullName,
    JSON.stringify(update.changes),
  ]);
}

export async function receivedUpdates(pool: Pool): Promise<(NprUpdate & { receivedAt: Date })[]> {
  const res = await pool.query<NprUpdate & { receivedAt: Date }>(
    `SELECT member_no AS "memberNo", uin, full_name AS "fullName", changes, received_at AS "receivedAt"
       FROM npr_updates ORDER BY id DESC LIMIT 50`,
  );
  return res.rows;
}

/**
 * Tamper-detection test for the audit_logs hash chain.
 *
 * Never writes to audit_logs. Every tamper is applied to an in-memory copy of
 * the rows and checked with verifyAuditRows (the same logic verify:audit runs):
 *
 *   1. Synthetic chain - always runs, needs no database.
 *   2. Live chain      - runs when DATABASE_URL is set; reads audit_logs with a
 *                        SELECT and tampers a copy of a real row.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type AuditRow, GENESIS_HASH, LEGACY_AUDIT_ROWS, computeEntryHash, verifyAuditRows } from "../audit.js";

interface Tamper {
  name: string;
  /** Mutates the copy of rows[index] (and may touch neighbours). */
  apply: (rows: AuditRow[], index: number) => void;
  /** Index (relative to the tampered row) where verification must fail. */
  failsAt: (index: number) => number;
  reason: RegExp;
  /**
   * Detected only via the following row's prev_hash, so it cannot be caught on
   * the last row: a hash chain alone does not detect tail truncation/rewrite.
   */
  needsSuccessor?: boolean;
}

function rehash(row: AuditRow): void {
  row.entry_hash = computeEntryHash(row.prev_hash.trim(), {
    requestId: row.request_id,
    occurredAt: row.occurred_at,
    consumerId: row.consumer_agency_id,
    providerId: row.provider_agency_id,
    serviceId: row.service_id,
    purposeCode: row.purpose_code,
    httpStatus: row.http_status,
    latencyMs: row.latency_ms,
  });
}

const TAMPERS: Tamper[] = [
  {
    name: "http_status changed (e.g. 403 -> 200)",
    apply: (rows, i) => {
      rows[i]!.http_status = rows[i]!.http_status === 200 ? 403 : 200;
    },
    failsAt: (i) => i,
    reason: /entry_hash .* does not match recomputed/,
  },
  {
    name: "purpose_code changed",
    apply: (rows, i) => {
      rows[i]!.purpose_code = `${rows[i]!.purpose_code}_tampered`;
    },
    failsAt: (i) => i,
    reason: /entry_hash .* does not match recomputed/,
  },
  {
    name: "prev_hash changed",
    apply: (rows, i) => {
      rows[i]!.prev_hash = "0".repeat(64);
    },
    failsAt: (i) => i,
    reason: /prev_hash .* does not match previous entry_hash/,
  },
  {
    name: "occurred_at shifted by one second",
    apply: (rows, i) => {
      rows[i]!.occurred_at = new Date(rows[i]!.occurred_at.getTime() + 1000);
    },
    failsAt: (i) => i,
    reason: /entry_hash .* does not match recomputed/,
  },
  {
    name: "http_status changed AND entry_hash recomputed (forger re-hashes the row)",
    apply: (rows, i) => {
      rows[i]!.http_status = rows[i]!.http_status === 200 ? 403 : 200;
      rehash(rows[i]!);
    },
    // The forged row is self-consistent, but the next row no longer links to it.
    failsAt: (i) => i + 1,
    reason: /prev_hash .* does not match previous entry_hash/,
    needsSuccessor: true,
  },
  {
    name: "row deleted from the middle of the chain",
    apply: (rows, i) => {
      rows.splice(i, 1);
    },
    failsAt: (i) => i,
    reason: /prev_hash .* does not match previous entry_hash/,
    needsSuccessor: true,
  },
];

function buildSyntheticChain(length: number): AuditRow[] {
  const consumer = randomUUID();
  const provider = randomUUID();
  const service = randomUUID();
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  const rows: AuditRow[] = [];
  let prev = GENESIS_HASH;
  for (let i = 0; i < length; i++) {
    const row: AuditRow = {
      id: String(i + 1),
      request_id: randomUUID(),
      occurred_at: new Date(base + i * 1000),
      consumer_agency_id: consumer,
      provider_agency_id: provider,
      service_id: service,
      purpose_code: "citizenship_check",
      http_status: [200, 400, 403, 429][i % 4]!,
      latency_ms: 5,
      prev_hash: prev,
      entry_hash: "",
    };
    rehash(row);
    prev = row.entry_hash;
    rows.push(row);
  }
  return rows;
}

const clone = (rows: readonly AuditRow[]): AuditRow[] =>
  rows.map((r) => ({ ...r, occurred_at: new Date(r.occurred_at.getTime()) }));

let failures = 0;
let passed = 0;

function check(label: string, fn: () => void): void {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${label}`);
  } catch (err) {
    failures++;
    console.error(`  ✗ ${label}\n    ${err instanceof Error ? err.message : String(err)}`);
  }
}

function runTampers(label: string, rows: readonly AuditRow[], index: number): void {
  for (const t of TAMPERS) {
    if (t.needsSuccessor && index === rows.length - 1) continue;
    check(`${label}: ${t.name} is detected`, () => {
      const copy = clone(rows);
      t.apply(copy, index);
      const result = verifyAuditRows(copy);
      assert.equal(result.ok, false, "tampered chain verified as intact");
      if (result.ok) return;
      const expectedId = copy[t.failsAt(index)]!.id;
      assert.equal(result.failedId, expectedId, `expected failure at id=${expectedId}, got id=${result.failedId}`);
      assert.match(result.reason, t.reason);
    });
  }
}

// --- 1. Synthetic chain -----------------------------------------------------
console.log("Synthetic chain (in memory, no database)\n");
const synthetic = buildSyntheticChain(8);
check("untampered synthetic chain verifies", () => {
  assert.deepEqual(verifyAuditRows(synthetic), { ok: true, rowCount: synthetic.length, legacyRowCount: 0 });
});
for (const index of [0, 3, synthetic.length - 1]) runTampers(`row ${index + 1}`, synthetic, index);
check("known limit: deleting the last row is NOT detectable by the chain alone", () => {
  // Documents tail truncation; needs an external anchor (e.g. a published head hash) to catch.
  assert.equal(verifyAuditRows(clone(synthetic).slice(0, -1)).ok, true);
});
check("tampering a copy left the original chain intact", () => {
  assert.equal(verifyAuditRows(synthetic).ok, true);
});

// --- 2. Live chain (read-only) ----------------------------------------------
if (!process.env.DATABASE_URL) {
  console.log("\nLive chain: skipped (DATABASE_URL not set)");
} else {
  const { pool } = await import("../db.js");
  try {
    console.log("\nLive chain (SELECT only; tampering is applied to an in-memory copy)\n");
    const { rows } = await pool.query<AuditRow>(
      `SELECT id, request_id, occurred_at, consumer_agency_id, provider_agency_id, service_id,
              purpose_code, http_status, latency_ms, prev_hash, entry_hash
         FROM audit_logs
        ORDER BY id ASC`,
    );
    if (rows.length < 2) {
      console.log(`  - skipped: need at least 2 audit rows, found ${rows.length} (run test:e2e first)`);
    } else {
      const live = verifyAuditRows(rows);
      check(`live chain verifies before tampering (${rows.length} rows)`, () => {
        assert.ok(live.ok, live.ok ? "" : `chain already broken at id=${live.failedId}: ${live.reason}`);
      });
      if (live.ok) {
        runTampers(`live row ${Math.floor(rows.length / 2) + 1}`, rows, Math.floor(rows.length / 2));
        rows.forEach((row, index) => {
          if (LEGACY_AUDIT_ROWS.has(row.id)) runTampers(`legacy row id=${row.id}`, rows, index);
        });
        const after = await pool.query<AuditRow>(
          `SELECT id, request_id, occurred_at, consumer_agency_id, provider_agency_id, service_id,
                  purpose_code, http_status, latency_ms, prev_hash, entry_hash
             FROM audit_logs
            ORDER BY id ASC`,
        );
        const recheck = verifyAuditRows(after.rows);
        check("live audit_logs still verifies after the tamper run", () => {
          assert.ok(recheck.ok, recheck.ok ? "" : `chain broken at id=${recheck.failedId}: ${recheck.reason}`);
        });
      }
    }
  } catch (err) {
    failures++;
    console.error("  ✗ live chain check failed to run:", err);
  } finally {
    await pool.end();
  }
}

console.log(`\n${passed}/${passed + failures} passed`);
process.exitCode = failures === 0 ? 0 : 1;

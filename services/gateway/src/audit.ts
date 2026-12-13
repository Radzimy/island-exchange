import { createHash } from "node:crypto";
import type { Pool } from "pg";

export const GENESIS_HASH = "GENESIS";

// Arbitrary constant key used to serialise hash-chain appends across connections.
const AUDIT_CHAIN_LOCK_KEY = 0x1a5e_a0d1;

export interface AuditEntry {
  requestId: string;
  occurredAt: Date;
  consumerId: string;
  providerId: string;
  serviceId: string;
  purposeCode: string;
  httpStatus: number;
  latencyMs: number;
}

export function computeEntryHash(prevHash: string, e: AuditEntry): string {
  const material = [
    prevHash,
    e.requestId,
    e.occurredAt.toISOString(),
    e.consumerId,
    e.providerId,
    e.serviceId,
    e.purposeCode,
    e.httpStatus,
  ].join("|");
  return createHash("sha256").update(material).digest("hex");
}

/**
 * Appends one row to the audit_logs hash chain. The advisory lock makes the
 * "read latest hash, insert next" sequence atomic across concurrent requests,
 * so two entries can never chain off the same prev_hash.
 */
export async function appendAuditLog(pool: Pool, entry: AuditEntry): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [AUDIT_CHAIN_LOCK_KEY]);

    const latest = await client.query<{ entry_hash: string }>(
      "SELECT entry_hash FROM audit_logs ORDER BY id DESC LIMIT 1",
    );
    const prevHash = latest.rows[0]?.entry_hash.trim() ?? GENESIS_HASH;
    const entryHash = computeEntryHash(prevHash, entry);

    await client.query(
      `INSERT INTO audit_logs
         (request_id, occurred_at, consumer_agency_id, provider_agency_id, service_id,
          purpose_code, http_status, latency_ms, prev_hash, entry_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        entry.requestId,
        entry.occurredAt,
        entry.consumerId,
        entry.providerId,
        entry.serviceId,
        entry.purposeCode,
        entry.httpStatus,
        entry.latencyMs,
        prevHash,
        entryHash,
      ],
    );

    await client.query("COMMIT");
    return entryHash;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export type AuditChainResult =
  | { ok: true; rowCount: number }
  | { ok: false; rowCount: number; failedId: string; reason: string };

export interface AuditRow {
  id: string;
  request_id: string;
  occurred_at: Date;
  consumer_agency_id: string;
  provider_agency_id: string;
  service_id: string;
  purpose_code: string;
  http_status: number;
  latency_ms: number;
  prev_hash: string;
  entry_hash: string;
}

/**
 * Walks audit_logs in id order, checking that every prev_hash links to the
 * previous row's entry_hash (starting at GENESIS) and that every entry_hash
 * matches a fresh recomputation. Stops at the first broken row.
 */
export async function verifyAuditChain(pool: Pool): Promise<AuditChainResult> {
  const { rows } = await pool.query<AuditRow>(
    `SELECT id, request_id, occurred_at, consumer_agency_id, provider_agency_id, service_id,
            purpose_code, http_status, latency_ms, prev_hash, entry_hash
       FROM audit_logs
      ORDER BY id ASC`,
  );
  return verifyAuditRows(rows);
}

/**
 * Pure chain check over rows already in id order (no database access), so the
 * verification logic can be exercised against tampered copies of the chain.
 */
export function verifyAuditRows(rows: readonly AuditRow[]): AuditChainResult {
  let expectedPrev = GENESIS_HASH;
  for (const row of rows) {
    const prevHash = row.prev_hash.trim();
    const entryHash = row.entry_hash.trim();

    if (prevHash !== expectedPrev) {
      return {
        ok: false,
        rowCount: rows.length,
        failedId: row.id,
        reason: `prev_hash ${prevHash} does not match previous entry_hash ${expectedPrev}`,
      };
    }

    const recomputed = computeEntryHash(prevHash, {
      requestId: row.request_id,
      occurredAt: row.occurred_at,
      consumerId: row.consumer_agency_id,
      providerId: row.provider_agency_id,
      serviceId: row.service_id,
      purposeCode: row.purpose_code,
      httpStatus: row.http_status,
      latencyMs: row.latency_ms,
    });
    if (recomputed !== entryHash) {
      return {
        ok: false,
        rowCount: rows.length,
        failedId: row.id,
        reason: `entry_hash ${entryHash} does not match recomputed ${recomputed}`,
      };
    }

    expectedPrev = entryHash;
  }

  return { ok: true, rowCount: rows.length };
}

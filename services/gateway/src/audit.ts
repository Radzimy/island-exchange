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

/**
 * Rows written on 2026-12-15 by an early step2 prototype that hashed a different
 * payload, so their entry_hash can never be recomputed, and audit_logs is
 * append-only, so they cannot be rewritten. Each is accepted only if its
 * entry_hash is the original one and its contents still produce the pinned
 * contentHash (computeEntryHash over the stored columns), so editing one of
 * these rows still breaks verification. Do not add rows to hide a new failure.
 */
export const LEGACY_AUDIT_ROWS: ReadonlyMap<string, { entryHash: string; contentHash: string }> = new Map([
  ["52", {
    entryHash: "c7f13df10a9ca46aa210e21a4d20fc8006afc4c179da13f6f91b6c9c10bea9c4",
    contentHash: "a19456771916606953ce375403d03c7267510493d04a8fc07d59fa9488de6623",
  }],
  ["53", {
    entryHash: "e18fd8167f3b8ad0a34b88975d3c04110cb8265507ed0dddfedff3a9578614fc",
    contentHash: "21c0c1d835576a21a66922fc6d52589e6a08e0bb9ecc0a186d236230adee8218",
  }],
  ["54", {
    entryHash: "74ad47f039da456ea77267cd4e4c9f62e6e443cbdf30e8848696e0104152ea16",
    contentHash: "96c9a19256678e22c83bf13187918730b47de654a3f0071455106a386e62509c",
  }],
  ["55", {
    entryHash: "3f9ba93f8c201edb3b273063f4f739910524ffb90bae010cee07d2951cd542d8",
    contentHash: "6c2054ffe3d52ff8bc26367fd6429f5c98b08c595c48d750aef0c4fcb656a946",
  }],
  ["56", {
    entryHash: "3afd7fb5eab590ff10099ce2a82bff937a08b438260768de92b7ea672f6e5923",
    contentHash: "593fa20b16dce9cfe6438009c574c13dd2faf7b0e1655c2bfd63a56cc858307d",
  }],
  ["57", {
    entryHash: "eee40ae83e645c3ea81f386bac46796123cfb006e0e3561dc80221808132dbbd",
    contentHash: "1b171e820b6c52290ff741069af3aed30a34750202a79b189f7885f3dacc3388",
  }],
  ["58", {
    entryHash: "61abc91a3062e016ed77f8e462ece5a6aaef3d4756be9df9211ab480f0128c56",
    contentHash: "d8fda16379256c0d5c119aab894a1d12f2d455d2c2b02ee26ecbee3bc92b40d9",
  }],
]);

export type AuditChainResult =
  | { ok: true; rowCount: number; legacyRowCount: number }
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
 * matches a fresh recomputation (or is a pinned LEGACY_AUDIT_ROWS entry). Stops
 * at the first broken row.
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
  let legacyRowCount = 0;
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
    const legacy = LEGACY_AUDIT_ROWS.get(row.id);
    if (legacy && legacy.entryHash === entryHash && legacy.contentHash === recomputed) {
      legacyRowCount++;
    } else if (recomputed !== entryHash) {
      return {
        ok: false,
        rowCount: rows.length,
        failedId: row.id,
        reason: `entry_hash ${entryHash} does not match recomputed ${recomputed}`,
      };
    }

    expectedPrev = entryHash;
  }

  return { ok: true, rowCount: rows.length, legacyRowCount };
}

import { createHash } from "node:crypto";
import { appendAuditLog as appendToAuditChain } from "../audit.js";
import { pool } from "../db.js";

function agencyUuid(name: string): string {
  const hex = createHash("sha256").update(name).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Records an agency action on the shared audit hash chain. The audit request_id is
 * derived from the action and its request, so each action on a request gets its
 * own entry, and a retry of an action already recorded is a no-op.
 */
export async function appendAuditLog(params: {
  sourceSystem: string;
  targetSystem: string;
  action: string;
  requestId: string;
  outcome: string;
  // Context the audit_logs table has no columns for; not persisted.
  actorRole?: string;
  actorId?: string;
  uinOrRef?: string | null;
  details?: Record<string, unknown>;
}): Promise<void> {
  const startedAt = Date.now();
  const outcome = params.outcome.toUpperCase();
  const requestId = agencyUuid(`${params.action}:${params.requestId}`);

  const existing = await pool.query("SELECT 1 FROM audit_logs WHERE request_id = $1", [requestId]);
  if (existing.rows.length > 0) return;

  try {
    await appendToAuditChain(pool, {
      requestId,
      occurredAt: new Date(),
      consumerId: agencyUuid(params.sourceSystem),
      providerId: agencyUuid(params.targetSystem),
      serviceId: agencyUuid(`${params.sourceSystem}:${params.targetSystem}:${params.action}`),
      purposeCode: params.action.slice(0, 64) || "STEP2_EXCHANGE",
      httpStatus: outcome.includes("FAIL") || outcome.includes("ERROR") ? 500 : 200,
      latencyMs: Math.max(1, Date.now() - startedAt),
    });
  } catch (err) {
    // A concurrent retry recorded the same action first.
    if ((err as { code?: string }).code !== "23505") throw err;
  }
}

import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { appendAuditLog } from "../audit.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS ?? 10_000);

interface Params {
  providerCode: string;
  serviceCode: string;
}

function header(value: string | string[] | undefined): string | undefined {
  const v = Array.isArray(value) ? value[0] : value;
  const trimmed = v?.trim();
  return trimmed ? trimmed : undefined;
}

export async function exchangeRoutes(app: FastifyInstance, opts: { pool: Pool }): Promise<void> {
  const { pool } = opts;

  app.post<{ Params: Params; Body: unknown }>(
    "/api/v1/exchange/:providerCode/:serviceCode",
    async (req, reply) => {
      const requestId = header(req.headers["x-request-id"]) ?? randomUUID();
      reply.header("x-request-id", requestId);

      if (!UUID_RE.test(requestId)) {
        return reply.code(400).send({ error: "x-request-id must be a UUID", request_id: requestId });
      }

      const consumerCode = header(req.headers["x-consumer-code"]);
      const purposeCode = header(req.headers["x-exchange-purpose"]);
      if (!consumerCode || !purposeCode) {
        return reply.code(400).send({
          error: "x-consumer-code and x-exchange-purpose headers are required",
          request_id: requestId,
        });
      }

      const { providerCode, serviceCode } = req.params;

      // --- Resolve parties and service -------------------------------------
      const consumer = (
        await pool.query<{ id: string; role: string; status: string }>(
          `SELECT id, role, status FROM agencies WHERE agency_code = $1`,
          [consumerCode],
        )
      ).rows[0];
      if (!consumer) {
        return reply.code(404).send({ error: "Consumer agency not found", request_id: requestId });
      }
      if (consumer.status !== "active") {
        return reply.code(403).send({ error: "Consumer agency is not active", request_id: requestId });
      }
      if (consumer.role !== "consumer" && consumer.role !== "both") {
        return reply.code(403).send({
          error: "Agency is not permitted to consume services",
          request_id: requestId,
        });
      }

      const provider = (
        await pool.query<{ id: string }>(
          `SELECT id FROM agencies
            WHERE agency_code = $1 AND status = 'active' AND role IN ('provider', 'both')`,
          [providerCode],
        )
      ).rows[0];
      if (!provider) {
        return reply.code(404).send({ error: "Provider agency not found", request_id: requestId });
      }

      const service = (
        await pool.query<{ id: string; upstream_url: string }>(
          `SELECT id, upstream_url FROM services
            WHERE provider_agency_id = $1 AND service_code = $2 AND is_active = true
            ORDER BY created_at DESC
            LIMIT 1`,
          [provider.id, serviceCode],
        )
      ).rows[0];
      if (!service) {
        return reply.code(404).send({ error: "Service not found or inactive", request_id: requestId });
      }

      const policy = (
        await pool.query<{ id: string; rate_limit_per_min: number }>(
          `SELECT id, rate_limit_per_min FROM access_policies
            WHERE consumer_agency_id = $1
              AND service_id = $2
              AND status = 'active'
              AND (valid_from IS NULL OR valid_from <= now())
              AND (valid_until IS NULL OR valid_until > now())
              AND $3 = ANY(allowed_purposes)`,
          [consumer.id, service.id, purposeCode],
        )
      ).rows[0];
      if (!policy) {
        return reply.code(403).send({
          error: "No active access policy permits this consumer/service/purpose",
          request_id: requestId,
        });
      }

      // --- Rate limit -------------------------------------------------------
      const recent = (
        await pool.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM audit_logs
            WHERE consumer_agency_id = $1
              AND service_id = $2
              AND occurred_at >= NOW() - INTERVAL '1 minute'`,
          [consumer.id, service.id],
        )
      ).rows[0];
      if ((recent?.count ?? 0) >= policy.rate_limit_per_min) {
        try {
          await appendAuditLog(pool, {
            requestId,
            occurredAt: new Date(),
            consumerId: consumer.id,
            providerId: provider.id,
            serviceId: service.id,
            purposeCode,
            httpStatus: 429,
            latencyMs: 0,
          });
        } catch (err) {
          req.log.error({ err, requestId }, "audit log write failed for rate-limited request");
          const duplicate = (err as { code?: string }).code === "23505";
          if (duplicate) {
            return reply.code(409).send({ error: "Duplicate x-request-id", request_id: requestId });
          }
        }
        return reply
          .code(429)
          .header("retry-after", "60")
          .send({
            error: `Rate limit of ${policy.rate_limit_per_min} requests/min exceeded`,
            request_id: requestId,
          });
      }

      // --- Forward to upstream ---------------------------------------------
      const occurredAt = new Date();
      const started = performance.now();
      let httpStatus: number;
      let payload: Buffer;
      let contentType: string;

      try {
        const upstream = await fetch(service.upstream_url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": requestId,
            "x-consumer-code": consumerCode,
            "x-exchange-purpose": purposeCode,
          },
          body: JSON.stringify(req.body ?? {}),
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        httpStatus = upstream.status;
        payload = Buffer.from(await upstream.arrayBuffer());
        contentType = upstream.headers.get("content-type") ?? "application/json";
      } catch (err) {
        req.log.error({ err, requestId }, "upstream request failed");
        const timedOut = err instanceof Error && err.name === "TimeoutError";
        httpStatus = timedOut ? 504 : 502;
        payload = Buffer.from(
          JSON.stringify({ error: timedOut ? "Upstream timed out" : "Upstream unreachable", request_id: requestId }),
        );
        contentType = "application/json";
      }
      const latencyMs = Math.round(performance.now() - started);

      // --- Audit (must succeed before data is released) --------------------
      try {
        await appendAuditLog(pool, {
          requestId,
          occurredAt,
          consumerId: consumer.id,
          providerId: provider.id,
          serviceId: service.id,
          purposeCode,
          httpStatus,
          latencyMs,
        });
      } catch (err) {
        req.log.error({ err, requestId }, "audit log write failed");
        const duplicate = (err as { code?: string }).code === "23505";
        return reply.code(duplicate ? 409 : 500).send({
          error: duplicate ? "Duplicate x-request-id" : "Audit log write failed; response withheld",
          request_id: requestId,
        });
      }

      return reply.code(httpStatus).header("content-type", contentType).send(payload);
    },
  );
}

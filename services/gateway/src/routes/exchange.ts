import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { appendAuditLog } from "../audit.js";
import { checkApiKey, loadApiKeyConfig } from "../auth.js";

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
  const apiKeyConfig = loadApiKeyConfig();
  if (apiKeyConfig.required && apiKeyConfig.keys.size === 0) {
    app.log.warn("GATEWAY_REQUIRE_API_KEY=true but GATEWAY_API_KEYS is empty: every exchange request will get 401");
  }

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

      // --- Consumer API key -------------------------------------------------
      const keyCheck = checkApiKey(apiKeyConfig, consumerCode, header(req.headers["x-api-key"]));
      if (!keyCheck.ok) {
        return reply.code(keyCheck.status).send({ error: keyCheck.error, request_id: requestId });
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

      /**
       * Writes an audit row for a request the gateway rejects itself. Returns a
       * 409 reply when the x-request-id was already used; other audit failures
       * are logged and the rejection is still returned.
       */
      const auditRejection = async (httpStatus: number): Promise<"duplicate" | undefined> => {
        try {
          await appendAuditLog(pool, {
            requestId,
            occurredAt: new Date(),
            consumerId: consumer.id,
            providerId: provider.id,
            serviceId: service.id,
            purposeCode,
            httpStatus,
            latencyMs: 0,
          });
        } catch (err) {
          req.log.error({ err, requestId, httpStatus }, "audit log write failed for rejected request");
          if ((err as { code?: string }).code === "23505") return "duplicate";
        }
        return undefined;
      };

      // Window is evaluated against the database clock (NOW()), the same clock
      // that stamps audit_logs and drives the rate-limit window.
      const policy = (
        await pool.query<{
          id: string;
          rate_limit_per_min: number;
          purpose_allowed: boolean;
          not_yet_valid: boolean;
          expired: boolean;
        }>(
          `SELECT id,
                  rate_limit_per_min,
                  $3 = ANY(allowed_purposes)                       AS purpose_allowed,
                  valid_from > NOW()                               AS not_yet_valid,
                  (valid_until IS NOT NULL AND valid_until <= NOW()) AS expired
             FROM access_policies
            WHERE consumer_agency_id = $1
              AND service_id = $2
              AND status = 'active'`,
          [consumer.id, service.id, purposeCode],
        )
      ).rows[0];
      if (!policy || !policy.purpose_allowed) {
        return reply.code(403).send({
          error: "No active access policy permits this consumer/service/purpose",
          request_id: requestId,
        });
      }
      if (policy.not_yet_valid || policy.expired) {
        if ((await auditRejection(403)) === "duplicate") {
          return reply.code(409).send({ error: "Duplicate x-request-id", request_id: requestId });
        }
        return reply.code(403).send({
          error: policy.expired
            ? "Access policy has expired (valid_until is in the past)"
            : "Access policy is not yet valid (valid_from is in the future)",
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
        if ((await auditRejection(429)) === "duplicate") {
          return reply.code(409).send({ error: "Duplicate x-request-id", request_id: requestId });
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

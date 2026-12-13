import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { verifyAuditChain } from "../audit.js";
import { pool } from "../db.js";

const BASE_URL = process.env.GATEWAY_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
const EXCHANGE_PATH = "/api/v1/exchange/CIV_REG/verify_nin";
const DMV_EXCHANGE_PATH = "/api/v1/exchange/DMV/driver_status";

interface TestCase {
  name: string;
  run: () => Promise<void>;
}

async function getJson(path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE_URL}${path}`);
  return { status: res.status, body: await res.json() };
}

function exchange(
  headers: Record<string, string>,
  path: string = EXCHANGE_PATH,
  body: unknown = { nin: "NIN-0000-TEST" },
): Promise<Response> {
  return fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function dmvExchange(requestId: string = randomUUID()): Promise<Response> {
  return exchange(
    {
      "x-request-id": requestId,
      "x-consumer-code": "WELFARE",
      "x-exchange-purpose": "benefit_eligibility",
    },
    DMV_EXCHANGE_PATH,
    { license_number: "DL-0000-TEST" },
  );
}

/** Requests already counted against WELFARE -> DMV/driver_status in the current 1-minute window. */
async function dmvRequestsInWindow(): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM audit_logs a
       JOIN agencies c ON c.id = a.consumer_agency_id AND c.agency_code = 'WELFARE'
       JOIN services s ON s.id = a.service_id AND s.service_code = 'driver_status'
       JOIN agencies p ON p.id = s.provider_agency_id AND p.agency_code = 'DMV'
      WHERE a.occurred_at >= NOW() - INTERVAL '1 minute'`,
  );
  return rows[0]?.count ?? 0;
}

const tests: TestCase[] = [
  {
    name: "GET /api/v1/health reports a connected database",
    run: async () => {
      const { status, body } = await getJson("/api/v1/health");
      assert.equal(status, 200);
      assert.equal(body.database, "connected");
    },
  },
  {
    name: "GET /api/v1/catalog/services lists CIV_REG / verify_nin",
    run: async () => {
      const { status, body } = await getJson("/api/v1/catalog/services");
      assert.equal(status, 200);
      assert.ok(
        body.services.some((s: any) => s.agency_code === "CIV_REG" && s.service_code === "verify_nin"),
        "CIV_REG/verify_nin missing from catalog",
      );
    },
  },
  {
    name: "GET /api/v1/policies lists WELFARE -> CIV_REG / verify_nin",
    run: async () => {
      const { status, body } = await getJson("/api/v1/policies");
      assert.equal(status, 200);
      assert.ok(
        body.policies.some(
          (p: any) =>
            p.consumer_agency_code === "WELFARE" &&
            p.provider_agency_code === "CIV_REG" &&
            p.service_code === "verify_nin",
        ),
        "WELFARE -> CIV_REG/verify_nin policy missing",
      );
    },
  },
  {
    name: "GET /api/v1/catalog/services lists DMV / driver_status",
    run: async () => {
      const { status, body } = await getJson("/api/v1/catalog/services");
      assert.equal(status, 200);
      assert.ok(
        body.services.some((s: any) => s.agency_code === "DMV" && s.service_code === "driver_status"),
        "DMV/driver_status missing from catalog",
      );
    },
  },
  {
    name: "GET /api/v1/policies lists WELFARE -> DMV / driver_status for benefit_eligibility",
    run: async () => {
      const { status, body } = await getJson("/api/v1/policies");
      assert.equal(status, 200);
      const policy = body.policies.find(
        (p: any) =>
          p.consumer_agency_code === "WELFARE" &&
          p.provider_agency_code === "DMV" &&
          p.service_code === "driver_status",
      );
      assert.ok(policy, "WELFARE -> DMV/driver_status policy missing");
      assert.equal(policy.status, "active");
      assert.ok(policy.allowed_purposes.includes("benefit_eligibility"));
    },
  },
  {
    name: "valid exchange returns 200 with x-request-id",
    run: async () => {
      const requestId = randomUUID();
      const res = await exchange({
        "x-request-id": requestId,
        "x-consumer-code": "WELFARE",
        "x-exchange-purpose": "citizenship_check",
      });
      const body: any = await res.json();
      assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(body)}`);
      assert.equal(res.headers.get("x-request-id"), requestId);
      assert.equal(body.verified, true);
    },
  },
  {
    name: "missing consumer/purpose headers return 400",
    run: async () => {
      const noHeaders = await exchange({});
      assert.equal(noHeaders.status, 400);
      const noPurpose = await exchange({ "x-consumer-code": "WELFARE" });
      assert.equal(noPurpose.status, 400);
      const blankConsumer = await exchange({ "x-consumer-code": "  ", "x-exchange-purpose": "citizenship_check" });
      assert.equal(blankConsumer.status, 400);
    },
  },
  {
    name: "disallowed purpose (tax_audit) returns 403",
    run: async () => {
      const res = await exchange({ "x-consumer-code": "WELFARE", "x-exchange-purpose": "tax_audit" });
      assert.equal(res.status, 403);
    },
  },
  {
    name: "upstream validation error (empty body) is relayed as 400 and audited",
    run: async () => {
      const requestId = randomUUID();
      const res = await exchange(
        {
          "x-request-id": requestId,
          "x-consumer-code": "WELFARE",
          "x-exchange-purpose": "citizenship_check",
        },
        EXCHANGE_PATH,
        {},
      );
      assert.equal(res.status, 400);
      const { rows } = await pool.query<{ http_status: number }>(
        "SELECT http_status FROM audit_logs WHERE request_id = $1",
        [requestId],
      );
      assert.equal(rows[0]?.http_status, 400, "expected an audit row with http_status 400");
    },
  },
  {
    name: "DMV / driver_status returns 200 up to rate_limit_per_min, then 429",
    run: async () => {
      const { body } = await getJson("/api/v1/policies");
      const policy = body.policies.find(
        (p: any) =>
          p.consumer_agency_code === "WELFARE" &&
          p.provider_agency_code === "DMV" &&
          p.service_code === "driver_status",
      );
      assert.ok(policy, "WELFARE -> DMV/driver_status policy missing");
      const limit: number = policy.rate_limit_per_min;
      assert.ok(limit > 0 && limit <= 10, `rate_limit_per_min should be small for tests, got ${limit}`);

      // A re-run within the same minute already has requests counted in the window.
      const remaining = Math.max(0, limit - (await dmvRequestsInWindow()));
      for (let i = 1; i <= remaining; i++) {
        const res = await dmvExchange();
        const resBody: any = await res.json();
        assert.equal(res.status, 200, `request ${i}/${remaining}: expected 200, got ${res.status}: ${JSON.stringify(resBody)}`);
        assert.equal(resBody.valid, true);
        assert.equal(resBody.license_number, "DL-0000-TEST");
      }

      const requestId = randomUUID();
      const limited = await dmvExchange(requestId);
      const limitedBody: any = await limited.json();
      assert.equal(limited.status, 429, `expected 429, got ${limited.status}: ${JSON.stringify(limitedBody)}`);
      assert.equal(limited.headers.get("retry-after"), "60");
      assert.equal(limitedBody.request_id, requestId);

      const { rows } = await pool.query<{ http_status: number }>(
        "SELECT http_status FROM audit_logs WHERE request_id = $1",
        [requestId],
      );
      assert.equal(rows[0]?.http_status, 429, "expected an audit row with http_status 429");
    },
  },
  // Must stay last: verifies every row written by the tests above.
  {
    name: "audit hash chain is intact (including 200 / 400 / 429 rows)",
    run: async () => {
      const result = await verifyAuditChain(pool);
      assert.ok(result.ok, result.ok ? "" : `chain broken at id=${result.failedId}: ${result.reason}`);
      assert.ok(result.rowCount > 0, "expected at least one audit row");

      const { rows } = await pool.query<{ http_status: number }>(
        "SELECT DISTINCT http_status FROM audit_logs",
      );
      const statuses = new Set(rows.map((r) => r.http_status));
      for (const expected of [200, 400, 429]) {
        assert.ok(statuses.has(expected), `expected audit_logs to contain http_status ${expected}`);
      }
      console.log(`    (${result.rowCount} audit row(s) verified; statuses: ${[...statuses].sort().join(", ")})`);
    },
  },
];

let failures = 0;
console.log(`Running e2e tests against ${BASE_URL}\n`);
for (const t of tests) {
  try {
    await t.run();
    console.log(`  ✓ ${t.name}`);
  } catch (err) {
    failures++;
    console.error(`  ✗ ${t.name}\n    ${err instanceof Error ? err.message : String(err)}`);
  }
}
await pool.end();

console.log(`\n${tests.length - failures}/${tests.length} passed`);
process.exitCode = failures === 0 ? 0 : 1;

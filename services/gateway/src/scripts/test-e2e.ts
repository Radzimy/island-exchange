import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { verifyAuditChain } from "../audit.js";
import { pool } from "../db.js";

const BASE_URL = process.env.GATEWAY_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
const EXCHANGE_PATH = "/api/v1/exchange/CIV_REG/verify_nin";

interface TestCase {
  name: string;
  run: () => Promise<void>;
}

async function getJson(path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE_URL}${path}`);
  return { status: res.status, body: await res.json() };
}

function exchange(headers: Record<string, string>): Promise<Response> {
  return fetch(`${BASE_URL}${EXCHANGE_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ nin: "NIN-0000-TEST" }),
  });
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
    name: "audit hash chain is intact",
    run: async () => {
      const result = await verifyAuditChain(pool);
      assert.ok(result.ok, result.ok ? "" : `chain broken at id=${result.failedId}: ${result.reason}`);
      assert.ok(result.rowCount > 0, "expected at least one audit row");
      console.log(`    (${result.rowCount} audit row(s) verified)`);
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

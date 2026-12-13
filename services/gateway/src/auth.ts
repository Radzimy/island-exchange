import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Consumer API-key configuration, read from the environment:
 *
 *   GATEWAY_API_KEYS="WELFARE=key-one,DMV=key-two"   agency_code=key pairs
 *   GATEWAY_REQUIRE_API_KEY=true                      reject requests without x-api-key
 *
 * With GATEWAY_REQUIRE_API_KEY unset/false, requests without x-api-key pass
 * through unchanged; a supplied key is always validated.
 */
export interface ApiKeyConfig {
  required: boolean;
  /** agency_code -> sha256 digest of its key */
  keys: Map<string, Buffer>;
}

export type ApiKeyCheck =
  | { ok: true }
  | { ok: false; status: 401 | 403; error: string };

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Parses "CODE=key,CODE2=key2" into agency_code -> raw key. Malformed entries are ignored. */
export function parseApiKeys(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of (raw ?? "").split(",")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const code = entry.slice(0, eq).trim();
    const key = entry.slice(eq + 1).trim();
    if (code && key) out.set(code, key);
  }
  return out;
}

export function loadApiKeyConfig(env: NodeJS.ProcessEnv = process.env): ApiKeyConfig {
  const keys = new Map<string, Buffer>();
  for (const [code, key] of parseApiKeys(env.GATEWAY_API_KEYS)) keys.set(code, digest(key));
  return { required: env.GATEWAY_REQUIRE_API_KEY?.trim().toLowerCase() === "true", keys };
}

/**
 * 401 - key required but missing, or key not recognised.
 * 403 - key is valid but belongs to a different agency than x-consumer-code.
 */
export function checkApiKey(
  config: ApiKeyConfig,
  consumerCode: string,
  apiKey: string | undefined,
): ApiKeyCheck {
  if (apiKey === undefined) {
    return config.required
      ? { ok: false, status: 401, error: "x-api-key header is required" }
      : { ok: true };
  }

  // Compare fixed-length digests in constant time, and scan every entry so the
  // response time does not reveal which agency (if any) owns the key.
  const presented = digest(apiKey);
  let owner: string | undefined;
  for (const [code, expected] of config.keys) {
    if (timingSafeEqual(presented, expected)) owner = code;
  }

  if (owner === undefined) return { ok: false, status: 401, error: "Invalid x-api-key" };
  if (owner !== consumerCode) {
    return { ok: false, status: 403, error: "x-api-key is not issued to this consumer agency" };
  }
  return { ok: true };
}

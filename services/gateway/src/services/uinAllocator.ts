import { createHash, randomInt } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { inTransaction } from "../transaction.js";

export const ENTRY_POINTS = ["CIVIL_REGISTRY", "ISLANDER_STATUS", "IMMIGRATION"] as const;
export type EntryPoint = (typeof ENTRY_POINTS)[number];

export type AllocationOutcome = "NEW_UIN_ALLOCATED" | "EXISTING_UIN_LINKED";
export type BiometricStatus = "DEFERRED_INFANT" | "ABIS_NO_MATCH" | "ABIS_MATCHED";

export interface AllocateUinInput {
  /** Retries with the same key and the same details return the original UIN. */
  idempotencyKey: string;
  entryPoint: EntryPoint;
  /** The agency's own file number for this person (permit, application or return number). */
  agencyRecordRef: string;
  /** Optional for newborns, who are registered as "Newborn <UIN>" until named. */
  fullName?: string | null;
  /** YYYY-MM-DD. Required unless linking to an existing UIN. */
  dateOfBirth?: string | null;
  sex?: string | null;
  motherUin?: string | null;
  fatherUin?: string | null;
  /** 1:N ABIS search result. Required for ISLANDER_STATUS and IMMIGRATION. */
  biometricDedup?: {
    performed: boolean;
    abisSearchRef?: string | null;
    matchedUin?: string | null;
  } | null;
}

export interface UinAllocation {
  uin: string;
  entryPoint: EntryPoint;
  agencyRecordRef: string;
  outcome: AllocationOutcome;
  biometricStatus: BiometricStatus;
  abisSearchRef: string | null;
  allocatedAt: Date;
  idempotentReplay: boolean;
}

export class UinAllocationError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409 | 422,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "UinAllocationError";
  }
}

// --- UIN format: "UIN-" + 11 random digits + 1 Verhoeff check digit ---------

// Dihedral group D5 multiplication table.
const VERHOEFF_D = [
  "0123456789",
  "1234067895",
  "2340178956",
  "3401289567",
  "4012395678",
  "5987604321",
  "6598710432",
  "7659821043",
  "8765932104",
  "9876543210",
];
// Position-dependent permutation, period 8.
const VERHOEFF_P = [
  "0123456789",
  "1576283094",
  "5803796142",
  "8916043527",
  "9453126870",
  "4286573901",
  "2793806415",
  "7046913258",
];
const VERHOEFF_INV = "0432156789";

/** Folds digits right to left; `offset` is the position of the last digit. */
function verhoeffChecksum(digits: string, offset: 0 | 1): number {
  let c = 0;
  for (let i = 0; i < digits.length; i++) {
    const digit = Number(digits[digits.length - 1 - i]);
    const permuted = Number(VERHOEFF_P[(i + offset) % 8]![digit]);
    c = Number(VERHOEFF_D[c]![permuted]);
  }
  return c;
}

export function generateTwelveDigitUin(): string {
  const body = String(randomInt(0, 100_000_000_000)).padStart(11, "0");
  return `UIN-${body}${VERHOEFF_INV[verhoeffChecksum(body, 1)]}`;
}

export function validateTwelveDigitUin(uin: string): boolean {
  return /^UIN-[0-9]{12}$/.test(uin) && verhoeffChecksum(uin.slice(4), 0) === 0;
}

// --- Schema ------------------------------------------------------------------

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS uin_allocations (
    id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    idempotency_key   TEXT NOT NULL UNIQUE,
    request_hash      CHAR(64) NOT NULL,
    uin               TEXT NOT NULL REFERENCES persons(uin),
    entry_point       TEXT NOT NULL
                      CHECK (entry_point IN ('CIVIL_REGISTRY', 'ISLANDER_STATUS', 'IMMIGRATION')),
    agency_record_ref TEXT NOT NULL,
    outcome           TEXT NOT NULL
                      CHECK (outcome IN ('NEW_UIN_ALLOCATED', 'EXISTING_UIN_LINKED')),
    biometric_status  TEXT NOT NULL
                      CHECK (biometric_status IN ('DEFERRED_INFANT', 'ABIS_NO_MATCH', 'ABIS_MATCHED')),
    abis_search_ref   TEXT,
    allocated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS uin_allocations_uin_idx ON uin_allocations (uin);

  CREATE TABLE IF NOT EXISTS person_agency_links (
    id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uin               TEXT NOT NULL REFERENCES persons(uin),
    entry_point       TEXT NOT NULL
                      CHECK (entry_point IN ('CIVIL_REGISTRY', 'ISLANDER_STATUS', 'IMMIGRATION')),
    agency_record_ref TEXT NOT NULL,
    linked_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (entry_point, agency_record_ref)
  );
  CREATE INDEX IF NOT EXISTS person_agency_links_uin_idx ON person_agency_links (uin);
`;

const schemaReady = new WeakMap<Pool, Promise<void>>();

/** Creates the allocator tables once per pool; a failed attempt is retried on the next call. */
export function ensureUinTables(nprPool: Pool): Promise<void> {
  let ready = schemaReady.get(nprPool);
  if (!ready) {
    ready = inTransaction(nprPool, async (client) => {
      // CREATE TABLE IF NOT EXISTS can still collide when two processes race.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('uin_allocator_schema', 0))");
      await client.query(SCHEMA_SQL);
    }).catch((err: unknown) => {
      schemaReady.delete(nprPool);
      throw err;
    });
    schemaReady.set(nprPool, ready);
  }
  return ready;
}

// --- Allocation --------------------------------------------------------------

export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function clean(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

function normalize(input: AllocateUinInput) {
  const idempotencyKey = clean(input.idempotencyKey);
  const agencyRecordRef = clean(input.agencyRecordRef);
  if (!idempotencyKey || !agencyRecordRef) {
    throw new UinAllocationError(400, "INVALID_REQUEST", "idempotency_key and agency_record_ref are required");
  }
  if (!ENTRY_POINTS.includes(input.entryPoint)) {
    throw new UinAllocationError(400, "INVALID_REQUEST", `entry_point must be one of ${ENTRY_POINTS.join(", ")}`);
  }

  const isNewborn = input.entryPoint === "CIVIL_REGISTRY";
  const dedupPerformed = input.biometricDedup?.performed === true;
  const abisSearchRef = clean(input.biometricDedup?.abisSearchRef);
  const matchedUin = clean(input.biometricDedup?.matchedUin);

  if (isNewborn && matchedUin) {
    throw new UinAllocationError(400, "INVALID_REQUEST", "matched_uin does not apply to CIVIL_REGISTRY newborns");
  }
  if (!isNewborn && !matchedUin && !(dedupPerformed && abisSearchRef)) {
    throw new UinAllocationError(
      422,
      "BIOMETRIC_DEDUP_REQUIRED",
      `${input.entryPoint} requires a completed 1:N ABIS search: send biometric_dedup with performed=true and abis_search_ref, or matched_uin for a returning person`,
    );
  }

  const fullName = clean(input.fullName);
  const dateOfBirth = clean(input.dateOfBirth);
  const sex = clean(input.sex);
  if (dateOfBirth && !isCalendarDate(dateOfBirth)) {
    throw new UinAllocationError(400, "INVALID_REQUEST", "date_of_birth must be a valid YYYY-MM-DD date");
  }
  if (sex && !["M", "F", "U"].includes(sex)) {
    throw new UinAllocationError(400, "INVALID_REQUEST", "sex must be M, F or U");
  }
  if (!matchedUin && !dateOfBirth) {
    throw new UinAllocationError(400, "INVALID_REQUEST", "date_of_birth is required for a new UIN");
  }
  if (!matchedUin && !isNewborn && !fullName) {
    throw new UinAllocationError(400, "INVALID_REQUEST", "full_name is required for a new UIN");
  }

  const biometricStatus: BiometricStatus = isNewborn
    ? "DEFERRED_INFANT"
    : matchedUin
      ? "ABIS_MATCHED"
      : "ABIS_NO_MATCH";

  return {
    idempotencyKey,
    entryPoint: input.entryPoint,
    agencyRecordRef,
    fullName,
    dateOfBirth,
    sex,
    motherUin: clean(input.motherUin),
    fatherUin: clean(input.fatherUin),
    abisSearchRef,
    matchedUin,
    biometricStatus,
  };
}

type NormalizedInput = ReturnType<typeof normalize>;

interface AllocationRow {
  uin: string;
  request_hash: string;
  entry_point: EntryPoint;
  agency_record_ref: string;
  outcome: AllocationOutcome;
  biometric_status: BiometricStatus;
  abis_search_ref: string | null;
  allocated_at: Date;
}

function toAllocation(row: AllocationRow, idempotentReplay: boolean): UinAllocation {
  return {
    uin: row.uin,
    entryPoint: row.entry_point,
    agencyRecordRef: row.agency_record_ref,
    outcome: row.outcome,
    biometricStatus: row.biometric_status,
    abisSearchRef: row.abis_search_ref,
    allocatedAt: row.allocated_at,
    idempotentReplay,
  };
}

/**
 * The matched UIN is checked against the registry, not the 12-digit format:
 * people registered before the format change keep their original lifelong UIN.
 */
async function requireMatchedPerson(client: PoolClient, uin: string): Promise<void> {
  const res = await client.query<{ life_status: string }>(
    "SELECT life_status FROM persons WHERE uin = $1 FOR SHARE",
    [uin],
  );
  const person = res.rows[0];
  if (!person) {
    throw new UinAllocationError(404, "MATCHED_UIN_NOT_FOUND", `matched_uin ${uin} is not in the population registry`);
  }
  if (person.life_status === "DECEASED") {
    throw new UinAllocationError(409, "MATCHED_PERSON_DECEASED", `matched_uin ${uin} is registered as deceased; review the ABIS match`);
  }
}

async function registerNewPerson(client: PoolClient, input: NormalizedInput): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const uin = generateTwelveDigitUin();
    const res = await client.query(
      `INSERT INTO persons (
         uin, full_name, date_of_birth, sex, life_status, mother_uin, father_uin
       ) VALUES ($1,$2,$3,$4,'ALIVE',$5,$6)
       ON CONFLICT (uin) DO NOTHING`,
      [
        uin,
        input.fullName ?? `Newborn ${uin}`,
        input.dateOfBirth,
        input.sex ?? "U",
        input.motherUin,
        input.fatherUin,
      ],
    );
    if (res.rowCount === 1) return uin;
  }
  throw new Error("Could not generate an unused UIN after 5 attempts");
}

/**
 * Issues a lifelong UIN, or links an agency record to the UIN a person already
 * holds. The person, allocation and agency link are written in one transaction.
 */
export async function allocateUin(nprPool: Pool, rawInput: AllocateUinInput): Promise<UinAllocation> {
  const input = normalize(rawInput);
  const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  await ensureUinTables(nprPool);

  return inTransaction(nprPool, async (client) => {
    // Concurrent retries of one key queue here, so the loser sees the winner's row.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `uin_allocation:${input.idempotencyKey}`,
    ]);

    const prior = await client.query<AllocationRow>(
      "SELECT * FROM uin_allocations WHERE idempotency_key = $1",
      [input.idempotencyKey],
    );
    if (prior.rows[0]) {
      if (prior.rows[0].request_hash !== requestHash) {
        throw new UinAllocationError(
          409,
          "IDEMPOTENCY_KEY_REUSED",
          "idempotency_key was already used with different details",
        );
      }
      return toAllocation(prior.rows[0], true);
    }

    let uin: string;
    if (input.matchedUin) {
      await requireMatchedPerson(client, input.matchedUin);
      uin = input.matchedUin;
    } else {
      uin = await registerNewPerson(client, input);
    }

    const link = await client.query(
      `INSERT INTO person_agency_links (uin, entry_point, agency_record_ref)
       VALUES ($1,$2,$3)
       ON CONFLICT (entry_point, agency_record_ref) DO NOTHING`,
      [uin, input.entryPoint, input.agencyRecordRef],
    );
    if (link.rowCount === 0) {
      const existing = await client.query<{ uin: string }>(
        "SELECT uin FROM person_agency_links WHERE entry_point = $1 AND agency_record_ref = $2",
        [input.entryPoint, input.agencyRecordRef],
      );
      // Throwing rolls back the person inserted above, so no UIN is burned.
      if (existing.rows[0]?.uin !== uin) {
        throw new UinAllocationError(
          409,
          "AGENCY_RECORD_ALREADY_LINKED",
          `${input.entryPoint} record ${input.agencyRecordRef} is already linked to ${existing.rows[0]?.uin}`,
        );
      }
    }

    const inserted = await client.query<AllocationRow>(
      `INSERT INTO uin_allocations (
         idempotency_key, request_hash, uin, entry_point, agency_record_ref,
         outcome, biometric_status, abis_search_ref
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING *`,
      [
        input.idempotencyKey,
        requestHash,
        uin,
        input.entryPoint,
        input.agencyRecordRef,
        input.matchedUin ? "EXISTING_UIN_LINKED" : "NEW_UIN_ALLOCATED",
        input.biometricStatus,
        input.abisSearchRef,
      ],
    );
    return toAllocation(inserted.rows[0]!, false);
  });
}

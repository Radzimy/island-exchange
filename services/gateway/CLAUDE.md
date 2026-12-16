# CLAUDE.md — Island Exchange Gateway & UIN Allocator

## Project Context
- **Workspace:** `/Users/radzi/Projects/island-exchange/services/gateway` (Fastify + TypeScript + PostgreSQL, run via `tsx watch` / `npm run typecheck`).
- **Domain:** Turks and Caicos Islands (TCI) Island Exchange / National Population Registry (NPR) / Step 2 prototype connecting Hospital HMS, Civil Registry, NPR, and NHIP, plus centralized Unique Identification Number (UIN) issuance across three person-creation entry points:
  1. **Civil Registry** (`CIVIL_REGISTRY`): Newborns (`DEFERRED_INFANT` biometric status until later NID enrollment).
  2. **Islander Status** (`ISLANDER_STATUS`): Foreign-born applicants granted Islander Status (requires 1:N ABIS biometric deduplication check).
  3. **Immigration** (`IMMIGRATION`): Foreigners granted work/residence permits (requires 1:N ABIS biometric deduplication check to catch returning workers years later and link to their existing lifelong UIN).

## What Has Already Been Done
- Fixed `/step2` audit log table rendering in `src/routes/step2.ts` to read `consumer_agency_id`, `provider_agency_id`, and `purpose_code` instead of `undefined` fields.
- Updated UIN format direction from `UIN-TCI-` / 6-digit `UIN-XXXXXX` toward non-sequential 12-digit UINs (`UIN-XXXXXXXXXXXX` with 11 random digits + 1 Verhoeff check digit) and migrated `UIN-TCI-` strings in code and PostgreSQL rows.
- Added Hospital HMS **+ New Return** UI/endpoint work and button disabling logic for sent/committed returns in `src/routes/step2.ts`.

## Immediate Implementation Tasks
1. **Create `src/services/uinAllocator.ts`:**
   - Implement `generateTwelveDigitUin()` (11 random digits + Verhoeff check digit -> `UIN-XXXXXXXXXXXX`) and `validateTwelveDigitUin()`.
   - Ensure `uin_allocations` and `person_agency_links` tables exist in `agencyPools.nprNid`.
   - Implement idempotent `allocateUin(nprPool, input)` keyed by `idempotencyKey` (`UNIQUE`), enforcing 1:N biometric deduplication (`performed` + `abisSearchRef`, or `matchedUin` for `EXISTING_UIN_LINKED`) on `IMMIGRATION` and `ISLANDER_STATUS`.
2. **Wire `POST /api/v1/uin/allocate` in `src/routes/step2.ts`:**
   - Call `allocateUin(agencyPools.nprNid, ...)` and return `201` on new allocation (`idempotentReplay: false`) or `200` on existing/idempotent replay.
   - Use `generateTwelveDigitUin()` for newly generated birth UINs.
3. **Verify:**
   - Run `npm run typecheck` (`tsc --noEmit`) and verify zero TypeScript errors.
   - Test `POST /api/v1/uin/allocate` for new allocation, idempotent retry with the same `idempotency_key`, and returning-person linking via `matched_uin`.
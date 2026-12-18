# CLAUDE.md — Island Exchange Gateway & UIN Allocator

## Project Context
- **Workspace:** `/Users/radzi/Projects/island-exchange/services/gateway` (Fastify + TypeScript + PostgreSQL, run via `tsx watch` / `npm run typecheck`).
- **Domain:** Turks and Caicos Islands (TCI) Island Exchange / National Population Registry (NPR) / Step 2 prototype connecting Hospital HMS, Civil Registry, NPR, and NHIP, plus centralized Unique Identification Number (UIN) issuance across three person-creation entry points:
  1. **Civil Registry** (`CIVIL_REGISTRY`): Newborns (`DEFERRED_INFANT` biometric status until later NID enrollment).
  2. **Islander Status** (`ISLANDER_STATUS`): Foreign-born applicants granted Islander Status (requires 1:N ABIS biometric deduplication check from age 12).
  3. **Immigration** (`IMMIGRATION`): Foreigners granted work/residence permits (requires 1:N ABIS biometric deduplication check from age 12 to catch returning workers years later and link to their existing lifelong UIN).
- **Registry duplicate check:** children under 12 have no biometrics, so the allocator compares their date of birth, name and parents' UINs with everyone in the registry. From age 12, after an ABIS search finds nothing, it compares them with people who have no ABIS result on record. An officer must resolve any possible duplicate (`matched_uin` or `duplicate_review`).
- **Agency requirements:** Immigration, Islander Status, NIB, NID, NHIP and the Civil Registry are described in `docs/agency-databases.md` (repository root), with open questions. Read it before working on any of them.

## What Has Already Been Done
- Built marriage, divorce and adoption at the Civil Registry (`src/services/marriages.ts`, `divorces.ts`, `adoptions.ts`, `certificates.ts`), with what is sent to the NPR in `src/services/civilStatus.ts`. Pages: `/civil-registry` for staff and `/portal` for the public, which has accounts and logins (`src/services/portalAccounts.ts`). A child adopted by an Islander becomes one from the decree date. Needs `db/migrations/013_civil_status.sql`, after `012`, and `014_islander_by_adoption.sql`. Payment is not built; the NFC reader and email are simulated.
- Built family relationships in the NPR (`src/services/relationships.ts`), recorded when births, permits and Islander Status are approved, and shown from `/npr`. Needs `db/migrations/012_person_relationships.sql`.
- Built the NHIP page (`src/services/nhip.ts`, `/nhip`) and the same find-by-UIN screen with the NID photo for the NIB; both share `src/routes/memberPage.ts`. Both show changes waiting in the NPR and push them (`src/services/nprUpdates.ts`). Need `db/migrations/011_npr_updates.sql`.
- Permits expire, and NID cards, NIB members and NHIP members are refreshed, automatically when the gateway starts and after each midnight in the TCI (`src/services/dailyUpdates.ts`, started from `src/routes/step2.ts`).
- Added `npm run test:agencies` (`src/scripts/test-agencies.ts`), also run by CI. It creates made-up people, so only run it against a disposable database, with `ALLOW_TEST_DATA=1`.
- Children of Islanders become Islanders when their birth is approved, and get their Islander Status card, NID card and NIB membership once named (`src/services/births.ts`).
- Built NID cards (`src/services/nid.ts`, `/nid`) and NIB membership (`src/services/nib.ts`, `/nib`). Both read the NPR through `src/services/nprPerson.ts`. Need `db/migrations/007_nid.sql`, `008_nib.sql`, `009_nid_without_abis.sql` and `010_nid_photos.sql`. The NID finds a person by UIN in the NPR and makes no ABIS search for now.
- Built Islander Status (birth, descent and family Grant applications, approval, cards, revoking or giving up status) in `src/services/islanderStatus.ts`, with a page at `/islander-status`. Needs `db/migrations/006_islander_status.sql`, after `005`.
- Built Immigration (applications, approval, renewal, expiry, withdrawal) in `src/services/immigration.ts`, with NPR updates in `src/services/nprResidency.ts` and a page at `/immigration`. Needs `db/migrations/005_immigration.sql`.
- Renamed the Step 2 page to NPR: it is at `/npr`, and `/step2` redirects there. The API paths (`/api/v1/step2/...`) and `src/routes/step2.ts` keep the old name.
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
-- The NID captures face and fingerprints without an ABIS search for now
-- (docs/agency-databases.md), so a holder's biometrics no longer need an ABIS reference.
-- Needs psql, and 007 applied first. Idempotent, and changes no rows.
--
-- To apply it to a database that already exists, from the repository root:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U exchange_admin \
--     -d island_exchange < db/migrations/009_nid_without_abis.sql

\connect db_nid

BEGIN;
ALTER TABLE nid_holders DROP CONSTRAINT IF EXISTS nid_holders_check;
ALTER TABLE nid_holders DROP CONSTRAINT IF EXISTS nid_holders_biometrics_check;
ALTER TABLE nid_holders ADD CONSTRAINT nid_holders_biometrics_check
    CHECK ((biometrics_taken_at IS NULL) = (face_ref IS NULL)
       AND (face_ref IS NULL) = (fingerprint_ref IS NULL));
COMMIT;

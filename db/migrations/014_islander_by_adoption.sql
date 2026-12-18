-- Islander Status acquired by adoption: lets a card record that route
-- (docs/agency-databases.md). Needs psql, and 006 applied first.
-- Idempotent: existing tables and data are kept.
--
-- To apply it to a database that already exists, from the repository root:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U exchange_admin \
--     -d island_exchange < db/migrations/014_islander_by_adoption.sql

\connect db_islander_status

-- ADOPTION: adopted in the TCI, while under 18, by someone who was an Islander then.
ALTER TABLE islander_status_applications
    DROP CONSTRAINT IF EXISTS islander_status_applications_qualifying_route_check,
    ADD CONSTRAINT islander_status_applications_qualifying_route_check
        CHECK (qualifying_route IN ('BORN_IN_TCI', 'DESCENT', 'GRANT', 'ADOPTION'));

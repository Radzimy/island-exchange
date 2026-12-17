-- The photo taken at NID enrolment, printed on the person's cards
-- (docs/agency-databases.md). Needs psql, and 007 applied first. Idempotent and additive.
--
-- To apply it to a database that already exists, from the repository root:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U exchange_admin \
--     -d island_exchange < db/migrations/010_nid_photos.sql

\connect db_nid

-- Kept apart from nid_holders, so reading a holder never loads the picture.
CREATE TABLE IF NOT EXISTS nid_photos (
    uin      TEXT PRIMARY KEY REFERENCES nid_holders(uin),
    jpeg     BYTEA NOT NULL,
    taken_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

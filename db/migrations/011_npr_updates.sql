-- Updates the NPR pushes to the NIB and NHIP, and the details NHIP keeps of its members
-- (docs/agency-databases.md). Needs psql, and 004 and 008 applied first. Idempotent and
-- additive: existing members are kept.
--
-- To apply it to a database that already exists, from the repository root:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U exchange_admin \
--     -d island_exchange < db/migrations/011_npr_updates.sql

\connect db_nib

-- What each push changed: changes is a list of {"field", "from", "to"}.
CREATE TABLE IF NOT EXISTS npr_updates (
    id          SERIAL PRIMARY KEY,
    member_no   TEXT NOT NULL,
    uin         TEXT NOT NULL,
    full_name   TEXT NOT NULL,
    changes     JSONB NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

\connect db_nhip

CREATE TABLE IF NOT EXISTS npr_updates (
    id          SERIAL PRIMARY KEY,
    member_no   TEXT NOT NULL,
    uin         TEXT NOT NULL,
    full_name   TEXT NOT NULL,
    changes     JSONB NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE SEQUENCE IF NOT EXISTS nhip_member_seq;

-- Empty for members from before this migration, until the NPR has something to send.
ALTER TABLE members ADD COLUMN IF NOT EXISTS sex TEXT;
ALTER TABLE members ADD COLUMN IF NOT EXISTS citizenship TEXT;
ALTER TABLE members ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE members ADD COLUMN IF NOT EXISTS residency_basis TEXT;
-- The NID card checked at enrolment; empty for children enrolled at birth.
ALTER TABLE members ADD COLUMN IF NOT EXISTS nid_card_no TEXT;
ALTER TABLE members ADD COLUMN IF NOT EXISTS enrolled_by TEXT;

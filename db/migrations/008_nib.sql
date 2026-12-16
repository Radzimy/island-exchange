-- National Insurance Board: members (docs/agency-databases.md). Needs psql, and
-- 004 to 007 applied first. Idempotent and additive: existing tables are kept.
--
-- To apply it to a database that already exists, from the repository root:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U exchange_admin \
--     -d island_exchange < db/migrations/008_nib.sql

SELECT 'CREATE DATABASE db_nib'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'db_nib')
\gexec

\connect db_nib

CREATE TABLE IF NOT EXISTS nib_members (
    id              SERIAL PRIMARY KEY,
    member_no       TEXT NOT NULL UNIQUE,
    uin             TEXT NOT NULL UNIQUE,
    -- The NID card checked at registration.
    nid_card_no     TEXT NOT NULL,
    -- Copied from the NPR at registration and by each refresh.
    full_name       TEXT NOT NULL,
    date_of_birth   DATE NOT NULL,
    sex             TEXT,
    citizenship     TEXT,
    address         TEXT,
    -- INACTIVE keeps the last basis the member had.
    residency_basis TEXT NOT NULL CHECK (residency_basis IN ('ISLANDER', 'WORK', 'ENDORSEE', 'HOME_OWNER')),
    status          TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
    inactive_reason TEXT,
    registered_by   TEXT NOT NULL,
    registered_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((status = 'INACTIVE') = (inactive_reason IS NOT NULL))
);

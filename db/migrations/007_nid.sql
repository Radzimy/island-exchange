-- National ID: holders and cards (docs/agency-databases.md). Needs psql, and
-- 004 to 006 applied first. Idempotent and additive.
--
-- To apply it to a database that already exists, from the repository root:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U exchange_admin \
--     -d island_exchange < db/migrations/007_nid.sql

SELECT 'CREATE DATABASE db_nid'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'db_nid')
\gexec

\connect db_nid

-- What stays with a person across cards. Only references to the biometrics are
-- kept here, never the images or templates.
CREATE TABLE IF NOT EXISTS nid_holders (
    uin                  TEXT PRIMARY KEY,
    face_ref             TEXT,
    fingerprint_ref      TEXT,
    abis_search_ref      TEXT,
    biometrics_taken_at  TIMESTAMPTZ,
    digital_id           TEXT UNIQUE,
    digital_id_issued_at TIMESTAMPTZ,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((biometrics_taken_at IS NULL) = (face_ref IS NULL)
       AND (face_ref IS NULL) = (fingerprint_ref IS NULL)
       AND (face_ref IS NULL) = (abis_search_ref IS NULL))
);

CREATE TABLE IF NOT EXISTS nid_cards (
    id              SERIAL PRIMARY KEY,
    card_no         TEXT NOT NULL UNIQUE,
    uin             TEXT NOT NULL REFERENCES nid_holders(uin),
    -- As printed on the card, copied from the NPR when it was issued.
    full_name       TEXT NOT NULL,
    date_of_birth   DATE NOT NULL,
    sex             TEXT,
    citizenship     TEXT,
    residency_basis TEXT NOT NULL CHECK (residency_basis IN ('ISLANDER', 'WORK', 'ENDORSEE', 'HOME_OWNER')),
    valid_from      DATE NOT NULL,
    valid_until     DATE NOT NULL,
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
                    CHECK (status IN ('ACTIVE', 'EXPIRED', 'REPLACED', 'CANCELLED')),
    ended_reason    TEXT,
    issued_by       TEXT NOT NULL,
    issued_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (valid_until >= valid_from)
);
CREATE UNIQUE INDEX IF NOT EXISTS nid_one_active_card ON nid_cards (uin) WHERE status = 'ACTIVE';

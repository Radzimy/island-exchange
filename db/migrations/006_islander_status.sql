-- Islander Status: applications and cards, plus the field the NPR receives from
-- them (docs/agency-databases.md). Needs psql, and 004 and 005 applied first.
-- Idempotent and additive: existing tables and data are kept.
--
-- To apply it to a database that already exists, from the repository root:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U exchange_admin \
--     -d island_exchange < db/migrations/006_islander_status.sql

SELECT 'CREATE DATABASE db_islander_status'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'db_islander_status')
\gexec

\connect db_islander_status

CREATE TABLE IF NOT EXISTS islander_status_applications (
    id                   SERIAL PRIMARY KEY,
    application_no       TEXT NOT NULL UNIQUE,
    -- BORN_IN_TCI: to Islander parents. DESCENT: born abroad with a TCI-born ancestor.
    -- GRANT: a permit holder and their family, one row each, decided together.
    qualifying_route     TEXT NOT NULL CHECK (qualifying_route IN ('BORN_IN_TCI', 'DESCENT', 'GRANT')),
    -- GRANT: the permit holder's application_no, on every row of the family.
    family_ref           TEXT,
    first_name           TEXT NOT NULL,
    middle_name          TEXT,
    surname              TEXT NOT NULL,
    sex                  TEXT NOT NULL CHECK (sex IN ('M', 'F', 'U')),
    date_of_birth        DATE NOT NULL,
    address              TEXT NOT NULL,
    mother_uin           TEXT,
    father_uin           TEXT,
    -- The relative the claim rests on: an Islander parent, or the TCI-born ancestor.
    relative_name        TEXT,
    relative_relation    TEXT
                         CHECK (relative_relation IN ('PARENT', 'GRANDPARENT', 'GREAT_GRANDPARENT')),
    -- TCI birth certificate: the applicant's own (BORN_IN_TCI) or the ancestor's (DESCENT).
    birth_certificate_no TEXT,
    status               TEXT NOT NULL DEFAULT 'SUBMITTED'
                         CHECK (status IN ('SUBMITTED', 'APPROVED', 'REJECTED')),
    -- GRANT: known from the permit. Otherwise set on approval.
    uin                  TEXT,
    card_no              TEXT UNIQUE,
    card_status          TEXT CHECK (card_status IN ('ACTIVE', 'REVOKED', 'RENOUNCED')),
    ended_by             TEXT,
    ended_at             TIMESTAMPTZ,
    ended_reason         TEXT,
    decided_by           TEXT,
    decided_at           TIMESTAMPTZ,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (qualifying_route <> 'BORN_IN_TCI' OR relative_relation = 'PARENT'),
    CHECK (CASE WHEN qualifying_route = 'GRANT'
                THEN family_ref IS NOT NULL AND uin IS NOT NULL
                ELSE family_ref IS NULL AND relative_name IS NOT NULL
                     AND relative_relation IS NOT NULL AND birth_certificate_no IS NOT NULL
           END),
    CHECK ((status = 'APPROVED') = (card_no IS NOT NULL AND card_status IS NOT NULL)),
    CHECK (status <> 'APPROVED' OR uin IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS islander_one_card_per_person
    ON islander_status_applications (uin) WHERE card_status = 'ACTIVE';
CREATE UNIQUE INDEX IF NOT EXISTS islander_one_open_grant_per_person
    ON islander_status_applications (uin) WHERE qualifying_route = 'GRANT' AND status = 'SUBMITTED';

-- Civil Registry -------------------------------------------------------------
\connect db_civil_registry

-- A newborn is registered unnamed. Naming the child is what allows a card.
ALTER TABLE birth_records
    ADD COLUMN IF NOT EXISTS first_name  TEXT,
    ADD COLUMN IF NOT EXISTS middle_name TEXT,
    ADD COLUMN IF NOT EXISTS surname     TEXT,
    ADD COLUMN IF NOT EXISTS named_by    TEXT,
    ADD COLUMN IF NOT EXISTS named_at    TIMESTAMPTZ;

-- National Population Registry -----------------------------------------------
\connect db_npr_nid

-- prior_citizenship: what citizenship held before status was granted, put back if it ends.
ALTER TABLE persons
    ADD COLUMN IF NOT EXISTS islander_status   TEXT,
    ADD COLUMN IF NOT EXISTS prior_citizenship TEXT;

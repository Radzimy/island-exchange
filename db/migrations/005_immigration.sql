-- Immigration: permit applications and permits, plus the fields the NPR receives
-- from them (docs/agency-databases.md). Needs psql, and 004 applied first.
-- Idempotent and additive: existing tables and data are kept.
--
-- To apply it to a database that already exists, from the repository root:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U exchange_admin \
--     -d island_exchange < db/migrations/005_immigration.sql

SELECT 'CREATE DATABASE db_immigration'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'db_immigration')
\gexec

\connect db_immigration

CREATE TABLE IF NOT EXISTS permit_applications (
    id                 SERIAL PRIMARY KEY,
    application_no     TEXT NOT NULL UNIQUE,
    application_type   TEXT NOT NULL CHECK (application_type IN ('NEW', 'RENEWAL')),
    permit_type        TEXT NOT NULL CHECK (permit_type IN ('WORK', 'ENDORSEE', 'HOME_OWNER')),
    -- RENEWAL: the permit being renewed.
    previous_permit_no TEXT,
    -- ENDORSEE: a permit of the work permit holder this family member belongs to.
    sponsor_permit_no  TEXT,
    first_name         TEXT NOT NULL,
    middle_name        TEXT,
    surname            TEXT NOT NULL,
    sex                TEXT NOT NULL CHECK (sex IN ('M', 'F', 'U')),
    date_of_birth      DATE NOT NULL,
    citizenship        TEXT NOT NULL,
    marital_status     TEXT NOT NULL
                       CHECK (marital_status IN ('SINGLE', 'MARRIED', 'SEPARATED', 'DIVORCED', 'WIDOWED')),
    address            TEXT NOT NULL,
    mother_uin         TEXT,
    father_uin         TEXT,
    -- Born in the TCI: links the applicant to the UIN issued at birth.
    birth_certificate_no TEXT,
    valid_from         DATE NOT NULL,
    valid_until        DATE NOT NULL,
    status             TEXT NOT NULL DEFAULT 'SUBMITTED'
                       CHECK (status IN ('SUBMITTED', 'APPROVED', 'REJECTED')),
    decided_by         TEXT,
    decided_at         TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (valid_until >= valid_from),
    CHECK ((application_type = 'RENEWAL') = (previous_permit_no IS NOT NULL)),
    CHECK ((permit_type = 'ENDORSEE') = (sponsor_permit_no IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS permits (
    id                SERIAL PRIMARY KEY,
    permit_no         TEXT NOT NULL UNIQUE,
    application_no    TEXT NOT NULL UNIQUE REFERENCES permit_applications(application_no),
    uin               TEXT NOT NULL,
    permit_type       TEXT NOT NULL CHECK (permit_type IN ('WORK', 'ENDORSEE', 'HOME_OWNER')),
    sponsor_permit_no TEXT REFERENCES permits(permit_no),
    valid_from        DATE NOT NULL,
    valid_until       DATE NOT NULL,
    -- RENEWED: replaced by a later permit. SUPERSEDED: the holder became an Islander.
    status            TEXT NOT NULL DEFAULT 'ACTIVE'
                      CHECK (status IN ('ACTIVE', 'EXPIRED', 'WITHDRAWN', 'RENEWED', 'SUPERSEDED')),
    ended_reason      TEXT,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS permits_uin_idx ON permits (uin);
CREATE UNIQUE INDEX IF NOT EXISTS permits_one_active_per_type ON permits (uin, permit_type) WHERE status = 'ACTIVE';

-- National Population Registry -----------------------------------------------
\connect db_npr_nid

ALTER TABLE persons
    ADD COLUMN IF NOT EXISTS first_name     TEXT,
    ADD COLUMN IF NOT EXISTS middle_name    TEXT,
    ADD COLUMN IF NOT EXISTS surname        TEXT,
    ADD COLUMN IF NOT EXISTS citizenship    TEXT,
    ADD COLUMN IF NOT EXISTS marital_status TEXT,
    ADD COLUMN IF NOT EXISTS address        TEXT;

-- One row per permit, since a person may hold more than one kind at once.
CREATE TABLE IF NOT EXISTS person_permits (
    permit_no     TEXT PRIMARY KEY,
    uin           TEXT NOT NULL REFERENCES persons(uin),
    permit_type   TEXT NOT NULL,
    permit_status TEXT NOT NULL
                  CHECK (permit_status IN ('ACTIVE', 'EXPIRED', 'WITHDRAWN', 'RENEWED', 'SUPERSEDED')),
    expiry_date   DATE NOT NULL,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS person_permits_uin_idx ON person_permits (uin);

-- Every residency change the NPR has received, for consumers such as NID and NIB.
CREATE TABLE IF NOT EXISTS residency_events (
    id             SERIAL PRIMARY KEY,
    event_id       TEXT NOT NULL UNIQUE,
    event_type     TEXT NOT NULL
                   CHECK (event_type IN (
                       'PERMIT_GRANTED', 'PERMIT_RENEWED', 'PERMIT_EXPIRED', 'PERMIT_WITHDRAWN',
                       'PERMIT_SUPERSEDED',
                       'ISLANDER_STATUS_GRANTED', 'ISLANDER_STATUS_REVOKED', 'ISLANDER_STATUS_RENOUNCED'
                   )),
    uin            TEXT NOT NULL REFERENCES persons(uin),
    permit_no      TEXT REFERENCES person_permits(permit_no),
    effective_date DATE NOT NULL,
    payload        JSONB NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

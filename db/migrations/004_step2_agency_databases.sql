-- Step2 prototype: one database per agency, the tables the step2 routes use, and
-- a few fictional starter records. Needs psql (it uses \gexec and \connect).
-- Idempotent: existing databases and tables are kept as they are, and starter
-- records are only added to empty tables.
--
-- Runs by itself when the docker-compose database is first created. To apply it
-- to a database that already exists, from the repository root:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U exchange_admin \
--     -d island_exchange < db/migrations/004_step2_agency_databases.sql
--
-- uin_allocations and person_agency_links are not here: the gateway creates them
-- in db_npr_nid on first use (services/gateway/src/services/uinAllocator.ts).

SELECT format('CREATE DATABASE %I', name)
  FROM unnest(ARRAY['db_hospital_hms', 'db_civil_registry', 'db_npr_nid', 'db_nhip']) AS name
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = name)
\gexec

-- Hospital HMS ---------------------------------------------------------------
\connect db_hospital_hms

CREATE TABLE IF NOT EXISTS vital_event_returns (
    id                   SERIAL PRIMARY KEY,
    hospital_return_no   TEXT NOT NULL UNIQUE,
    event_type           TEXT NOT NULL,
    subject_uin          TEXT,
    mother_uin           TEXT,
    father_uin           TEXT,
    event_date           DATE NOT NULL,
    sex                  TEXT,
    facility_code        TEXT NOT NULL DEFAULT 'TCI-GH-01',
    status               TEXT NOT NULL DEFAULT 'STAGED',
    exchanged_request_id TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO vital_event_returns (hospital_return_no, event_type, subject_uin, mother_uin, event_date, sex)
SELECT v.return_no, v.event_type, v.subject_uin, v.mother_uin, v.event_date::date, v.sex
  FROM (VALUES
         ('HOSP-BR-2026-0001', 'BIRTH', NULL,         'UIN-100001', '2026-12-10', 'F'),
         ('HOSP-DR-2026-0002', 'DEATH', 'UIN-100002', NULL,         '2026-12-12', 'M')
       ) AS v (return_no, event_type, subject_uin, mother_uin, event_date, sex)
 WHERE NOT EXISTS (SELECT 1 FROM vital_event_returns);

-- Civil Registry -------------------------------------------------------------
\connect db_civil_registry

CREATE TABLE IF NOT EXISTS staged_vital_returns (
    id                  SERIAL PRIMARY KEY,
    request_id          TEXT NOT NULL UNIQUE,
    source_system       TEXT NOT NULL,
    hospital_return_no  TEXT NOT NULL UNIQUE,
    event_type          TEXT NOT NULL,
    subject_uin         TEXT,
    mother_uin          TEXT,
    father_uin          TEXT,
    event_date          DATE NOT NULL,
    sex                 TEXT,
    verification_status TEXT NOT NULL DEFAULT 'VERIFIED_MATCH',
    civil_status        TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
    certificate_no      TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    committed_at        TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS birth_records (
    id             SERIAL PRIMARY KEY,
    birth_reg_no   TEXT NOT NULL UNIQUE,
    certificate_no TEXT NOT NULL UNIQUE,
    child_uin      TEXT NOT NULL,
    mother_uin     TEXT,
    father_uin     TEXT,
    date_of_birth  DATE NOT NULL,
    sex            TEXT,
    place_of_birth TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'REGISTERED',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS death_records (
    id             SERIAL PRIMARY KEY,
    death_reg_no   TEXT NOT NULL UNIQUE,
    certificate_no TEXT NOT NULL UNIQUE,
    deceased_uin   TEXT NOT NULL,
    date_of_death  DATE NOT NULL,
    place_of_death TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'REGISTERED',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- National Population Registry -----------------------------------------------
\connect db_npr_nid

CREATE TABLE IF NOT EXISTS persons (
    uin           TEXT PRIMARY KEY,
    full_name     TEXT NOT NULL,
    date_of_birth DATE NOT NULL,
    date_of_death DATE,
    sex           TEXT,
    life_status   TEXT NOT NULL DEFAULT 'ALIVE',
    mother_uin    TEXT,
    father_uin    TEXT,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS vital_events (
    id             SERIAL PRIMARY KEY,
    event_id       TEXT NOT NULL UNIQUE,
    event_type     TEXT NOT NULL,
    uin            TEXT NOT NULL,
    event_date     DATE NOT NULL,
    certificate_no TEXT NOT NULL,
    source_system  TEXT NOT NULL,
    nhip_synced    BOOLEAN NOT NULL DEFAULT FALSE,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- These keep the older 6-digit UIN format, which stays valid for life.
INSERT INTO persons (uin, full_name, date_of_birth, sex)
SELECT v.uin, v.full_name, v.date_of_birth::date, v.sex
  FROM (VALUES
         ('UIN-100001', 'Example Mother',  '1990-01-01', 'F'),
         ('UIN-100002', 'Example Patient', '1950-01-01', 'M')
       ) AS v (uin, full_name, date_of_birth, sex)
 WHERE NOT EXISTS (SELECT 1 FROM persons);

-- NHIP -----------------------------------------------------------------------
\connect db_nhip

CREATE TABLE IF NOT EXISTS members (
    member_no        TEXT PRIMARY KEY,
    uin              TEXT NOT NULL UNIQUE,
    full_name        TEXT NOT NULL,
    date_of_birth    DATE NOT NULL,
    date_of_death    DATE,
    coverage_status  TEXT NOT NULL DEFAULT 'ACTIVE',
    hold_reason      TEXT,
    last_npr_sync_at TIMESTAMPTZ,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS event_review_queue (
    id            SERIAL PRIMARY KEY,
    event_id      TEXT NOT NULL,
    uin           TEXT NOT NULL,
    event_type    TEXT NOT NULL,
    payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
    review_status TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
    reviewed_by   TEXT,
    reviewed_at   TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO members (member_no, uin, full_name, date_of_birth)
SELECT v.member_no, v.uin, v.full_name, v.date_of_birth::date
  FROM (VALUES
         ('NHIP-100001', 'UIN-100001', 'Example Mother',  '1990-01-01'),
         ('NHIP-100002', 'UIN-100002', 'Example Patient', '1950-01-01')
       ) AS v (member_no, uin, full_name, date_of_birth)
 WHERE NOT EXISTS (SELECT 1 FROM members);

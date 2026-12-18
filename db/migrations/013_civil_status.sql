-- Marriage, divorce and adoption at the Civil Registry, and the public portal's accounts
-- (docs/agency-databases.md). Needs psql, and 004, 005, 006 and 012 applied first.
-- Idempotent and additive: existing data is kept.
--
-- To apply it to a database that already exists, from the repository root:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U exchange_admin \
--     -d island_exchange < db/migrations/013_civil_status.sql

SELECT 'CREATE DATABASE db_portal'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'db_portal')
\gexec

-- Public portal ---------------------------------------------------------------
\connect db_portal

CREATE TABLE IF NOT EXISTS accounts (
    id               SERIAL PRIMARY KEY,
    account_type     TEXT NOT NULL CHECK (account_type IN ('COUPLE', 'MARRIAGE_OFFICER', 'REGISTRAR')),
    -- Marriage officers and registrars can act only once the Registrar General's office has approved them.
    status           TEXT NOT NULL CHECK (status IN ('PENDING', 'ACTIVE', 'REJECTED')),
    full_name        TEXT NOT NULL,
    email            TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
    password_hash    TEXT NOT NULL,
    authorisation_no TEXT,
    failed_logins    INTEGER NOT NULL DEFAULT 0,
    locked_until     TIMESTAMPTZ,
    decided_by       TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (account_type = 'COUPLE' OR authorisation_no IS NOT NULL)
);

-- Only a hash of the session token is kept.
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    expires_at TIMESTAMPTZ NOT NULL
);

-- Civil Registry ----------------------------------------------------------------
\connect db_civil_registry

-- SUBMITTED -> LICENSED (or REJECTED) -> SOLEMNIZED -> REGISTERED. A marriage record the
-- registrar returns for correction goes back to LICENSED.
CREATE TABLE IF NOT EXISTS marriage_applications (
    id                  SERIAL PRIMARY KEY,
    application_no      TEXT NOT NULL UNIQUE,
    status              TEXT NOT NULL DEFAULT 'SUBMITTED'
                        CHECK (status IN ('SUBMITTED', 'REJECTED', 'LICENSED', 'SOLEMNIZED', 'REGISTERED')),
    -- Accounts are in db_portal.
    submitted_by        INTEGER NOT NULL,
    contact_email       TEXT NOT NULL,
    decided_by          TEXT,
    -- Why it was rejected, or why the marriage record was returned.
    decision_reason     TEXT,
    licence_no          TEXT UNIQUE,
    licence_issued_on   DATE,
    licence_valid_until DATE,
    marriage_date       DATE,
    marriage_place      TEXT,
    witness_one         TEXT,
    witness_two         TEXT,
    officer_account     INTEGER,
    officer_name        TEXT,
    officer_authorisation_no TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS marriage_parties (
    application_no       TEXT NOT NULL REFERENCES marriage_applications(application_no),
    position             INTEGER NOT NULL CHECK (position IN (1, 2)),
    -- Empty for a visitor, who has no UIN.
    uin                  TEXT,
    first_name           TEXT NOT NULL,
    middle_name          TEXT,
    surname              TEXT NOT NULL,
    sex                  TEXT,
    date_of_birth        DATE NOT NULL,
    nationality          TEXT,
    marital_status       TEXT,
    -- The document that shows a visitor is free to marry.
    free_to_marry_doc_no TEXT,
    identity_method      TEXT NOT NULL CHECK (identity_method IN ('DIGITAL_ID', 'MANUAL')),
    -- The NID card read, or the document the marriage officer or registrar checked.
    identity_document_no TEXT NOT NULL,
    identity_checked_by  TEXT,
    PRIMARY KEY (application_no, position)
);
CREATE INDEX IF NOT EXISTS marriage_parties_uin_idx ON marriage_parties (uin);

CREATE TABLE IF NOT EXISTS marriage_records (
    id              SERIAL PRIMARY KEY,
    marriage_reg_no TEXT NOT NULL UNIQUE,
    application_no  TEXT NOT NULL UNIQUE REFERENCES marriage_applications(application_no),
    certificate_no  TEXT NOT NULL UNIQUE,
    marriage_date   DATE NOT NULL,
    marriage_place  TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'REGISTERED'
                    CHECK (status IN ('REGISTERED', 'DIVORCED', 'ENDED_BY_DEATH')),
    ended_on        DATE,
    registered_by   TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The Divorce Registration. A decree is captured, then confirmed by the Registrar General.
CREATE TABLE IF NOT EXISTS divorce_records (
    id              SERIAL PRIMARY KEY,
    divorce_reg_no  TEXT NOT NULL UNIQUE,
    decree_no       TEXT NOT NULL,
    court           TEXT NOT NULL,
    decree_date     DATE NOT NULL,
    -- Empty for a marriage that took place abroad.
    marriage_reg_no TEXT REFERENCES marriage_records(marriage_reg_no),
    marriage_place  TEXT,
    party_one_uin   TEXT,
    party_one_name  TEXT NOT NULL,
    party_two_uin   TEXT,
    party_two_name  TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'CAPTURED' CHECK (status IN ('CAPTURED', 'REGISTERED', 'CANCELLED')),
    captured_by     TEXT NOT NULL,
    decided_by      TEXT,
    certificate_no  TEXT UNIQUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    decided_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS divorce_one_entry_per_decree
    ON divorce_records (decree_no) WHERE status <> 'CANCELLED';

-- The Adoption Register. parents is a list of {"uin", "name", "identityDocumentNo"}.
CREATE TABLE IF NOT EXISTS adoption_records (
    id                     SERIAL PRIMARY KEY,
    adoption_reg_no        TEXT NOT NULL UNIQUE,
    decree_no              TEXT NOT NULL,
    court                  TEXT NOT NULL,
    decree_date            DATE NOT NULL,
    child_uin              TEXT NOT NULL,
    born_in_tci            BOOLEAN NOT NULL,
    previous_name          TEXT NOT NULL,
    first_name             TEXT NOT NULL,
    middle_name            TEXT,
    surname                TEXT NOT NULL,
    parents                JSONB NOT NULL,
    certificate_no         TEXT NOT NULL UNIQUE,
    original_birth_cert_no TEXT,
    revised_birth_cert_no  TEXT NOT NULL,
    registered_by          TEXT NOT NULL,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- One order can cover several children.
    UNIQUE (decree_no, child_uin)
);

-- Documents as they were issued. content is {"title", "fields": [[label, value]], "note"}.
CREATE TABLE IF NOT EXISTS certificates (
    certificate_no TEXT PRIMARY KEY,
    kind           TEXT NOT NULL CHECK (kind IN (
                       'MARRIAGE_LICENCE', 'MARRIAGE', 'DIVORCE', 'NO_IMPEDIMENT', 'ADOPTION', 'REVISED_BIRTH')),
    record_ref     TEXT NOT NULL,
    content        JSONB NOT NULL,
    issued_by      TEXT NOT NULL,
    issued_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Once-off download codes. Only a hash of the code is kept here.
CREATE TABLE IF NOT EXISTS certificate_codes (
    id             SERIAL PRIMARY KEY,
    certificate_no TEXT NOT NULL REFERENCES certificates(certificate_no),
    code_hash      TEXT NOT NULL,
    expires_at     TIMESTAMPTZ NOT NULL,
    used_at        TIMESTAMPTZ
);

-- Stands in for an email service: nothing is really sent.
CREATE TABLE IF NOT EXISTS simulated_emails (
    id         SERIAL PRIMARY KEY,
    to_email   TEXT NOT NULL,
    subject    TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- National Population Registry ------------------------------------------------
\connect db_npr_nid

-- Set once the Civil Registry has recorded a marriage, divorce or adoption. Other agencies'
-- applications can then no longer overwrite the marital status or the name.
ALTER TABLE persons
    ADD COLUMN IF NOT EXISTS marital_status_registered BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS name_registered           BOOLEAN NOT NULL DEFAULT FALSE;

-- The divorce or adoption that ended the relationship.
ALTER TABLE person_relationships ADD COLUMN IF NOT EXISTS ended_by_ref TEXT;

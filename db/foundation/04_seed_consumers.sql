CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS nhip_members (
    uin                     VARCHAR(40) PRIMARY KEY,
    nhip_member_no          VARCHAR(40) NOT NULL UNIQUE,
    full_name               VARCHAR(160) NOT NULL,
    date_of_birth           DATE NOT NULL,
    member_role             VARCHAR(25) NOT NULL,
    sponsor_uin             VARCHAR(40),
    residential_address     TEXT NOT NULL,
    coverage_status         VARCHAR(25) NOT NULL DEFAULT 'ACTIVE',
    last_exchange_req_id    VARCHAR(100),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS nhip_review_queue (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    exchange_request_id     VARCHAR(100) NOT NULL,
    uin                     VARCHAR(40),
    event_type              VARCHAR(35) NOT NULL,
    effective_date          DATE,
    incoming_payload        JSONB NOT NULL,
    queue_reason            VARCHAR(120) NOT NULL,
    review_status           VARCHAR(25) NOT NULL DEFAULT 'PENDING_REVIEW',
    reviewed_by             VARCHAR(100),
    reviewed_at             TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO nhip_members (uin, nhip_member_no, full_name, date_of_birth, member_role, residential_address, coverage_status)
VALUES
    ('UIN-TCI-000101', 'NHIP-10001', 'Marcus Devon Williams',  '1985-04-12', 'CONTRIBUTOR', '14 Leeward Highway, Grace Bay',        'ACTIVE'),
    ('UIN-TCI-000102', 'NHIP-10002', 'Shanice Marie Higgs',    '1992-08-23', 'CONTRIBUTOR', '28 Blue Hills Road, Blue Hills',       'ACTIVE'),
    ('UIN-TCI-000103', 'NHIP-10003', 'Arthur Samuel Gardiner', '1948-11-05', 'PENSIONER',   '9 Front Street, Cockburn Town',        'ACTIVE'),
    ('UIN-TCI-000104', 'NHIP-10004', 'Elena Sofia Morales',    '1990-02-17', 'CONTRIBUTOR', '42 Turtle Cove Marina Rd, Turtle Cove', 'ACTIVE')
ON CONFLICT (uin) DO NOTHING;

CREATE TABLE IF NOT EXISTS nib_insured_persons (
    uin                     VARCHAR(40) PRIMARY KEY,
    nib_number              VARCHAR(40) NOT NULL UNIQUE,
    full_name               VARCHAR(160) NOT NULL,
    date_of_birth           DATE NOT NULL,
    contributor_type        VARCHAR(25) NOT NULL,
    residential_address     TEXT NOT NULL,
    benefit_status          VARCHAR(25) NOT NULL DEFAULT 'ACTIVE',
    last_exchange_req_id    VARCHAR(100),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS nib_review_queue (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    exchange_request_id     VARCHAR(100) NOT NULL,
    uin                     VARCHAR(40),
    event_type              VARCHAR(35) NOT NULL,
    effective_date          DATE,
    incoming_payload        JSONB NOT NULL,
    queue_reason            VARCHAR(120) NOT NULL,
    review_status           VARCHAR(25) NOT NULL DEFAULT 'PENDING_REVIEW',
    reviewed_by             VARCHAR(100),
    reviewed_at             TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO nib_insured_persons (uin, nib_number, full_name, date_of_birth, contributor_type, residential_address, benefit_status)
VALUES
    ('UIN-TCI-000101', 'NIB-500101', 'Marcus Devon Williams',  '1985-04-12', 'EMPLOYED',  '14 Leeward Highway, Grace Bay',        'ACTIVE'),
    ('UIN-TCI-000102', 'NIB-500102', 'Shanice Marie Higgs',    '1992-08-23', 'EMPLOYED',  '28 Blue Hills Road, Blue Hills',       'ACTIVE'),
    ('UIN-TCI-000103', 'NIB-500103', 'Arthur Samuel Gardiner', '1948-11-05', 'PENSIONER', '9 Front Street, Cockburn Town',        'ACTIVE'),
    ('UIN-TCI-000105', 'NIB-500105', 'Darnell Keith Missick',  '1979-06-30', 'EMPLOYED',  '5 South Dock Road, Five Cays',         'ACTIVE')
ON CONFLICT (uin) DO NOTHING;

CREATE TABLE IF NOT EXISTS electoral_voters (
    uin                     VARCHAR(40) PRIMARY KEY,
    voter_reg_no            VARCHAR(40) NOT NULL UNIQUE,
    full_name               VARCHAR(160) NOT NULL,
    date_of_birth           DATE NOT NULL,
    residential_address     TEXT NOT NULL,
    island                  VARCHAR(40) NOT NULL,
    constituency_code       VARCHAR(60) NOT NULL,
    voter_status            VARCHAR(25) NOT NULL DEFAULT 'REGISTERED',
    last_exchange_req_id    VARCHAR(100),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS election_review_queue (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    exchange_request_id     VARCHAR(100) NOT NULL,
    uin                     VARCHAR(40),
    event_type              VARCHAR(35) NOT NULL,
    effective_date          DATE,
    incoming_payload        JSONB NOT NULL,
    queue_reason            VARCHAR(120) NOT NULL,
    review_status           VARCHAR(25) NOT NULL DEFAULT 'PENDING_REVIEW',
    reviewed_by             VARCHAR(100),
    reviewed_at             TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO electoral_voters (uin, voter_reg_no, full_name, date_of_birth, residential_address, island, constituency_code, voter_status)
VALUES
    ('UIN-TCI-000101', 'VOT-2026-0101', 'Marcus Devon Williams',  '1985-04-12', '14 Leeward Highway, Grace Bay',  'Providenciales', 'ED-07 Leeward & Long Bay', 'REGISTERED'),
    ('UIN-TCI-000102', 'VOT-2026-0102', 'Shanice Marie Higgs',    '1992-08-23', '28 Blue Hills Road, Blue Hills', 'Providenciales', 'ED-10 Blue Hills',          'REGISTERED'),
    ('UIN-TCI-000103', 'VOT-2026-0103', 'Arthur Samuel Gardiner', '1948-11-05', '9 Front Street, Cockburn Town',  'Grand Turk',     'ED-01 Grand Turk North',    'REGISTERED'),
    ('UIN-TCI-000105', 'VOT-2026-0105', 'Darnell Keith Missick',  '1979-06-30', '5 South Dock Road, Five Cays',   'Providenciales', 'ED-09 Five Cays',           'REGISTERED')
ON CONFLICT (uin) DO NOTHING;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS identity_persons (
    uin                 VARCHAR(40) PRIMARY KEY,
    national_id_number  VARCHAR(40) NOT NULL UNIQUE,
    full_name           VARCHAR(160) NOT NULL,
    date_of_birth       DATE NOT NULL,
    sex                 VARCHAR(15) NOT NULL,
    id_status           VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
                        CHECK (id_status IN ('ACTIVE', 'SUSPENDED', 'DECEASED', 'REVOKED')),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS population_registry_records (
    uin                     VARCHAR(40) PRIMARY KEY REFERENCES identity_persons(uin),
    full_name               VARCHAR(160) NOT NULL,
    date_of_birth           DATE NOT NULL,
    civil_status            VARCHAR(25) NOT NULL DEFAULT 'SINGLE',
    vital_status            VARCHAR(15) NOT NULL DEFAULT 'ALIVE'
                            CHECK (vital_status IN ('ALIVE', 'DECEASED')),
    date_of_death           DATE,
    islander_status         VARCHAR(25) NOT NULL DEFAULT 'ISLANDER',
    immigration_status      VARCHAR(35) NOT NULL DEFAULT 'BELONGER_CITIZEN',
    residential_address     TEXT NOT NULL,
    island                  VARCHAR(40) NOT NULL,
    electoral_constituency  VARCHAR(60),
    mother_uin              VARCHAR(40),
    father_uin              VARCHAR(40),
    last_event_type         VARCHAR(35) NOT NULL DEFAULT 'SEED_INIT',
    last_effective_date     DATE NOT NULL DEFAULT CURRENT_DATE,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS npr_population_events (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    uin                 VARCHAR(40) NOT NULL REFERENCES identity_persons(uin),
    event_type          VARCHAR(35) NOT NULL
                        CHECK (event_type IN (
                            'ADDRESS_CHANGE', 'BIRTH', 'DEATH', 'MARRIAGE', 'DIVORCE',
                            'ADOPTION', 'ISLANDER_CONFIRMATION', 'ISLANDER_REVOCATION',
                            'IMMIGRATION_UPDATE', 'DATA_CORRECTION'
                        )),
    effective_date      DATE NOT NULL,
    source_agency       VARCHAR(40) NOT NULL,
    source_exchange_id  VARCHAR(100),
    event_payload       JSONB NOT NULL,
    recorded_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO identity_persons (uin, national_id_number, full_name, date_of_birth, sex, id_status)
VALUES
    ('UIN-TCI-000101', 'NID-88101', 'Marcus Devon Williams',  '1985-04-12', 'MALE',   'ACTIVE'),
    ('UIN-TCI-000102', 'NID-88102', 'Shanice Marie Higgs',    '1992-08-23', 'FEMALE', 'ACTIVE'),
    ('UIN-TCI-000103', 'NID-88103', 'Arthur Samuel Gardiner', '1948-11-05', 'MALE',   'ACTIVE'),
    ('UIN-TCI-000104', 'NID-88104', 'Elena Sofia Morales',    '1990-02-17', 'FEMALE', 'ACTIVE'),
    ('UIN-TCI-000105', 'NID-88105', 'Darnell Keith Missick',  '1979-06-30', 'MALE',   'ACTIVE')
ON CONFLICT (uin) DO NOTHING;

INSERT INTO population_registry_records (
    uin, full_name, date_of_birth, civil_status, vital_status,
    islander_status, immigration_status, residential_address, island, electoral_constituency
)
VALUES
    ('UIN-TCI-000101', 'Marcus Devon Williams',  '1985-04-12', 'MARRIED', 'ALIVE', 'ISLANDER',     'BELONGER_CITIZEN', '14 Leeward Highway, Grace Bay',        'Providenciales', 'ED-07 Leeward & Long Bay'),
    ('UIN-TCI-000102', 'Shanice Marie Higgs',    '1992-08-23', 'MARRIED', 'ALIVE', 'ISLANDER',     'BELONGER_CITIZEN', '28 Blue Hills Road, Blue Hills',       'Providenciales', 'ED-10 Blue Hills'),
    ('UIN-TCI-000103', 'Arthur Samuel Gardiner', '1948-11-05', 'WIDOWED', 'ALIVE', 'ISLANDER',     'BELONGER_CITIZEN', '9 Front Street, Cockburn Town',        'Grand Turk',     'ED-01 Grand Turk North'),
    ('UIN-TCI-000104', 'Elena Sofia Morales',    '1990-02-17', 'SINGLE',  'ALIVE', 'NON_ISLANDER', 'WORK_PERMIT',      '42 Turtle Cove Marina Rd, Turtle Cove', 'Providenciales', NULL),
    ('UIN-TCI-000105', 'Darnell Keith Missick',  '1979-06-30', 'SINGLE',  'ALIVE', 'ISLANDER',     'BELONGER_CITIZEN', '5 South Dock Road, Five Cays',         'Providenciales', 'ED-09 Five Cays')
ON CONFLICT (uin) DO NOTHING;

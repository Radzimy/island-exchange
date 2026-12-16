CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS hospital_vital_returns (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_return_no      VARCHAR(50) NOT NULL UNIQUE,
    facility_code           VARCHAR(40) NOT NULL DEFAULT 'CHM_PROVIDENCIALES',
    event_type              VARCHAR(10) NOT NULL CHECK (event_type IN ('BIRTH', 'DEATH')),
    clinical_event_at       TIMESTAMPTZ NOT NULL,
    subject_uin             VARCHAR(40),
    subject_temp_name       VARCHAR(160),
    subject_sex             VARCHAR(15) NOT NULL,
    mother_or_nok_uin       VARCHAR(40),
    mother_or_nok_id_ref    VARCHAR(60),
    mother_or_nok_name      VARCHAR(160),
    clinical_summary        JSONB NOT NULL,
    transmission_status     VARCHAR(25) NOT NULL DEFAULT 'PENDING_SEND'
                            CHECK (transmission_status IN ('PENDING_SEND', 'SENT_TO_CIV_REG', 'SEND_FAILED')),
    exchange_request_id     VARCHAR(100),
    transmitted_at          TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO hospital_vital_returns (
    hospital_return_no, facility_code, event_type, clinical_event_at,
    subject_uin, subject_temp_name, subject_sex,
    mother_or_nok_uin, mother_or_nok_id_ref, mother_or_nok_name,
    clinical_summary, transmission_status
)
VALUES
    (
        'HOSP-BR-2026-0001', 'CHM_PROVIDENCIALES', 'BIRTH', '2026-12-14 08:35:00+00',
        NULL, 'Baby Boy Higgs', 'MALE',
        'UIN-TCI-000102', 'NID-88102', 'Shanice Marie Higgs',
        '{"delivery_type":"LIVE_BIRTH","birth_weight_grams":3420,"attending_physician":"Dr. C. Astwood"}'::jsonb,
        'PENDING_SEND'
    ),
    (
        'HOSP-DR-2026-0001', 'CTM_GRAND_TURK', 'DEATH', '2026-12-14 14:10:00+00',
        'UIN-TCI-000103', 'Arthur Samuel Gardiner', 'MALE',
        NULL, 'NID-88210', 'Clarissa Gardiner (Daughter)',
        '{"ward":"Medical Ward A","manner_of_death":"NATURAL","certifying_physician":"Dr. R. Been"}'::jsonb,
        'PENDING_SEND'
    )
ON CONFLICT (hospital_return_no) DO NOTHING;

CREATE TABLE IF NOT EXISTS civil_registration_applications (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    application_no          VARCHAR(50) NOT NULL UNIQUE,
    event_type              VARCHAR(10) NOT NULL CHECK (event_type IN ('BIRTH', 'DEATH')),
    origin_type             VARCHAR(20) NOT NULL CHECK (origin_type IN ('HOSPITAL_RETURN', 'NON_HOSPITAL')),
    submitted_channel       VARCHAR(25) NOT NULL DEFAULT 'COUNTER'
                            CHECK (submitted_channel IN ('COUNTER', 'PORTAL', 'OFFICER_ASSISTED')),
    proposed_full_name      VARCHAR(160) NOT NULL,
    event_date              DATE NOT NULL,
    applicant_name          VARCHAR(160) NOT NULL,
    applicant_relationship  VARCHAR(40) NOT NULL,
    applicant_id_ref        VARCHAR(60),
    applicant_uin           VARCHAR(40),
    supporting_docs_ref     JSONB NOT NULL DEFAULT '[]'::jsonb,
    application_status      VARCHAR(30) NOT NULL DEFAULT 'SUBMITTED'
                            CHECK (application_status IN (
                                'SUBMITTED', 'AWAITING_RETURN', 'READY_FOR_REGISTRAR',
                                'APPROVED', 'REJECTED', 'WITHDRAWN'
                            )),
    submitted_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS vital_return_matches (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    return_id               UUID,
    application_id          UUID,
    event_type              VARCHAR(10) NOT NULL CHECK (event_type IN ('BIRTH', 'DEATH')),
    match_method            VARCHAR(20) NOT NULL DEFAULT 'AUTO'
                            CHECK (match_method IN ('AUTO', 'MANUAL_STAFF', 'HYBRID')),
    match_score             NUMERIC(5,2),
    match_status            VARCHAR(30) NOT NULL
                            CHECK (match_status IN (
                                'PENDING_APPLICATION', 'AWAITING_RETURN', 'AUTO_MATCHED',
                                'CONFLICT_REVIEW', 'CONFIRMED', 'REJECTED'
                            )),
    discrepancy_notes       TEXT,
    reviewed_by             VARCHAR(100),
    reviewed_at             TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS civil_vital_records (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    civil_reg_no            VARCHAR(50) NOT NULL UNIQUE,
    event_type              VARCHAR(10) NOT NULL CHECK (event_type IN ('BIRTH', 'DEATH')),
    uin                     VARCHAR(40) NOT NULL,
    related_uin             VARCHAR(40),
    legal_full_name         VARCHAR(160) NOT NULL,
    event_date              DATE NOT NULL,
    place_of_event          VARCHAR(160) NOT NULL,
    match_id                UUID,
    source_return_id        UUID,
    source_application_id   UUID,
    origin_exchange_req_id  VARCHAR(100),
    approved_by             VARCHAR(100) NOT NULL,
    committed_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    npr_sync_status         VARCHAR(25) NOT NULL DEFAULT 'PENDING_NPR_SYNC',
    npr_exchange_req_id     VARCHAR(100),
    npr_synced_at           TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS vital_certificates (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    certificate_no          VARCHAR(50) NOT NULL UNIQUE,
    vital_record_id         UUID,
    certificate_type        VARCHAR(15) NOT NULL CHECK (certificate_type IN ('BIRTH_CERT', 'DEATH_CERT')),
    issue_reason            VARCHAR(30) NOT NULL DEFAULT 'INITIAL_ISSUE',
    issued_to_name          VARCHAR(160) NOT NULL,
    issued_to_relationship  VARCHAR(40),
    issued_by               VARCHAR(100) NOT NULL,
    issued_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    certificate_status      VARCHAR(20) NOT NULL DEFAULT 'ISSUED',
    revocation_reason       TEXT
);

INSERT INTO civil_registration_applications (
    application_no, event_type, origin_type, submitted_channel,
    proposed_full_name, event_date, applicant_name, applicant_relationship,
    applicant_id_ref, applicant_uin, application_status
)
VALUES (
    'APP-BR-2026-0001', 'BIRTH', 'HOSPITAL_RETURN', 'PORTAL',
    'Zion Malik Higgs', '2026-12-14', 'Shanice Marie Higgs', 'MOTHER',
    'NID-88102', 'UIN-TCI-000102', 'AWAITING_RETURN'
)
ON CONFLICT (application_no) DO NOTHING;

CREATE TABLE IF NOT EXISTS islander_applications (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    application_no          VARCHAR(50) NOT NULL UNIQUE,
    uin                     VARCHAR(40) NOT NULL,
    applicant_name          VARCHAR(160) NOT NULL,
    application_type        VARCHAR(30) NOT NULL,
    decision_status         VARCHAR(25) NOT NULL DEFAULT 'UNDER_REVIEW',
    effective_date          DATE,
    decided_by              VARCHAR(100),
    npr_sync_status         VARCHAR(25) NOT NULL DEFAULT 'PENDING_NPR_SYNC',
    npr_exchange_req_id     VARCHAR(100),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO islander_applications (
    application_no, uin, applicant_name, application_type, decision_status, effective_date, npr_sync_status
)
VALUES (
    'ISL-APP-2026-0041', 'UIN-TCI-000104', 'Elena Sofia Morales', 'GRANT_BY_MARRIAGE', 'UNDER_REVIEW', NULL, 'PENDING_NPR_SYNC'
)
ON CONFLICT (application_no) DO NOTHING;

CREATE TABLE IF NOT EXISTS immigration_permits (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    permit_no               VARCHAR(50) NOT NULL UNIQUE,
    uin                     VARCHAR(40) NOT NULL,
    passport_no             VARCHAR(40) NOT NULL,
    holder_name             VARCHAR(160) NOT NULL,
    permit_category         VARCHAR(35) NOT NULL,
    permit_status           VARCHAR(25) NOT NULL DEFAULT 'ACTIVE',
    valid_from              DATE NOT NULL,
    valid_until             DATE NOT NULL,
    employer_or_sponsor     VARCHAR(160),
    npr_sync_status         VARCHAR(25) NOT NULL DEFAULT 'SYNCED',
    npr_exchange_req_id     VARCHAR(100),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO immigration_permits (
    permit_no, uin, passport_no, holder_name, permit_category, permit_status,
    valid_from, valid_until, employer_or_sponsor, npr_sync_status
)
VALUES (
    'WP-TCI-2025-9912', 'UIN-TCI-000104', 'P8923411', 'Elena Sofia Morales',
    'WORK_PERMIT', 'ACTIVE', '2025-03-01', '2027-02-28', 'Grace Bay Hospitality Ltd.', 'SYNCED'
)
ON CONFLICT (permit_no) DO NOTHING;

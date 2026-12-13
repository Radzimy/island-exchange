CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE agencies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agency_code VARCHAR(64) UNIQUE NOT NULL,
    name TEXT NOT NULL,
    role VARCHAR(16) NOT NULL CHECK (role IN ('consumer', 'provider', 'both')),
    public_key_pem TEXT NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE services (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
    service_code VARCHAR(64) NOT NULL,
    version VARCHAR(16) NOT NULL DEFAULT 'v1',
    upstream_url TEXT NOT NULL,
    request_schema JSONB,
    response_schema JSONB,
    sensitivity_level VARCHAR(32) NOT NULL DEFAULT 'standard',
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_services_provider_code_version UNIQUE (provider_agency_id, service_code, version)
);

CREATE TABLE access_policies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    consumer_agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
    service_id UUID NOT NULL REFERENCES services(id) ON DELETE RESTRICT,
    allowed_purposes TEXT[] NOT NULL,
    rate_limit_per_min INT NOT NULL DEFAULT 60,
    requires_consent BOOLEAN NOT NULL DEFAULT false,
    valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_until TIMESTAMPTZ,
    status VARCHAR(24) NOT NULL DEFAULT 'active',
    CONSTRAINT uq_access_policies_consumer_service UNIQUE (consumer_agency_id, service_id)
);

CREATE TABLE audit_logs (
    id BIGSERIAL PRIMARY KEY,
    request_id UUID UNIQUE NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    consumer_agency_id UUID NOT NULL,
    provider_agency_id UUID NOT NULL,
    service_id UUID NOT NULL,
    purpose_code VARCHAR(64) NOT NULL,
    http_status INT NOT NULL,
    latency_ms INT NOT NULL,
    prev_hash CHAR(64) NOT NULL,
    entry_hash CHAR(64) NOT NULL
);

CREATE RULE no_update_audit_logs AS ON UPDATE TO audit_logs DO INSTEAD NOTHING;
CREATE RULE no_delete_audit_logs AS ON DELETE TO audit_logs DO INSTEAD NOTHING;

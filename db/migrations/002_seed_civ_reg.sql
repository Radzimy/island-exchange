-- Baseline development seed: WELFARE (consumer) -> CIV_REG / verify_nin (provider).
-- Idempotent: safe to re-run against a database that already holds these rows.

INSERT INTO agencies (agency_code, name, role, public_key_pem)
VALUES
    ('WELFARE', 'Social Welfare Department', 'consumer',
     '-----BEGIN PUBLIC KEY-----\nTEST_CONSUMER_KEY\n-----END PUBLIC KEY-----'),
    ('CIV_REG', 'Civil Registry', 'provider',
     '-----BEGIN PUBLIC KEY-----\nTEST_PROVIDER_KEY\n-----END PUBLIC KEY-----')
ON CONFLICT (agency_code) DO NOTHING;

INSERT INTO services (provider_agency_id, service_code, version, upstream_url, sensitivity_level, is_active)
SELECT id, 'verify_nin', 'v1', 'http://localhost:3000/mock/civil-registry/verify-nin', 'high', true
  FROM agencies
 WHERE agency_code = 'CIV_REG'
ON CONFLICT (provider_agency_id, service_code, version) DO NOTHING;

INSERT INTO access_policies (consumer_agency_id, service_id, allowed_purposes, rate_limit_per_min, status)
SELECT c.id, s.id, ARRAY['citizenship_check'], 60, 'active'
  FROM agencies c
  JOIN agencies p ON p.agency_code = 'CIV_REG'
  JOIN services s ON s.provider_agency_id = p.id AND s.service_code = 'verify_nin' AND s.version = 'v1'
 WHERE c.agency_code = 'WELFARE'
ON CONFLICT (consumer_agency_id, service_id) DO NOTHING;

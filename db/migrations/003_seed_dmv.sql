-- Second provider: DMV / driver_status, consumed by WELFARE for benefit_eligibility.
-- rate_limit_per_min is deliberately low (3) so the e2e suite can exercise 429
-- responses with only a handful of requests (and audit_logs rows).
-- Idempotent: safe to re-run against a database that already holds these rows.

INSERT INTO agencies (agency_code, name, role, public_key_pem)
VALUES
    ('DMV', 'Department of Motor Vehicles', 'provider',
     '-----BEGIN PUBLIC KEY-----\nTEST_DMV_PROVIDER_KEY\n-----END PUBLIC KEY-----')
ON CONFLICT (agency_code) DO NOTHING;

INSERT INTO services (provider_agency_id, service_code, version, upstream_url, sensitivity_level, is_active)
SELECT id, 'driver_status', 'v1', 'http://localhost:3000/mock/dmv/driver-status', 'standard', true
  FROM agencies
 WHERE agency_code = 'DMV'
ON CONFLICT (provider_agency_id, service_code, version) DO NOTHING;

INSERT INTO access_policies (consumer_agency_id, service_id, allowed_purposes, rate_limit_per_min, status)
SELECT c.id, s.id, ARRAY['benefit_eligibility'], 3, 'active'
  FROM agencies c
  JOIN agencies p ON p.agency_code = 'DMV'
  JOIN services s ON s.provider_agency_id = p.id AND s.service_code = 'driver_status' AND s.version = 'v1'
 WHERE c.agency_code = 'WELFARE'
ON CONFLICT (consumer_agency_id, service_id) DO NOTHING;

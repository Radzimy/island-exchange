import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

interface CatalogServiceRow {
  agency_code: string;
  name: string;
  service_code: string;
  version: string;
  sensitivity_level: string;
  is_active: boolean;
}

interface PolicyRow {
  consumer_agency_code: string;
  provider_agency_code: string;
  service_code: string;
  version: string;
  allowed_purposes: string[];
  status: string;
  rate_limit_per_min: number;
  valid_from: Date;
  valid_until: Date | null;
}

/** Read-only catalog and policy endpoints. */
export async function catalogRoutes(app: FastifyInstance, opts: { pool: Pool }): Promise<void> {
  const { pool } = opts;

  app.get("/api/v1/catalog/services", async () => {
    const { rows } = await pool.query<CatalogServiceRow>(
      `SELECT p.agency_code, p.name, s.service_code, s.version, s.sensitivity_level, s.is_active
         FROM services s
         JOIN agencies p ON p.id = s.provider_agency_id
        WHERE s.is_active = true
        ORDER BY p.agency_code, s.service_code, s.version`,
    );
    return { services: rows };
  });

  app.get("/api/v1/policies", async () => {
    const { rows } = await pool.query<PolicyRow>(
      `SELECT c.agency_code AS consumer_agency_code,
              p.agency_code AS provider_agency_code,
              s.service_code,
              s.version,
              ap.allowed_purposes,
              ap.status,
              ap.rate_limit_per_min,
              ap.valid_from,
              ap.valid_until
         FROM access_policies ap
         JOIN agencies c ON c.id = ap.consumer_agency_id
         JOIN services s ON s.id = ap.service_id
         JOIN agencies p ON p.id = s.provider_agency_id
        ORDER BY c.agency_code, p.agency_code, s.service_code, s.version`,
    );
    return { policies: rows };
  });
}

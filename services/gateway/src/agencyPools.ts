import { Pool, types, type CustomTypesConfig } from "pg";

// By default pg turns a DATE into a Date at local midnight, which becomes the
// previous day in JSON (UTC) wherever the server runs ahead of UTC. A birth or
// death date has no time zone, so keep it as the stored YYYY-MM-DD text.
const calendarDateTypes: CustomTypesConfig = {
  getTypeParser: (oid, format) =>
    oid === types.builtins.DATE ? (value: string) => value : types.getTypeParser(oid, format),
};

function createAgencyPool(baseUrl: string, dbName: string): Pool {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  return new Pool({ connectionString: parsed.toString(), types: calendarDateTypes });
}

export function createAgencyPools(baseDatabaseUrl: string) {
  return {
    hospital: createAgencyPool(baseDatabaseUrl, "db_hospital_hms"),
    civilRegistry: createAgencyPool(baseDatabaseUrl, "db_civil_registry"),
    nprNid: createAgencyPool(baseDatabaseUrl, "db_npr_nid"),
    immigration: createAgencyPool(baseDatabaseUrl, "db_immigration"),
    islanderStatus: createAgencyPool(baseDatabaseUrl, "db_islander_status"),
    nid: createAgencyPool(baseDatabaseUrl, "db_nid"),
    nib: createAgencyPool(baseDatabaseUrl, "db_nib"),
    nhip: createAgencyPool(baseDatabaseUrl, "db_nhip"),
    portal: createAgencyPool(baseDatabaseUrl, "db_portal"),
  };
}

export type AgencyPools = ReturnType<typeof createAgencyPools>;

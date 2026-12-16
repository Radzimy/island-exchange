SELECT 'CREATE DATABASE db_hospital_hms' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'db_hospital_hms')\gexec
SELECT 'CREATE DATABASE db_civil_registry' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'db_civil_registry')\gexec
SELECT 'CREATE DATABASE db_islander_status' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'db_islander_status')\gexec
SELECT 'CREATE DATABASE db_immigration' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'db_immigration')\gexec
SELECT 'CREATE DATABASE db_npr_nid' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'db_npr_nid')\gexec
SELECT 'CREATE DATABASE db_nhip' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'db_nhip')\gexec
SELECT 'CREATE DATABASE db_nib' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'db_nib')\gexec
SELECT 'CREATE DATABASE db_election' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'db_election')\gexec

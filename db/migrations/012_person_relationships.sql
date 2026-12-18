-- Legal relationships between people, kept in the NPR, and the family relationship an
-- endorsee applies under (docs/agency-databases.md). Needs psql, and 004 and 005 applied
-- first. Idempotent and additive: existing data is kept.
--
-- To apply it to a database that already exists, from the repository root:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U exchange_admin \
--     -d island_exchange < db/migrations/012_person_relationships.sql

-- National Population Registry -----------------------------------------------
\connect db_npr_nid

-- One row per fact, read as "person_uin is the parent / spouse / guardian of related_uin".
-- Son, daughter, husband and wife are worked out from the direction and each person's sex.
CREATE TABLE IF NOT EXISTS person_relationships (
    id                SERIAL PRIMARY KEY,
    relationship_type TEXT NOT NULL CHECK (relationship_type IN ('PARENT_OF', 'SPOUSE_OF', 'GUARDIAN_OF')),
    person_uin        TEXT NOT NULL REFERENCES persons(uin),
    related_uin       TEXT NOT NULL REFERENCES persons(uin),
    -- PARENT_OF: empty when the source did not say which parent.
    parent_role       TEXT CHECK (parent_role IN ('MOTHER', 'FATHER')),
    -- Empty when the source did not say, such as a child who may be born to or adopted by the parent.
    basis             TEXT CHECK (basis IN ('BIRTH', 'ADOPTION', 'MARRIAGE', 'COURT_ORDER')),
    -- Strongest first: a TCI Civil Registry record, a certificate an officer of another
    -- agency checked, or only what an applicant said.
    evidence          TEXT NOT NULL CHECK (evidence IN ('CIVIL_REGISTRY', 'CERTIFICATE', 'DECLARED')),
    start_date        DATE,
    -- Relationships are ended, never deleted.
    end_date          DATE,
    end_reason        TEXT,
    source_agency     TEXT NOT NULL,
    source_ref        TEXT,
    certificate_no    TEXT,
    approved_by       TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (person_uin <> related_uin),
    CHECK (parent_role IS NULL OR relationship_type = 'PARENT_OF'),
    -- A marriage has no direction, so it is always stored the same way round.
    CHECK (relationship_type <> 'SPOUSE_OF' OR person_uin < related_uin),
    CHECK (end_date >= start_date)
);
CREATE UNIQUE INDEX IF NOT EXISTS person_relationships_one_current
    ON person_relationships (person_uin, related_uin, relationship_type) WHERE end_date IS NULL;
CREATE INDEX IF NOT EXISTS person_relationships_related_idx ON person_relationships (related_uin);

-- Parents already on record. Those of a birth the Civil Registry approved came from its
-- certificate; the rest were only declared on an application.
INSERT INTO person_relationships (
    relationship_type, person_uin, related_uin, parent_role, basis, evidence, start_date,
    source_agency, source_ref, certificate_no
)
SELECT 'PARENT_OF', parent.uin, child.uin, given.parent_role,
       CASE WHEN birth.uin IS NOT NULL THEN 'BIRTH' END,
       CASE WHEN birth.uin IS NOT NULL THEN 'CIVIL_REGISTRY' ELSE 'DECLARED' END,
       child.date_of_birth,
       CASE WHEN birth.uin IS NOT NULL THEN 'CIVIL_REGISTRY' ELSE 'NPR' END,
       birth.event_id, birth.certificate_no
  FROM persons child
 CROSS JOIN LATERAL (VALUES ('MOTHER', child.mother_uin), ('FATHER', child.father_uin)) AS given (parent_role, uin)
  JOIN persons parent ON parent.uin = given.uin AND parent.uin <> child.uin
  LEFT JOIN LATERAL (
         SELECT uin, event_id, certificate_no FROM vital_events
          WHERE uin = child.uin AND event_type = 'BIRTH_REGISTERED'
          ORDER BY id LIMIT 1
       ) birth ON TRUE
 WHERE NOT EXISTS (
         SELECT 1 FROM person_relationships r
          WHERE r.relationship_type = 'PARENT_OF' AND r.person_uin = parent.uin AND r.related_uin = child.uin)
ON CONFLICT DO NOTHING;

-- Immigration ----------------------------------------------------------------
\connect db_immigration

-- ENDORSEE: what the applicant is to the sponsor. Empty on applications from before this
-- migration. OTHER, which includes a stepchild, makes no legal relationship in the NPR.
ALTER TABLE permit_applications
    ADD COLUMN IF NOT EXISTS sponsor_relationship TEXT
        CHECK (sponsor_relationship IN ('SPOUSE', 'CHILD', 'OTHER')
               AND (sponsor_relationship IS NULL OR permit_type = 'ENDORSEE'));

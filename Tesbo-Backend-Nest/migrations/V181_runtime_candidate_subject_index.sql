-- Derived lookup acceleration over the existing immutable candidate version owner.
-- This is NOT a verified observation identity, evidence index or completeness receipt.
-- Keep ordinary prose, malformed JSON and over-budget bodies safe for all native writers.
-- Version the extractor: never change its meaning in place beneath a populated index.
CREATE FUNCTION runtime_observation_candidate_subject_v1(payload TEXT) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE STRICT
SET search_path = pg_catalog
AS $$
DECLARE
  parsed JSONB;
  subject TEXT;
BEGIN
  IF octet_length(payload) > 8192 THEN
    RETURN NULL;
  END IF;
  BEGIN
    parsed := payload::jsonb;
  EXCEPTION WHEN data_exception OR program_limit_exceeded THEN
    RETURN NULL;
  END;
  IF jsonb_typeof(parsed) IS DISTINCT FROM 'object'
     OR parsed->>'schemaVersion' IS DISTINCT FROM 'tesbo-runtime-observation-candidate/1'
     OR jsonb_typeof(parsed#>'{observation,subjectId}') IS DISTINCT FROM 'string' THEN
    RETURN NULL;
  END IF;
  subject := parsed#>>'{observation,subjectId}';
  IF subject COLLATE "C" !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' THEN
    RETURN NULL;
  END IF;
  RETURN subject;
END;
$$;

-- The index contains bounded lookup keys and native version identities only.
-- Every returned row still requires the current document/project scope and
-- exact historical snapshot integrity checks in the native observation reader.
CREATE INDEX idx_kb_runtime_subject_versions_v1
ON knowledge_document_versions (
  (snapshot_metadata->>'projectId'),
  (runtime_observation_candidate_subject_v1(content_text) COLLATE "C"),
  id DESC
)
WHERE snapshot_kind='submitted' AND submission_key IS NOT NULL
  AND snapshot_metadata->>'documentType'='ai_memory'
  AND runtime_observation_candidate_subject_v1(content_text) IS NOT NULL;

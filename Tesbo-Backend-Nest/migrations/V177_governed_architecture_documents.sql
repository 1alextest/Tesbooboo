-- Project-shared architecture pilot: reuse the existing KB identity and exact-review owner.
-- No confidential/restricted or external-distribution classification is admitted. Existing
-- project read grants are unchanged; automatic AI context/embedding remain separately closed.
ALTER TABLE knowledge_documents DROP CONSTRAINT knowledge_documents_document_type_check;
ALTER TABLE knowledge_documents ADD CONSTRAINT knowledge_documents_document_type_check
  CHECK (document_type IN ('general','requirement_note','test_data_note','api_note','release_note','ai_memory','skill','user_manual','policy','architecture'));
ALTER TABLE knowledge_documents ADD CONSTRAINT knowledge_architecture_metadata_scope_check
  CHECK (document_type <> 'architecture' OR COALESCE(
    governed_metadata->>'schemaVersion' = 'tesbo-governed-document/1' AND
    governed_metadata->>'audience' = 'internal' AND governed_metadata->>'confidentiality' = 'internal' AND
    governed_metadata->>'distribution' = 'internal' AND governed_metadata->>'subtype' IN ('architecture_description','decision_record','interface_design','data_model','deployment_view','architecture_constraint'), false));

COMMENT ON COLUMN knowledge_documents.governed_metadata IS
  'Typed governance metadata for user_manual, policy and project-shared architecture; existing exact version snapshots own reviewed metadata.';

CREATE OR REPLACE FUNCTION invalidate_changed_knowledge_review() RETURNS trigger AS $$
BEGIN
  IF NEW.document_type = 'architecture' AND OLD.document_type <> 'architecture' THEN
    RAISE EXCEPTION 'Create a new architecture document rather than converting an existing document'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.document_type IN ('ai_memory','requirement_note','user_manual','policy','architecture') AND NEW.document_type <> OLD.document_type THEN
    RAISE EXCEPTION 'A reviewed document cannot bypass review by changing document type'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.document_type IN ('ai_memory','requirement_note','user_manual','policy','architecture') AND
     (ROW(NEW.folder_id, NEW.title, NEW.content_json, NEW.content_html, NEW.content_text,
          NEW.document_type, NEW.source_provider, NEW.source_external_id, NEW.source_url,
          NEW.source_role, NEW.is_read_only, NEW.governed_metadata)
      IS DISTINCT FROM
      ROW(OLD.folder_id, OLD.title, OLD.content_json, OLD.content_html, OLD.content_text,
          OLD.document_type, OLD.source_provider, OLD.source_external_id, OLD.source_url,
          OLD.source_role, OLD.is_read_only, OLD.governed_metadata)) THEN
    NEW.status := 'draft';
    NEW.reviewed_by := NULL;
    NEW.reviewed_at := NULL;
    NEW.reviewed_version_id := NULL;
  END IF;
  IF NEW.status NOT IN ('approved', 'rejected') THEN
    NEW.reviewed_version_id := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

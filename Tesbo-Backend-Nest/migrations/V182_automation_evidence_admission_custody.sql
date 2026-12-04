-- Native automation attachment custody: retain server-verified admission bytes
-- and exact recorded credential provenance in the existing attachment owner.
-- No backfill: old rows are UNKNOWN, and legacy unbound tokens remain unbound.
-- These fields do not certify runtime truth, an external QA attempt/grant, or
-- the object's later bytes. No producer activation or permission change.
ALTER TABLE attachments
  ADD COLUMN automation_admission_sha256 TEXT,
  ADD COLUMN automation_admission_principal_kind TEXT,
  ADD COLUMN automation_admission_user_id UUID,
  ADD COLUMN automation_admission_token_id UUID,
  ADD COLUMN automation_admission_token_project_membership_id UUID,
  ADD COLUMN automation_admission_token_organization_membership_id UUID,
  ADD CONSTRAINT attachments_automation_admission_shape CHECK ((
    (automation_admission_sha256 IS NULL AND automation_admission_principal_kind IS NULL
      AND automation_admission_user_id IS NULL AND automation_admission_token_id IS NULL
      AND automation_admission_token_project_membership_id IS NULL
      AND automation_admission_token_organization_membership_id IS NULL)
    OR
    (automation_admission_sha256 ~ '^[0-9a-f]{64}$'
      AND automation_admission_user_id IS NOT NULL
      AND entity_type='execution' AND project_id IS NOT NULL AND entity_id IS NOT NULL
      AND storage_path IS NOT NULL AND file_size > 0
      AND (
        (automation_admission_principal_kind='human_session' AND automation_admission_token_id IS NULL
          AND automation_admission_token_project_membership_id IS NULL
          AND automation_admission_token_organization_membership_id IS NULL)
        OR
        (automation_admission_principal_kind='api_token' AND automation_admission_token_id IS NOT NULL
          AND ((automation_admission_token_project_membership_id IS NULL) =
               (automation_admission_token_organization_membership_id IS NULL)))
      ))
  ) IS TRUE);

-- No FK to revocable/deletable credentials, users or membership generations:
-- an authorized historical admission must survive their later disappearance.
-- Preserve normal attachment soft/hard deletion lifecycle; do not create a
-- second retention owner or allow a later metadata update to certify old bytes.
CREATE FUNCTION preserve_automation_attachment_admission() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.automation_admission_sha256, NEW.automation_admission_principal_kind,
         NEW.automation_admission_user_id, NEW.automation_admission_token_id,
         NEW.automation_admission_token_project_membership_id,
         NEW.automation_admission_token_organization_membership_id)
     IS DISTINCT FROM
     ROW(OLD.automation_admission_sha256, OLD.automation_admission_principal_kind,
         OLD.automation_admission_user_id, OLD.automation_admission_token_id,
         OLD.automation_admission_token_project_membership_id,
         OLD.automation_admission_token_organization_membership_id)
     OR (OLD.automation_admission_sha256 IS NOT NULL AND
        ROW(NEW.id, NEW.project_id, NEW.entity_type, NEW.entity_id, NEW.storage_path, NEW.file_size, NEW.evidence_kind)
        IS DISTINCT FROM
        ROW(OLD.id, OLD.project_id, OLD.entity_type, OLD.entity_id, OLD.storage_path, OLD.file_size, OLD.evidence_kind)) THEN
    RAISE EXCEPTION 'Automation evidence admission and its native object binding are immutable'
      USING ERRCODE='23514', CONSTRAINT='attachments_automation_admission_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER attachments_automation_admission_immutable
BEFORE UPDATE ON attachments FOR EACH ROW
EXECUTE FUNCTION preserve_automation_attachment_admission();

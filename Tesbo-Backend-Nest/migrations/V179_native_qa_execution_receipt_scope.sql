-- Gate A: bind existing immutable execution receipt references to one scope.
-- This is relational integrity, NOT command authorization or effect evidence.
-- Keep nullable command references and V168's closed external producer intact.
-- A historical receipt retains its identity after a grant expires or is revoked.
-- Do not backfill, repair, or silently discard mismatched historical receipts.

CREATE FUNCTION native_qa_execution_receipt_scope_matches(
  p_project_id UUID, p_attempt_id UUID, p_assignment_id UUID
) RETURNS BOOLEAN LANGUAGE sql AS $$
  WITH exact_attempt AS (
    SELECT assignment_id, task_id, installation_id, prompt_revision, prompt_digest
      FROM native_qa_attempts WHERE id = p_attempt_id
  ), scoped_assignment AS (
    SELECT a.id, a.task_id, a.installation_id, a.prompt_revision, a.prompt_digest
      FROM native_qa_assignments a
      JOIN agent_installation_project_grants g ON g.id = a.grant_id
     WHERE a.id = COALESCE(p_assignment_id, (SELECT assignment_id FROM exact_attempt))
       AND a.project_id = p_project_id
       AND g.project_id = a.project_id
       AND g.installation_id = a.installation_id
  )
  SELECT p_project_id IS NOT NULL AND (
    (p_attempt_id IS NULL AND p_assignment_id IS NULL)
    OR EXISTS (
      SELECT 1 FROM scoped_assignment a
       WHERE p_attempt_id IS NULL OR EXISTS (
         SELECT 1 FROM exact_attempt t
          WHERE t.assignment_id = a.id AND t.task_id = a.task_id
            AND t.installation_id = a.installation_id
            AND t.prompt_revision = a.prompt_revision
            AND t.prompt_digest = a.prompt_digest
       )
    )
  );
$$;

-- The migrator executes this in one transaction. Exclude concurrent inserts
-- across the retained-row audit and trigger installation. An existing mismatch
-- stops migration for accountable investigation; immutable history is not edited.
LOCK TABLE native_qa_execution_receipts IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM native_qa_execution_receipts r
     WHERE NOT native_qa_execution_receipt_scope_matches(r.project_id,r.attempt_id,r.assignment_id)
  ) THEN
    RAISE EXCEPTION 'Existing native execution receipt has inconsistent reference scope'
      USING ERRCODE='23514', CONSTRAINT='native_qa_execution_receipts_reference_scope';
  END IF;
END;
$$;

CREATE FUNCTION assert_native_qa_execution_receipt_scope() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT native_qa_execution_receipt_scope_matches(NEW.project_id,NEW.attempt_id,NEW.assignment_id) THEN
    RAISE EXCEPTION 'Native execution receipt references must share one project and assignment scope'
      USING ERRCODE='23514', CONSTRAINT='native_qa_execution_receipts_reference_scope';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER native_qa_execution_receipts_assert_scope
  BEFORE INSERT ON native_qa_execution_receipts
  FOR EACH ROW EXECUTE FUNCTION assert_native_qa_execution_receipt_scope();

COMMENT ON FUNCTION native_qa_execution_receipt_scope_matches(UUID,UUID,UUID) IS
  'Checks exact structural reference scope only; does not prove command authority, grant freshness, evidence custody or target execution. Unbound receipts remain structurally allowed, not authenticated.';

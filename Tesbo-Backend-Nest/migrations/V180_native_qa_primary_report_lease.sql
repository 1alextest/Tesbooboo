-- Gate A: primary report lifecycle requires a live attempt lease at both
-- native transition boundaries. Preserve V175 and all historical rows.
-- This is a database guard, not authenticated command admission: the future
-- command must still serialize and revalidate exact grant/attempt authority,
-- bind evidence and finalize atomically. No producer or privilege change.
-- Historical recovery is a separate authorization path, not stale primary finalization.

CREATE OR REPLACE FUNCTION preserve_native_attempt() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.task_id IS DISTINCT FROM OLD.task_id
     OR NEW.assignment_id IS DISTINCT FROM OLD.assignment_id
     OR NEW.installation_id IS DISTINCT FROM OLD.installation_id
     OR NEW.fence IS DISTINCT FROM OLD.fence
     OR NEW.lease_hash IS DISTINCT FROM OLD.lease_hash
     OR NEW.prompt_revision IS DISTINCT FROM OLD.prompt_revision
     OR NEW.prompt_digest IS DISTINCT FROM OLD.prompt_digest
     OR NEW.expected_task_revision IS DISTINCT FROM OLD.expected_task_revision
     OR NEW.claimed_at IS DISTINCT FROM OLD.claimed_at THEN
    RAISE EXCEPTION 'Attempt identity, fence, lease and prompt basis are immutable'
      USING ERRCODE='23514', CONSTRAINT='native_qa_attempts_identity_immutable';
  END IF;

  IF OLD.state IN ('reported','expired','cancelled','superseded') THEN
    RAISE EXCEPTION 'Terminal or expired attempt cannot regain authority'
      USING ERRCODE='23514', CONSTRAINT='native_qa_attempts_terminal';
  END IF;
  -- An attempt whose lease has already elapsed cannot renew or report.
  -- clock_timestamp(), not now(): now() is transaction start, so a long-running
  -- transaction would never observe an elapsed lease.
  IF OLD.lease_expires_at <= clock_timestamp() AND NEW.state IN ('claimed','in_progress','reported') THEN
    RAISE EXCEPTION 'Expired attempt cannot renew or report'
      USING ERRCODE='23514', CONSTRAINT='native_qa_attempts_lease_expired';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
       (OLD.state = 'claimed' AND NEW.state IN ('in_progress','reported','expired','cancelled','superseded'))
    OR (OLD.state = 'in_progress' AND NEW.state IN ('reported','expired','cancelled','superseded'))
  ) THEN
    RAISE EXCEPTION 'Illegal attempt transition'
      USING ERRCODE='23514', CONSTRAINT='native_qa_attempts_transition';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION bump_native_external_work_revision() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  legal_transition BOOLEAN;
  latest_attempt_state TEXT;
  latest_attempt_lease_expires_at TIMESTAMPTZ;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF COALESCE(NEW.task_kind, native_qa_task_kind_for_provider(NEW.provider)) = 'external_qa_work' THEN
      IF NEW.external_work_state IS DISTINCT FROM 'DRAFT'
         OR NEW.external_work_revision IS DISTINCT FROM 0
         OR NEW.external_prompt_revision IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'External work must start DRAFT at revision 0 with prompt revision 1'
          USING ERRCODE='23514', CONSTRAINT='native_qa_external_work_initial_state';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.task_kind <> 'external_qa_work' THEN
    RETURN NEW;
  END IF;

  IF OLD.external_work_state IN ('CLOSED','CANCELLED')
     AND NEW.external_work_state IS DISTINCT FROM OLD.external_work_state THEN
    RAISE EXCEPTION 'Terminal external work state cannot change'
      USING ERRCODE='23514', CONSTRAINT='native_qa_external_work_terminal';
  END IF;

  SELECT state, lease_expires_at INTO latest_attempt_state, latest_attempt_lease_expires_at FROM native_qa_attempts
   WHERE task_id = OLD.id ORDER BY fence DESC LIMIT 1;

  IF NEW.external_work_state IS DISTINCT FROM OLD.external_work_state THEN
    legal_transition := CASE OLD.external_work_state
      WHEN 'DRAFT' THEN NEW.external_work_state IN ('READY','REPORTED','CANCELLED')
      WHEN 'READY' THEN NEW.external_work_state IN ('ASSIGNED','REPORTED','NEEDS_CLARIFICATION','CANCELLED')
      WHEN 'ASSIGNED' THEN NEW.external_work_state IN ('CLAIMED','REPORTED','NEEDS_CLARIFICATION','CANCELLED')
      WHEN 'CLAIMED' THEN NEW.external_work_state IN ('IN_PROGRESS','REPORTED','ASSIGNED','NEEDS_CLARIFICATION','CANCELLED')
      WHEN 'IN_PROGRESS' THEN NEW.external_work_state IN ('REPORTED','ASSIGNED','NEEDS_CLARIFICATION','CANCELLED')
      WHEN 'REPORTED' THEN NEW.external_work_state IN ('UNDER_ANALYSIS','CANCELLED')
      WHEN 'UNDER_ANALYSIS' THEN NEW.external_work_state IN ('CLOSED','CANCELLED')
      WHEN 'NEEDS_CLARIFICATION' THEN NEW.external_work_state IN ('ASSIGNED','CANCELLED')
      ELSE FALSE
    END;
    IF NOT legal_transition THEN
      RAISE EXCEPTION 'External work state cannot move from % to %', OLD.external_work_state, NEW.external_work_state
        USING ERRCODE='23514', CONSTRAINT='native_qa_external_work_transition';
    END IF;

    IF NEW.external_work_state = 'REPORTED' THEN
      IF OLD.external_work_state IN ('DRAFT','READY','ASSIGNED')
         AND latest_attempt_state IN ('claimed','in_progress') THEN
        RAISE EXCEPTION 'Manual primary finalization is blocked by an active attempt'
          USING ERRCODE='23514', CONSTRAINT='native_qa_external_manual_blocked';
      END IF;
      IF OLD.external_work_state IN ('CLAIMED','IN_PROGRESS')
         AND (latest_attempt_state IS NULL OR latest_attempt_state NOT IN ('claimed','in_progress','reported')) THEN
        RAISE EXCEPTION 'Executor finalization requires a current attempt'
          USING ERRCODE='23514', CONSTRAINT='native_qa_external_report_requires_attempt';
      END IF;
      IF OLD.external_work_state IN ('CLAIMED','IN_PROGRESS')
         AND (latest_attempt_lease_expires_at IS NULL OR latest_attempt_lease_expires_at <= clock_timestamp()) THEN
        RAISE EXCEPTION 'Executor finalization requires an unexpired attempt lease'
          USING ERRCODE='23514', CONSTRAINT='native_qa_external_report_lease_expired';
      END IF;
    END IF;
  END IF;

  IF NEW.external_prompt_revision IS DISTINCT FROM OLD.external_prompt_revision
     OR NEW.external_prompt_digest IS DISTINCT FROM OLD.external_prompt_digest THEN
    IF OLD.external_work_state NOT IN ('DRAFT','READY','NEEDS_CLARIFICATION')
       OR NEW.external_work_state NOT IN ('DRAFT','READY','NEEDS_CLARIFICATION') THEN
      RAISE EXCEPTION 'Reviewed external prompt is immutable from assignment onward'
        USING ERRCODE='23514', CONSTRAINT='native_qa_external_prompt_immutable';
    END IF;
  END IF;

  IF NEW.external_work_state IS DISTINCT FROM OLD.external_work_state
     OR NEW.external_prompt_revision IS DISTINCT FROM OLD.external_prompt_revision
     OR NEW.external_prompt_digest IS DISTINCT FROM OLD.external_prompt_digest THEN
    IF NEW.external_work_revision IS DISTINCT FROM OLD.external_work_revision + 1 THEN
      RAISE EXCEPTION 'External work revision must present the exact expected next revision'
        USING ERRCODE='23514', CONSTRAINT='native_qa_external_work_revision_stale';
    END IF;
  ELSIF NEW.external_work_revision IS DISTINCT FROM OLD.external_work_revision THEN
    RAISE EXCEPTION 'External work revision advances only with a governed work change'
      USING ERRCODE='23514', CONSTRAINT='native_qa_external_work_revision_advance';
  END IF;

  RETURN NEW;
END;
$$;

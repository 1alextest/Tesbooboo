-- T-455 / FR-118: preserve current binding occurrence independently of equal
-- configuration values. Existing rows receive a CURRENT generation only;
-- never retrofit a generation to a historical graph capture or receipt.
ALTER TABLE project_source_bindings
  ADD COLUMN binding_generation UUID NOT NULL DEFAULT gen_random_uuid();

CREATE FUNCTION rotate_project_source_binding_generation() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Do not admit a caller-selected generation.
    NEW.binding_generation := gen_random_uuid();
    RETURN NEW;
  END IF;
  IF NEW.binding_generation IS DISTINCT FROM OLD.binding_generation THEN
    RAISE EXCEPTION 'Source binding generation is server-owned'
      USING ERRCODE='23514', CONSTRAINT='project_source_binding_generation_owned';
  END IF;
  IF ROW(NEW.project_id, NEW.repository_id, NEW.checkout_key, NEW.ref_name,
         NEW.selection_prefixes, NEW.enabled)
     IS DISTINCT FROM
     ROW(OLD.project_id, OLD.repository_id, OLD.checkout_key, OLD.ref_name,
         OLD.selection_prefixes, OLD.enabled) THEN
    NEW.binding_generation := gen_random_uuid();
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER project_source_binding_generation_owned
BEFORE INSERT OR UPDATE ON project_source_bindings
FOR EACH ROW EXECUTE FUNCTION rotate_project_source_binding_generation();

COMMENT ON COLUMN project_source_bindings.binding_generation IS
  'Server-owned current configuration occurrence; unchanged settings replay preserves generation, changed or recreated binding receives a new generation. Historical capture provenance is not backfilled.';

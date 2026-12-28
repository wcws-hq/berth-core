CREATE FUNCTION wcws_audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'audit_log is append-only (% rejected)', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$;--> statement-breakpoint
CREATE TRIGGER audit_log_no_update_delete BEFORE UPDATE OR DELETE ON "audit_log" FOR EACH ROW EXECUTE FUNCTION wcws_audit_log_append_only();--> statement-breakpoint
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON "audit_log" FOR EACH STATEMENT EXECUTE FUNCTION wcws_audit_log_append_only();--> statement-breakpoint
CREATE FUNCTION wcws_service_revision_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.id IS DISTINCT FROM OLD.id
		OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
		OR NEW.service_id IS DISTINCT FROM OLD.service_id
		OR NEW.number IS DISTINCT FROM OLD.number
		OR NEW.spec IS DISTINCT FROM OLD.spec
		OR NEW.spec_hash IS DISTINCT FROM OLD.spec_hash
		OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
		RAISE EXCEPTION 'service_revision snapshots are immutable' USING ERRCODE = 'restrict_violation';
	END IF;
	IF OLD.image IS NOT NULL AND NEW.image IS DISTINCT FROM OLD.image THEN
		RAISE EXCEPTION 'service_revision.image is set once' USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER service_revision_immutable BEFORE UPDATE ON "service_revision" FOR EACH ROW EXECUTE FUNCTION wcws_service_revision_immutable();

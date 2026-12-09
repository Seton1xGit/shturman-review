ALTER TABLE campaign_financial_plans ADD CONSTRAINT campaign_financial_plan_execution_owner UNIQUE(id,owner_id,publication_id);
ALTER TABLE campaign_executions ADD COLUMN mode text NOT NULL DEFAULT 'technical';
ALTER TABLE campaign_executions ADD COLUMN financial_plan_id uuid;
ALTER TABLE campaign_executions ADD CONSTRAINT campaign_execution_mode CHECK(
  (mode='technical' AND financial_plan_id IS NULL) OR
  (mode='financial_drafts' AND financial_plan_id IS NOT NULL)
);
ALTER TABLE campaign_executions ADD CONSTRAINT campaign_execution_financial_owner
  FOREIGN KEY(financial_plan_id,owner_id,publication_id) REFERENCES campaign_financial_plans(id,owner_id,publication_id);

CREATE OR REPLACE FUNCTION keep_campaign_execution_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.owner_id,NEW.publication_id,NEW.operation_id,NEW.source_hash,NEW.connection_id,NEW.connection_version,NEW.request_hash,NEW.created_at,NEW.mode,NEW.financial_plan_id)
    IS DISTINCT FROM ROW(OLD.id,OLD.owner_id,OLD.publication_id,OLD.operation_id,OLD.source_hash,OLD.connection_id,OLD.connection_version,OLD.request_hash,OLD.created_at,OLD.mode,OLD.financial_plan_id)
    OR (OLD.cancel_requested AND NOT NEW.cancel_requested) OR (NOT OLD.active AND NEW.active) THEN
    RAISE EXCEPTION 'Execution identity is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION validate_financial_draft_execution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mode='financial_drafts' THEN
    PERFORM 1 FROM campaign_financial_plans f
      JOIN budget_reservations r ON r.id=f.reservation_id AND r.plan_id=f.plan_id
      JOIN budget_plans p ON p.id=f.plan_id AND p.owner_id=f.owner_id
      WHERE f.id=NEW.financial_plan_id AND f.owner_id=NEW.owner_id AND f.publication_id=NEW.publication_id
        AND f.connection_id=NEW.connection_id AND f.connection_version=NEW.connection_version
        AND f.cancelled_at IS NULL AND r.released_at IS NULL AND r.amount_kopecks=f.reserved_kopecks
        AND p.limit_kopecks=f.reserved_kopecks AND p.reserved_kopecks>=f.reserved_kopecks;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Draft execution requires its own active financial reservation' USING ERRCODE='23503';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER campaign_execution_financial_reservation BEFORE INSERT ON campaign_executions
  FOR EACH ROW EXECUTE FUNCTION validate_financial_draft_execution();

CREATE FUNCTION limit_financial_draft_steps() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM campaign_executions WHERE id=NEW.execution_id AND mode='financial_drafts') THEN
    IF NEW.kind NOT IN ('create_campaign','create_draft_group','configure_autotargeting','create_draft_ad') THEN
      RAISE EXCEPTION 'Financial draft execution cannot moderate, enable, or suspend advertising' USING ERRCODE='23514';
    END IF;
    IF NEW.state='verified' AND NEW.kind='create_campaign'
      AND (NEW.verification @> '{"state":"OFF","status":"DRAFT","matchesRequest":true}'::jsonb) IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Draft campaign requires OFF and DRAFT evidence' USING ERRCODE='23514';
    END IF;
    IF NEW.state='verified' AND NEW.kind IN ('create_draft_group','create_draft_ad')
      AND (NEW.verification @> '{"status":"DRAFT","matchesRequest":true}'::jsonb) IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Draft content requires DRAFT evidence' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER campaign_financial_draft_steps BEFORE INSERT OR UPDATE ON campaign_execution_steps
  FOR EACH ROW EXECUTE FUNCTION limit_financial_draft_steps();

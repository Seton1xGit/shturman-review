ALTER TABLE jobs DROP CONSTRAINT jobs_kind_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_kind_check CHECK(kind IN ('budget_review','campaign_prepare'));
ALTER TABLE jobs ADD CONSTRAINT jobs_preparation_owner UNIQUE(id,owner_id,kind);
ALTER TABLE campaign_executions ADD CONSTRAINT campaign_execution_preparation_identity UNIQUE(id,owner_id,publication_id,financial_plan_id);

CREATE TABLE campaign_preparations (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  plan_id uuid NOT NULL,
  business_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  draft_revision integer NOT NULL CHECK(draft_revision>0),
  operation_id uuid NOT NULL,
  source_hash text NOT NULL CHECK(source_hash ~ '^[0-9a-f]{64}$'),
  publication_operation_id uuid NOT NULL,
  financial_operation_id uuid NOT NULL,
  execution_operation_id uuid NOT NULL,
  job_id uuid NOT NULL UNIQUE,
  job_kind text NOT NULL DEFAULT 'campaign_prepare' CHECK(job_kind='campaign_prepare'),
  generation integer NOT NULL DEFAULT 1 CHECK(generation>0),
  publication_id uuid,
  financial_plan_id uuid,
  execution_id uuid,
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','checking','preparing','drafts_ready','attention','stale','cancelled')),
  reason text CHECK(length(reason) BETWEEN 1 AND 500),
  active boolean NOT NULL DEFAULT true,
  cancel_requested boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(owner_id,operation_id),
  FOREIGN KEY(plan_id,owner_id,business_id) REFERENCES budget_plans(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(draft_id,plan_id,business_id,owner_id) REFERENCES campaign_drafts(id,plan_id,business_id,owner_id) ON DELETE CASCADE,
  FOREIGN KEY(job_id,owner_id,job_kind) REFERENCES jobs(id,owner_id,kind),
  FOREIGN KEY(publication_id,owner_id,plan_id,business_id) REFERENCES campaign_publications(id,owner_id,plan_id,business_id),
  FOREIGN KEY(financial_plan_id,owner_id,publication_id) REFERENCES campaign_financial_plans(id,owner_id,publication_id),
  FOREIGN KEY(execution_id,owner_id,publication_id,financial_plan_id) REFERENCES campaign_executions(id,owner_id,publication_id,financial_plan_id),
  CHECK(financial_plan_id IS NULL OR publication_id IS NOT NULL),
  CHECK(execution_id IS NULL OR financial_plan_id IS NOT NULL),
  CHECK(active=(NOT cancel_requested)),
  CHECK((state='cancelled')=cancel_requested),
  CHECK((state='drafts_ready')=(verified_at IS NOT NULL))
);
CREATE UNIQUE INDEX campaign_preparations_active_plan ON campaign_preparations(plan_id) WHERE active;
CREATE INDEX campaign_preparations_owner ON campaign_preparations(owner_id,created_at DESC);

CREATE FUNCTION protect_campaign_preparation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF ROW(NEW.id,NEW.owner_id,NEW.plan_id,NEW.business_id,NEW.draft_id,NEW.draft_revision,NEW.operation_id,NEW.source_hash,
      NEW.publication_operation_id,NEW.financial_operation_id,NEW.execution_operation_id,NEW.job_kind,NEW.created_at)
      IS DISTINCT FROM ROW(OLD.id,OLD.owner_id,OLD.plan_id,OLD.business_id,OLD.draft_id,OLD.draft_revision,OLD.operation_id,OLD.source_hash,
      OLD.publication_operation_id,OLD.financial_operation_id,OLD.execution_operation_id,OLD.job_kind,OLD.created_at)
      OR (OLD.cancel_requested AND NOT NEW.cancel_requested)
      OR (OLD.publication_id IS NOT NULL AND NEW.publication_id IS DISTINCT FROM OLD.publication_id)
      OR (OLD.financial_plan_id IS NOT NULL AND NEW.financial_plan_id IS DISTINCT FROM OLD.financial_plan_id)
      OR (OLD.execution_id IS NOT NULL AND NEW.execution_id IS DISTINCT FROM OLD.execution_id) THEN
      RAISE EXCEPTION 'Preparation source and bound stages are immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.job_id IS DISTINCT FROM OLD.job_id THEN
      IF OLD.cancel_requested OR NEW.generation<>OLD.generation+1 THEN
        RAISE EXCEPTION 'Invalid preparation retry' USING ERRCODE='23514';
      END IF;
      PERFORM 1 FROM jobs WHERE id=OLD.job_id AND owner_id=OLD.owner_id AND state IN ('succeeded','failed') FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Previous preparation job is not terminal' USING ERRCODE='23514'; END IF;
    ELSIF NEW.generation<>OLD.generation THEN
      RAISE EXCEPTION 'Preparation generation requires a new job' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.generation<>1 THEN
    RAISE EXCEPTION 'Preparation starts with its first job' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM jobs WHERE id=NEW.job_id AND owner_id=NEW.owner_id AND kind='campaign_prepare'
    AND payload=jsonb_build_object('preparationId',NEW.id) FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Preparation job identity mismatch' USING ERRCODE='23503'; END IF;
  IF NEW.publication_id IS NOT NULL THEN
    PERFORM 1 FROM campaign_publications WHERE id=NEW.publication_id AND owner_id=NEW.owner_id
      AND draft_id=NEW.draft_id AND draft_revision=NEW.draft_revision AND operation_id=NEW.publication_operation_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Preparation publication mismatch' USING ERRCODE='23503'; END IF;
  END IF;
  IF NEW.financial_plan_id IS NOT NULL THEN
    PERFORM 1 FROM campaign_financial_plans WHERE id=NEW.financial_plan_id AND owner_id=NEW.owner_id AND operation_id=NEW.financial_operation_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Preparation financial operation mismatch' USING ERRCODE='23503'; END IF;
  END IF;
  IF NEW.execution_id IS NOT NULL THEN
    PERFORM 1 FROM campaign_executions WHERE id=NEW.execution_id AND owner_id=NEW.owner_id AND operation_id=NEW.execution_operation_id AND mode='financial_drafts';
    IF NOT FOUND THEN RAISE EXCEPTION 'Preparation execution mismatch' USING ERRCODE='23503'; END IF;
  END IF;
  NEW.updated_at=clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER campaign_preparation_identity BEFORE INSERT OR UPDATE ON campaign_preparations
  FOR EACH ROW EXECUTE FUNCTION protect_campaign_preparation();

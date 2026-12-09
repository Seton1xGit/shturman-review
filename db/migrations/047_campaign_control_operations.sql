CREATE TABLE campaign_control_operations (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  publication_id uuid NOT NULL,
  financial_plan_id uuid NOT NULL,
  execution_id uuid NOT NULL,
  campaign_id bigint NOT NULL CHECK(campaign_id BETWEEN 1 AND 9007199254740991),
  operation_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('moderate','launch','increase','restore','stop')),
  restore_of uuid,
  launch_after uuid UNIQUE,
  followup_operation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
  connection_id uuid NOT NULL,
  connection_version uuid NOT NULL,
  client_id text NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
  specification jsonb NOT NULL CHECK(jsonb_typeof(specification)='object'),
  explanation text NOT NULL CHECK(length(explanation) BETWEEN 1 AND 2000),
  state text NOT NULL DEFAULT 'prepared' CHECK(state IN ('prepared','dispatch_possible','unknown','pending','verified','rejected','cancelled','stale')),
  dispatch_id uuid UNIQUE,
  dispatch_until timestamptz,
  transmitted_at timestamptz,
  admission jsonb CHECK(admission IS NULL OR jsonb_typeof(admission)='object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_check_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  blocked_reason text CHECK(blocked_reason IN ('awaiting_financial_admission','source_changed','provider_unavailable','expired','period_not_started')),
  UNIQUE(owner_id,operation_id),
  UNIQUE(id,owner_id,business_id),
  FOREIGN KEY(plan_id,owner_id,business_id) REFERENCES budget_plans(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(publication_id,owner_id,plan_id,business_id) REFERENCES campaign_publications(id,owner_id,plan_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(financial_plan_id,owner_id,publication_id) REFERENCES campaign_financial_plans(id,owner_id,publication_id) ON DELETE CASCADE,
  FOREIGN KEY(execution_id,owner_id,publication_id,financial_plan_id) REFERENCES campaign_executions(id,owner_id,publication_id,financial_plan_id) ON DELETE CASCADE,
  FOREIGN KEY(restore_of,owner_id,business_id) REFERENCES campaign_control_operations(id,owner_id,business_id),
  FOREIGN KEY(launch_after,owner_id,business_id) REFERENCES campaign_control_operations(id,owner_id,business_id),
  CHECK(launch_after IS NULL OR kind='launch'),
  CHECK((kind<>'restore' OR restore_of IS NOT NULL) AND (restore_of IS NULL OR kind IN ('restore','launch'))),
  CHECK((dispatch_id IS NULL)=(dispatch_until IS NULL)),
  CHECK(transmitted_at IS NULL OR dispatch_id IS NOT NULL),
  CHECK(dispatch_id IS NULL OR admission IS NOT NULL),
  CHECK(state NOT IN ('dispatch_possible','unknown','pending') OR dispatch_id IS NOT NULL),
  CHECK(specification ?& ARRAY['operationId','campaignId','kind','requestHash','before','after','createdAt','expiresAt']
    AND jsonb_typeof(specification->'before')='object' AND jsonb_typeof(specification->'after')='object'
    AND specification->>'operationId'=operation_id::text AND specification->>'campaignId'=campaign_id::text
    AND specification->>'kind'=kind AND specification->>'requestHash'=request_hash)
);
CREATE UNIQUE INDEX campaign_control_one_unresolved ON campaign_control_operations(execution_id,campaign_id)
  WHERE state IN ('prepared','dispatch_possible','unknown','pending');
CREATE INDEX campaign_control_owner_history ON campaign_control_operations(owner_id,created_at DESC);

CREATE TABLE campaign_control_receipts (
  id uuid PRIMARY KEY,
  operation_id uuid NOT NULL REFERENCES campaign_control_operations(id) ON DELETE CASCADE,
  outcome text NOT NULL CHECK(outcome IN ('verified','pending','unknown','rejected','changed')),
  evidence jsonb NOT NULL CHECK(jsonb_typeof(evidence)='object'),
  evidence_hash text NOT NULL CHECK(evidence_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(operation_id,evidence_hash)
);

CREATE FUNCTION protect_campaign_control_operation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW)-ARRAY['state','dispatch_id','dispatch_until','transmitted_at','admission','updated_at','next_check_at','blocked_reason'])
      IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','dispatch_id','dispatch_until','transmitted_at','admission','updated_at','next_check_at','blocked_reason'])
    OR (OLD.dispatch_id IS NOT NULL AND ROW(NEW.dispatch_id,NEW.dispatch_until,NEW.admission)
      IS DISTINCT FROM ROW(OLD.dispatch_id,OLD.dispatch_until,OLD.admission))
    OR (OLD.transmitted_at IS NOT NULL AND NEW.transmitted_at IS DISTINCT FROM OLD.transmitted_at)
    OR (OLD.state IN ('verified','rejected','cancelled','stale') AND NEW.state IS DISTINCT FROM OLD.state)
    OR (OLD.state<>'prepared' AND NEW.state='prepared') THEN
    RAISE EXCEPTION 'A control request or dispatched permission cannot be rewritten or repeated' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER campaign_control_operation_identity BEFORE UPDATE ON campaign_control_operations
  FOR EACH ROW EXECUTE FUNCTION protect_campaign_control_operation();

CREATE FUNCTION protect_campaign_control_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Provider receipts are append only' USING ERRCODE='23514';
END $$;
CREATE TRIGGER campaign_control_receipt_immutable BEFORE UPDATE ON campaign_control_receipts
  FOR EACH ROW EXECUTE FUNCTION protect_campaign_control_receipt();

CREATE TABLE optimization_reports (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  execution_id uuid NOT NULL,
  campaign_id bigint NOT NULL CHECK(campaign_id BETWEEN 1 AND 9007199254740991),
  purpose text NOT NULL CHECK(purpose IN ('cohort','total')),
  source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
  request jsonb NOT NULL CHECK(jsonb_typeof(request)='object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','ready','failed','stale')),
  next_check_at timestamptz,
  lease_id uuid,
  lease_until timestamptz,
  snapshot jsonb CHECK(snapshot IS NULL OR jsonb_typeof(snapshot)='object'),
  reason text CHECK(reason IN ('provider_error','expired','source_changed')),
  UNIQUE(id,owner_id,business_id),
  FOREIGN KEY(plan_id,owner_id,business_id) REFERENCES budget_plans(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(execution_id) REFERENCES campaign_executions(id) ON DELETE CASCADE,
  CHECK(request ?& ARRAY['version','cycleId','request','params','transport'] AND request->>'version'='1' AND request->>'cycleId'=id::text
    AND jsonb_typeof(request->'request')='object' AND jsonb_typeof(request->'params')='object' AND jsonb_typeof(request->'transport')='object'),
  CHECK(deadline_at>created_at AND deadline_at<=created_at+interval '5 minutes'),
  CHECK((lease_id IS NULL)=(lease_until IS NULL)),
  CHECK((state='pending')=(next_check_at IS NOT NULL)),
  CHECK((state='ready')=(snapshot IS NOT NULL)),
  CHECK(state='pending' OR lease_id IS NULL)
);
CREATE UNIQUE INDEX optimization_report_one_pending ON optimization_reports(owner_id,execution_id,campaign_id,purpose,source_hash) WHERE state='pending';
CREATE INDEX optimization_report_due ON optimization_reports(next_check_at,id) WHERE state='pending';
CREATE FUNCTION guard_optimization_report() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Optimization report history cannot be deleted' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS(SELECT 1 FROM campaign_executions e JOIN campaign_financial_plans f ON f.id=e.financial_plan_id
      JOIN campaign_execution_steps s ON s.execution_id=e.id AND s.kind='create_campaign' AND s.state='verified'
      WHERE e.id=NEW.execution_id AND e.owner_id=NEW.owner_id AND f.plan_id=NEW.plan_id
        AND f.business_id=NEW.business_id AND s.provider_id=NEW.campaign_id AND NOT s.observations_pending)
      OR NEW.state<>'pending' OR NEW.lease_id IS NOT NULL OR NEW.snapshot IS NOT NULL THEN
      RAISE EXCEPTION 'Optimization report requires its exact owned verified campaign' USING ERRCODE='23514';
    END IF;
  ELSIF (to_jsonb(NEW)-ARRAY['state','next_check_at','lease_id','lease_until','snapshot','reason']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['state','next_check_at','lease_id','lease_until','snapshot','reason']) OR OLD.state<>'pending' THEN
    RAISE EXCEPTION 'Optimization report identity or completed result cannot change' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER optimization_report_guard BEFORE INSERT OR UPDATE OR DELETE ON optimization_reports FOR EACH ROW EXECUTE FUNCTION guard_optimization_report();

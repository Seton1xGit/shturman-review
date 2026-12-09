CREATE TABLE optimization_snapshots (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  execution_id uuid NOT NULL,
  campaign_id bigint NOT NULL CHECK(campaign_id BETWEEN 1 AND 9007199254740991),
  source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
  state text NOT NULL CHECK(state IN ('ready','waiting','attention')),
  body jsonb NOT NULL CHECK(jsonb_typeof(body)='object' AND octet_length(body::text)<=1048576),
  provenance jsonb NOT NULL CHECK(jsonb_typeof(provenance)='object' AND octet_length(provenance::text)<=1048576),
  total_report_id uuid,
  cohort_report_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,owner_id,business_id,plan_id,execution_id,campaign_id),
  FOREIGN KEY(plan_id,owner_id,business_id) REFERENCES budget_plans(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(execution_id) REFERENCES campaign_executions(id) ON DELETE CASCADE,
  FOREIGN KEY(total_report_id,owner_id,business_id) REFERENCES optimization_reports(id,owner_id,business_id),
  FOREIGN KEY(cohort_report_id,owner_id,business_id) REFERENCES optimization_reports(id,owner_id,business_id)
);
CREATE TABLE optimization_decisions (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  execution_id uuid NOT NULL,
  campaign_id bigint NOT NULL,
  snapshot_id uuid NOT NULL UNIQUE,
  decision_key text NOT NULL CHECK(decision_key ~ '^[a-f0-9]{64}$'),
  kind text NOT NULL CHECK(kind IN ('wait','attention','pause_budget','pause_trial','pause_inefficient','increase','experiment')),
  reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 100),
  explanation text NOT NULL CHECK(length(explanation) BETWEEN 1 AND 2000),
  proposal jsonb NOT NULL CHECK(jsonb_typeof(proposal)='object'),
  proposed_net_limit_micros bigint CHECK(proposed_net_limit_micros BETWEEN 1 AND 9007199254740991),
  command_operation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  state text NOT NULL CHECK(state IN ('observed','pending','applied','failed','stale','attention')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  message text CHECK(message IS NULL OR length(message)<=2000),
  UNIQUE(owner_id,execution_id,campaign_id,decision_key),
  UNIQUE(id,owner_id,business_id,plan_id,execution_id,campaign_id),
  FOREIGN KEY(snapshot_id,owner_id,business_id,plan_id,execution_id,campaign_id) REFERENCES optimization_snapshots(id,owner_id,business_id,plan_id,execution_id,campaign_id) ON DELETE CASCADE,
  CHECK((kind='increase')=(proposed_net_limit_micros IS NOT NULL)),
  CHECK((kind IN ('wait','attention','experiment'))=(state='observed') OR state IN ('applied','failed','stale','attention'))
);
CREATE UNIQUE INDEX optimization_one_economic_effect ON optimization_decisions(execution_id,campaign_id)
  WHERE kind IN ('increase','pause_inefficient','pause_trial') AND state IN ('pending','applied','attention');
CREATE INDEX optimization_decision_latest ON optimization_decisions(owner_id,business_id,checked_at DESC,id);

ALTER TABLE campaign_control_operations ADD COLUMN optimization_decision_id uuid UNIQUE;
ALTER TABLE campaign_control_operations ADD CONSTRAINT campaign_control_optimization_identity
  FOREIGN KEY(optimization_decision_id,owner_id,business_id,plan_id,execution_id,campaign_id)
  REFERENCES optimization_decisions(id,owner_id,business_id,plan_id,execution_id,campaign_id) ON DELETE CASCADE;

CREATE TABLE optimization_control_checks (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  control_id uuid NOT NULL REFERENCES campaign_control_operations(id) ON DELETE CASCADE,
  decision_id uuid NOT NULL REFERENCES optimization_decisions(id) ON DELETE CASCADE,
  phase text NOT NULL CHECK(phase IN ('dispatch','transmit')),
  source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
  request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  UNIQUE(control_id,phase),
  CHECK(expires_at>created_at AND expires_at<=created_at+interval '20 seconds')
);

CREATE FUNCTION guard_optimization_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Optimization evidence is immutable' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS(SELECT 1 FROM campaign_executions e JOIN campaign_financial_plans f ON f.id=e.financial_plan_id
    JOIN campaign_execution_steps s ON s.execution_id=e.id AND s.kind='create_campaign' AND s.state='verified'
    WHERE e.id=NEW.execution_id AND e.owner_id=NEW.owner_id AND f.plan_id=NEW.plan_id AND f.business_id=NEW.business_id
      AND s.provider_id=NEW.campaign_id AND NOT s.observations_pending) THEN
    RAISE EXCEPTION 'Optimization evidence needs its exact owned verified campaign' USING ERRCODE='23514';
  END IF;
  IF NEW.state='ready' AND (NEW.body#>>'{snapshot,id}' IS DISTINCT FROM NEW.id::text OR NEW.body#>>'{snapshot,sourceHash}' IS DISTINCT FROM NEW.source_hash
    OR NEW.body#>>'{identity,ownerId}' IS DISTINCT FROM NEW.owner_id OR NEW.body#>>'{identity,businessId}' IS DISTINCT FROM NEW.business_id::text
    OR NEW.body#>>'{identity,budgetId}' IS DISTINCT FROM NEW.plan_id::text OR NEW.body#>>'{identity,campaignId}' IS DISTINCT FROM NEW.campaign_id::text
    OR NEW.total_report_id IS NULL OR NEW.cohort_report_id IS NULL) THEN
    RAISE EXCEPTION 'Optimization evidence identity differs from its stored body' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER optimization_snapshot_guard BEFORE INSERT OR UPDATE OR DELETE ON optimization_snapshots FOR EACH ROW EXECUTE FUNCTION guard_optimization_snapshot();

CREATE FUNCTION guard_optimization_decision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c campaign_control_operations;
BEGIN
  IF TG_OP='DELETE' THEN
    IF NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Optimization decision history is immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.state NOT IN ('observed','pending') THEN RAISE EXCEPTION 'A decision starts without a confirmed effect' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW)-ARRAY['state','checked_at','updated_at','message']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','checked_at','updated_at','message']) THEN
    RAISE EXCEPTION 'Decision identity and cause cannot change' USING ERRCODE='23514';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF OLD.state NOT IN ('pending','attention') OR NEW.state NOT IN ('applied','failed','stale','attention') THEN
      RAISE EXCEPTION 'Decision cannot be rewound or reopened' USING ERRCODE='23514';
    END IF;
    SELECT * INTO c FROM campaign_control_operations WHERE optimization_decision_id=NEW.id;
    IF NEW.state='applied' AND (c.id IS NULL OR c.state<>'verified') THEN RAISE EXCEPTION 'Actual verified effect required' USING ERRCODE='23514'; END IF;
    IF NEW.state IN ('failed','stale') AND c.id IS NOT NULL AND
      (c.transmitted_at IS NOT NULL OR c.state NOT IN ('rejected','cancelled','stale')) THEN
      RAISE EXCEPTION 'A possibly transmitted effect keeps its economic slot' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER optimization_decision_guard BEFORE INSERT OR UPDATE OR DELETE ON optimization_decisions FOR EACH ROW EXECUTE FUNCTION guard_optimization_decision();

CREATE FUNCTION bind_optimization_control() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d optimization_decisions;
BEGIN
  IF NEW.optimization_decision_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO d FROM optimization_decisions WHERE id=NEW.optimization_decision_id FOR UPDATE;
  IF d.id IS NULL OR d.state<>'pending' OR NEW.operation_id<>d.command_operation_id
    OR NEW.kind<>(CASE WHEN d.kind='increase' THEN 'increase' ELSE 'stop' END)
    OR d.kind NOT IN ('increase','pause_budget','pause_trial','pause_inefficient') THEN
    RAISE EXCEPTION 'Automatic control requires its own pending decision' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER campaign_control_bind_optimization BEFORE INSERT ON campaign_control_operations FOR EACH ROW EXECUTE FUNCTION bind_optimization_control();

CREATE FUNCTION guard_optimization_control_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Automatic source checks are immutable' USING ERRCODE='23514'; END IF;
  IF NEW.created_at>clock_timestamp() OR NEW.created_at<clock_timestamp()-interval '5 seconds'
    OR NEW.expires_at<=clock_timestamp() OR NOT EXISTS(
      SELECT 1 FROM campaign_control_operations c JOIN optimization_decisions d ON d.id=c.optimization_decision_id
      JOIN optimization_snapshots s ON s.id=d.snapshot_id
      WHERE c.id=NEW.control_id AND d.id=NEW.decision_id AND c.owner_id=NEW.owner_id AND c.business_id=NEW.business_id
        AND d.state='pending' AND s.source_hash=NEW.source_hash AND c.request_hash=NEW.request_hash AND c.transmitted_at IS NULL
        AND ((NEW.phase='dispatch' AND c.state='prepared' AND c.dispatch_id IS NULL)
          OR (NEW.phase='transmit' AND c.state='dispatch_possible' AND c.dispatch_until>clock_timestamp()))) THEN
    RAISE EXCEPTION 'Automatic source check needs its exact live own operation' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER optimization_control_check_guard BEFORE INSERT OR UPDATE OR DELETE ON optimization_control_checks FOR EACH ROW EXECUTE FUNCTION guard_optimization_control_check();

CREATE FUNCTION require_optimization_control_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE needed text;
BEGIN
  IF NEW.optimization_decision_id IS NULL THEN RETURN NEW; END IF;
  IF OLD.dispatch_id IS NULL AND NEW.dispatch_id IS NOT NULL THEN needed:='dispatch';
  ELSIF OLD.transmitted_at IS NULL AND NEW.transmitted_at IS NOT NULL THEN needed:='transmit';
  ELSE RETURN NEW; END IF;
  IF NOT EXISTS(SELECT 1 FROM optimization_control_checks proof WHERE proof.control_id=NEW.id AND proof.decision_id=NEW.optimization_decision_id
    AND proof.owner_id=NEW.owner_id AND proof.business_id=NEW.business_id AND proof.phase=needed AND proof.request_hash=NEW.request_hash
    AND proof.created_at<=clock_timestamp() AND proof.expires_at>clock_timestamp()) THEN
    RAISE EXCEPTION 'Fresh automatic decision check required before permission and transmission' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER campaign_control_require_optimization_check BEFORE UPDATE ON campaign_control_operations FOR EACH ROW EXECUTE FUNCTION require_optimization_control_check();

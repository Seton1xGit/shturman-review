ALTER TABLE budget_halt_records ADD CONSTRAINT budget_halt_execution_identity UNIQUE(id,owner_id,business_id);

-- Recheck the latest complete cost AND the complete current ownership scope.
CREATE FUNCTION budget_halt_context_is_current(halt uuid, cycle uuid) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE h budget_halt_records; p budget_plans; c direct_statistics_cycles; ids jsonb;
BEGIN
  SELECT * INTO h FROM budget_halt_records WHERE id=halt;
  IF h.id IS NULL THEN RETURN false; END IF;
  PERFORM id FROM "user" WHERE id=h.owner_id FOR KEY SHARE;
  SELECT * INTO p FROM budget_plans WHERE id=h.plan_id AND owner_id=h.owner_id FOR UPDATE;
  PERFORM id FROM businesses WHERE id=h.business_id AND owner_id=h.owner_id FOR SHARE;
  SELECT * INTO c FROM direct_statistics_cycles WHERE id=cycle AND owner_id=h.owner_id AND business_id=h.business_id;
  IF p.id IS NULL OR c.id IS NULL OR c.state<>'ready' OR c.source_hash<>h.source_hash
    OR p.limit_kopecks<>h.limit_kopecks OR p.starts_on<>h.starts_on OR p.ends_on<>h.ends_on
    OR c.starts_on<>h.starts_on OR c.ends_on<>LEAST(p.ends_on,(clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date)
    OR c.snapshot->>'fetchedAt' IS NULL
    OR (c.snapshot->>'fetchedAt')::timestamptz<clock_timestamp()-interval '5 minutes'
    OR (c.snapshot->>'fetchedAt')::timestamptz>clock_timestamp()+interval '5 seconds'
    OR COALESCE((c.snapshot->'totals'->>'costKopecks')::bigint,-1)<p.limit_kopecks
    OR c.snapshot->>'includesVAT' IS DISTINCT FROM 'true' OR c.snapshot->>'includesSubscriptionDiscount' IS DISTINCT FROM 'true'
    OR c.specification->>'currency' IS DISTINCT FROM 'RUB'
    OR c.specification->'connection'->>'connectionId' IS DISTINCT FROM h.connection_id::text
    OR c.specification->'connection'->>'connectionVersion' IS DISTINCT FROM h.connection_version::text
    OR c.specification->'connection'->>'clientId' IS DISTINCT FROM h.client_id
    OR NOT EXISTS(SELECT 1 FROM direct_connections d WHERE d.id=h.connection_id AND d.owner_id=h.owner_id
      AND d.publication_version=h.connection_version AND d.client_id=h.client_id AND d.currency='RUB' AND d.status='connected'
      AND (d.token_expires_at IS NULL OR d.token_expires_at>clock_timestamp()))
    OR c.id IS DISTINCT FROM (SELECT id FROM direct_statistics_cycles WHERE owner_id=h.owner_id AND business_id=h.business_id
      AND starts_on=c.starts_on AND ends_on=c.ends_on AND source_hash=h.source_hash ORDER BY created_at DESC,id DESC LIMIT 1)
    THEN RETURN false; END IF;
  SELECT jsonb_agg(to_jsonb(value) ORDER BY value::bigint) INTO ids FROM jsonb_array_elements_text(c.specification->'campaignIds');
  IF ids IS DISTINCT FROM h.campaign_ids THEN RETURN false; END IF;
  IF (SELECT count(*) FROM campaign_publications pub JOIN campaign_executions e ON e.publication_id=pub.id AND e.owner_id=pub.owner_id
    JOIN campaign_execution_steps s ON s.execution_id=e.id WHERE pub.owner_id=h.owner_id AND pub.business_id=h.business_id AND s.kind='create_campaign')>10000
    OR EXISTS(SELECT 1 FROM campaign_publications pub JOIN campaign_executions e ON e.publication_id=pub.id AND e.owner_id=pub.owner_id
      JOIN campaign_execution_steps s ON s.execution_id=e.id WHERE pub.owner_id=h.owner_id AND pub.business_id=h.business_id AND s.kind='create_campaign'
      AND (s.observations_pending OR NOT COALESCE(
        (s.state IN ('prepared','cancelled') AND s.dispatch_id IS NULL AND s.provider_id IS NULL)
        OR (s.state='rejected' AND s.provider_id IS NULL)
        OR (s.state='verified' AND s.dispatch_id IS NOT NULL AND s.provider_id BETWEEN 1 AND 9007199254740991
          AND pub.client_id=h.client_id AND (SELECT count(*) FROM jsonb_object_keys(s.verification))=3
          AND jsonb_typeof(s.verification->'id')='number' AND s.verification->>'id'=s.provider_id::text
          AND s.verification->'matchesRequest'='true'::jsonb AND s.verification->>'state' IN ('OFF','ON','SUSPENDED','ENDED','ARCHIVED')),false))) THEN RETURN false; END IF;
  SELECT jsonb_agg(to_jsonb(provider_id::text) ORDER BY provider_id) INTO ids FROM (
    SELECT DISTINCT s.provider_id FROM campaign_publications pub JOIN campaign_executions e ON e.publication_id=pub.id AND e.owner_id=pub.owner_id
    JOIN campaign_execution_steps s ON s.execution_id=e.id WHERE pub.owner_id=h.owner_id AND pub.business_id=h.business_id
      AND s.kind='create_campaign' AND s.state='verified' AND s.provider_id IS NOT NULL
  ) own_ids;
  RETURN ids IS NOT DISTINCT FROM h.campaign_ids;
END $$;

CREATE TABLE budget_halt_permits (
  id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL, halt_id uuid NOT NULL,
  job_id uuid NOT NULL, job_kind text NOT NULL DEFAULT 'budget_review' CHECK(job_kind='budget_review'), lease_token uuid NOT NULL,
  cycle_id uuid NOT NULL REFERENCES direct_statistics_cycles(id) DEFERRABLE INITIALLY DEFERRED,
  campaign_id bigint NOT NULL CHECK(campaign_id>0), operation text NOT NULL CHECK(operation IN ('account','get','suspend')),
  account_read uuid REFERENCES budget_halt_permits(id) DEFERRABLE INITIALLY DEFERRED,
  previous_read uuid REFERENCES budget_halt_permits(id) DEFERRABLE INITIALLY DEFERRED,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '25 seconds',
  UNIQUE(id,owner_id,business_id),
  FOREIGN KEY(halt_id,owner_id,business_id) REFERENCES budget_halt_records(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(job_id,owner_id,job_kind) REFERENCES jobs(id,owner_id,kind) DEFERRABLE INITIALLY DEFERRED,
  CHECK((operation='account')=(account_read IS NULL)), CHECK((operation='suspend')=(previous_read IS NOT NULL))
);
CREATE UNIQUE INDEX budget_halt_one_send_per_read ON budget_halt_permits(previous_read) WHERE operation='suspend';
CREATE INDEX budget_halt_permit_history ON budget_halt_permits(halt_id,campaign_id,created_at DESC,id DESC);
CREATE TABLE budget_halt_transmissions (
  permit_id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(permit_id,owner_id,business_id) REFERENCES budget_halt_permits(id,owner_id,business_id) ON DELETE CASCADE
);
CREATE TABLE budget_halt_receipts (
  permit_id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('account_verified','observed','applied','rejected','unknown')),
  state text CHECK(state IN ('OFF','ON','SUSPENDED','ENDED','ARCHIVED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK((kind='observed')=(state IS NOT NULL)),
  FOREIGN KEY(permit_id,owner_id,business_id) REFERENCES budget_halt_permits(id,owner_id,business_id) ON DELETE CASCADE
);
CREATE TABLE budget_halt_confirmations (
  permit_id uuid PRIMARY KEY REFERENCES budget_halt_receipts(permit_id) ON DELETE CASCADE,
  owner_id text NOT NULL, business_id uuid NOT NULL, halt_id uuid NOT NULL,
  campaign_id bigint NOT NULL CHECK(campaign_id>0), state text NOT NULL CHECK(state IN ('SUSPENDED','ENDED','ARCHIVED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(halt_id,owner_id,business_id) REFERENCES budget_halt_records(id,owner_id,business_id) ON DELETE CASCADE
);

CREATE FUNCTION guard_budget_halt_action() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE h budget_halt_records; a budget_halt_permits; r budget_halt_receipts; live boolean;
BEGIN
  IF TG_OP<>'INSERT' THEN
    IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Budget stop facts and permits are immutable' USING ERRCODE='23514';
  END IF;
  NEW.created_at:=clock_timestamp();
  IF TG_TABLE_NAME='budget_halt_permits' THEN
    SELECT * INTO h FROM budget_halt_records WHERE id=NEW.halt_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id;
    IF h.id IS NULL OR NOT(h.campaign_ids ? NEW.campaign_id::text) OR NOT budget_halt_context_is_current(h.id,NEW.cycle_id) THEN
      RAISE EXCEPTION 'Current own stop context required' USING ERRCODE='23514'; END IF;
    PERFORM id FROM jobs WHERE id=NEW.job_id FOR UPDATE;
    IF NOT EXISTS(SELECT 1 FROM jobs WHERE id=NEW.job_id AND owner_id=NEW.owner_id AND kind='budget_review'
      AND payload=jsonb_build_object('action','protective_stop','planId',h.plan_id::text,'haltId',h.id::text)
      AND state='running' AND lease_token=NEW.lease_token AND lease_until>clock_timestamp()) THEN
      RAISE EXCEPTION 'Live own stop job required' USING ERRCODE='23514'; END IF;
    NEW.expires_at:=LEAST(clock_timestamp()+interval '25 seconds',(SELECT lease_until FROM jobs WHERE id=NEW.job_id));
    IF NEW.operation<>'account' AND NOT EXISTS(SELECT 1 FROM budget_halt_permits q JOIN budget_halt_receipts v ON v.permit_id=q.id
      WHERE q.id=NEW.account_read AND q.halt_id=NEW.halt_id AND q.campaign_id=NEW.campaign_id AND q.job_id=NEW.job_id AND q.lease_token=NEW.lease_token
      AND q.operation='account' AND v.kind='account_verified' AND v.created_at>clock_timestamp()-interval '60 seconds') THEN
      RAISE EXCEPTION 'Own recently verified account required' USING ERRCODE='23514'; END IF;
    IF NEW.operation='suspend' AND NOT EXISTS(SELECT 1 FROM budget_halt_permits q JOIN budget_halt_receipts v ON v.permit_id=q.id
      WHERE q.id=NEW.previous_read AND q.halt_id=NEW.halt_id AND q.campaign_id=NEW.campaign_id AND q.job_id=NEW.job_id AND q.lease_token=NEW.lease_token
      AND q.operation='get' AND v.kind='observed' AND v.state IN ('ON','OFF') AND v.created_at>clock_timestamp()-interval '25 seconds'
      AND q.id=(SELECT id FROM budget_halt_permits WHERE halt_id=q.halt_id AND campaign_id=q.campaign_id AND operation='get' ORDER BY created_at DESC,id DESC LIMIT 1)) THEN
      RAISE EXCEPTION 'Fresh own serving-state read required before stop' USING ERRCODE='23514'; END IF;
  ELSE
    SELECT * INTO a FROM budget_halt_permits WHERE id=NEW.permit_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id;
    IF a.id IS NULL THEN RAISE EXCEPTION 'Own immutable permit required' USING ERRCODE='23514'; END IF;
    IF TG_TABLE_NAME='budget_halt_transmissions' THEN
      IF a.expires_at<=clock_timestamp() OR NOT budget_halt_context_is_current(a.halt_id,a.cycle_id) THEN
        RAISE EXCEPTION 'Current unexpired permit required for transmission' USING ERRCODE='23514'; END IF;
      PERFORM id FROM jobs WHERE id=a.job_id FOR UPDATE;
      IF NOT EXISTS(SELECT 1 FROM jobs WHERE id=a.job_id AND owner_id=a.owner_id AND state='running'
        AND lease_token=a.lease_token AND lease_until>clock_timestamp()) THEN
        RAISE EXCEPTION 'Live own job required for transmission' USING ERRCODE='23514'; END IF;
    ELSIF TG_TABLE_NAME='budget_halt_receipts' THEN
      IF NEW.kind<>'unknown' AND NOT EXISTS(SELECT 1 FROM budget_halt_transmissions WHERE permit_id=a.id) THEN
        RAISE EXCEPTION 'Actual transmission permit required for result' USING ERRCODE='23514'; END IF;
      IF NOT(NEW.kind='unknown' OR (a.operation='account' AND NEW.kind='account_verified')
        OR (a.operation='get' AND NEW.kind='observed') OR (a.operation='suspend' AND NEW.kind IN ('applied','rejected'))) THEN
        RAISE EXCEPTION 'Receipt must match its operation' USING ERRCODE='23514'; END IF;
    ELSE
      SELECT * INTO r FROM budget_halt_receipts WHERE permit_id=a.id;
      IF a.operation<>'get' OR r.kind IS DISTINCT FROM 'observed' OR r.state IS DISTINCT FROM NEW.state
        OR a.halt_id<>NEW.halt_id OR a.campaign_id<>NEW.campaign_id OR a.expires_at<=clock_timestamp()
        OR NOT budget_halt_context_is_current(a.halt_id,a.cycle_id)
        OR a.id IS DISTINCT FROM (SELECT id FROM budget_halt_permits WHERE halt_id=a.halt_id AND campaign_id=a.campaign_id AND operation='get' ORDER BY created_at DESC,id DESC LIMIT 1) THEN
        RAISE EXCEPTION 'Current own read required for confirmation' USING ERRCODE='23514'; END IF;
      PERFORM id FROM jobs WHERE id=a.job_id FOR UPDATE;
      SELECT EXISTS(SELECT 1 FROM jobs WHERE id=a.job_id AND owner_id=a.owner_id AND state='running'
        AND lease_token=a.lease_token AND lease_until>clock_timestamp()) INTO live;
      IF NOT live THEN RAISE EXCEPTION 'Live stop job required for confirmation' USING ERRCODE='23514'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER budget_halt_permit_guard BEFORE INSERT OR UPDATE OR DELETE ON budget_halt_permits FOR EACH ROW EXECUTE FUNCTION guard_budget_halt_action();
CREATE TRIGGER budget_halt_transmission_guard BEFORE INSERT OR UPDATE OR DELETE ON budget_halt_transmissions FOR EACH ROW EXECUTE FUNCTION guard_budget_halt_action();
CREATE TRIGGER budget_halt_receipt_guard BEFORE INSERT OR UPDATE OR DELETE ON budget_halt_receipts FOR EACH ROW EXECUTE FUNCTION guard_budget_halt_action();
CREATE TRIGGER budget_halt_confirmation_guard BEFORE INSERT OR UPDATE OR DELETE ON budget_halt_confirmations FOR EACH ROW EXECUTE FUNCTION guard_budget_halt_action();

CREATE FUNCTION verify_budget_halt_action_audit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected_key text; expected_kind text; h uuid; campaign bigint; expected_details jsonb;
BEGIN
  IF TG_TABLE_NAME='budget_halt_permits' THEN
    IF NEW.operation<>'suspend' THEN RETURN NULL; END IF;
    expected_key:='budget-stop-permit:'||NEW.id::text; expected_kind:='budget_campaign_stop_prepared';h:=NEW.halt_id;campaign:=NEW.campaign_id;
    expected_details:=jsonb_build_object('haltId',h::text,'campaignId',campaign::text,'permitId',NEW.id::text);
  ELSIF TG_TABLE_NAME='budget_halt_receipts' THEN
    SELECT halt_id,campaign_id INTO h,campaign FROM budget_halt_permits WHERE id=NEW.permit_id AND operation='suspend';
    IF h IS NULL THEN RETURN NULL; END IF;
    expected_key:='budget-stop-response:'||NEW.permit_id::text;expected_kind:='budget_campaign_stop_response';
    expected_details:=jsonb_build_object('haltId',h::text,'campaignId',campaign::text,'permitId',NEW.permit_id::text,'result',NEW.kind);
  ELSE
    expected_key:='budget-stop-confirmed:'||NEW.permit_id::text;expected_kind:='budget_campaign_stop_confirmed';
    expected_details:=jsonb_build_object('haltId',NEW.halt_id::text,'campaignId',NEW.campaign_id::text,'permitId',NEW.permit_id::text,'state',NEW.state);
  END IF;
  IF NOT EXISTS(SELECT 1 FROM audit_events a WHERE a.owner_id=NEW.owner_id AND a.business_id=NEW.business_id
    AND a.event_key=expected_key AND a.kind=expected_kind AND a.details=expected_details) THEN
    RAISE EXCEPTION 'Own stop action audit required' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER budget_halt_permit_audit AFTER INSERT ON budget_halt_permits DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_budget_halt_action_audit();
CREATE CONSTRAINT TRIGGER budget_halt_receipt_audit AFTER INSERT ON budget_halt_receipts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_budget_halt_action_audit();
CREATE CONSTRAINT TRIGGER budget_halt_confirmation_audit AFTER INSERT ON budget_halt_confirmations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_budget_halt_action_audit();

ALTER TABLE jobs DROP CONSTRAINT jobs_kind_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_kind_check CHECK(kind IN ('budget_review','campaign_prepare','customer_projection','customer_projection_setup','metrika_log_snapshot','customer_attribution','customer_attribution_evidence','customer_attribution_source'));

CREATE TABLE customer_attribution_source_checks (
  id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL,
  projection_id uuid NOT NULL, input_id uuid NOT NULL, source_hash text NOT NULL CHECK(source_hash ~ '^[0-9a-f]{64}$'),
  generation integer NOT NULL CHECK(generation BETWEEN 1 AND 2147483646),
  connection_id uuid NOT NULL, token_hash text NOT NULL CHECK(token_hash ~ '^[0-9a-f]{64}$'), token_expires_at timestamptz,
  job_id uuid NOT NULL UNIQUE, job_kind text NOT NULL DEFAULT 'customer_attribution_source' CHECK(job_kind='customer_attribution_source'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(input_id,source_hash,generation), UNIQUE(id,owner_id,business_id),
  FOREIGN KEY(input_id,projection_id,owner_id,business_id) REFERENCES customer_projection_inputs(id,projection_id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(job_id,owner_id,job_kind) REFERENCES jobs(id,owner_id,kind) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE customer_attribution_source_reads (
  id uuid PRIMARY KEY, check_id uuid NOT NULL, owner_id text NOT NULL, business_id uuid NOT NULL,
  lease_token uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(check_id,lease_token), UNIQUE(id,check_id,owner_id,business_id),
  FOREIGN KEY(check_id,owner_id,business_id) REFERENCES customer_attribution_source_checks(id,owner_id,business_id) ON DELETE CASCADE
);
CREATE TABLE customer_attribution_source_observations (
  id uuid PRIMARY KEY, check_id uuid NOT NULL, owner_id text NOT NULL, business_id uuid NOT NULL,
  read_id uuid NOT NULL UNIQUE, outcome text NOT NULL CHECK(outcome IN ('verified','mismatch','denied','unknown')),
  accepted boolean NOT NULL, response jsonb CHECK(response IS NULL OR (jsonb_typeof(response)='object' AND length(response::text)<16384)),
  observation_hash text NOT NULL CHECK(observation_hash ~ '^[0-9a-f]{64}$'),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK((outcome IN ('verified','mismatch'))=(response IS NOT NULL)), CHECK(NOT accepted OR outcome<>'unknown'),
  FOREIGN KEY(read_id,check_id,owner_id,business_id) REFERENCES customer_attribution_source_reads(id,check_id,owner_id,business_id) ON DELETE CASCADE
);

-- Historical semantic identity is deliberately separate from the original sending fence.
CREATE FUNCTION customer_attribution_source_check_is_current(check_uuid uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT 1 FROM customer_attribution_source_checks s
    JOIN customer_projection_inputs i ON i.id=s.input_id AND i.owner_id=s.owner_id AND i.business_id=s.business_id
    JOIN customer_projections p ON p.id=s.projection_id AND p.current_input_id=i.id AND p.authorized_once AND p.state IN ('uploaded','stale')
    JOIN businesses b ON b.id=s.business_id AND b.owner_id=s.owner_id
    JOIN customer_ledger_leads l ON l.id=i.lead_id AND l.owner_id=i.owner_id AND l.business_id=i.business_id AND l.customer_id=i.person_id AND NOT l.test_mode
    JOIN customer_history_states h ON h.person_id=i.person_id AND h.owner_id=i.owner_id AND h.business_id=i.business_id AND NOT h.test_mode
    JOIN metrika_connections c ON c.owner_id=s.owner_id AND c.business_id=s.business_id
    WHERE s.id=check_uuid AND l.status='paid' AND l.revision=i.lead_revision AND l.paid_at=i.paid_at
      AND h.classification='new' AND h.revision=i.history_revision AND h.anchor_lead_id=l.id AND h.anchor_paid_at=l.paid_at
      AND NOT EXISTS(SELECT 1 FROM customer_ledger_leads prior WHERE prior.owner_id=l.owner_id AND prior.business_id=l.business_id AND prior.customer_id=l.customer_id AND NOT prior.test_mode AND prior.status='paid' AND (prior.paid_at,prior.id)<(l.paid_at,l.id))
      AND b.website=i.source_context->>'website' AND b.analytics_site_version::text=i.source_context->>'siteVersion'
      AND c.status='connected' AND c.counter_id=i.counter_id AND c.time_zone_name=i.source_context->>'timeZone'
      AND c.id=s.connection_id AND encode(sha256(convert_to(c.tokens_envelope,'UTF8')),'hex')=s.token_hash
      AND c.token_expires_at IS NOT DISTINCT FROM s.token_expires_at AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp())
      AND l.source->>'website'=i.source_context->>'website' AND l.source->>'siteVersion'=i.source_context->>'siteVersion'
      AND l.source->>'connectionId'=i.source_context->>'connectionId' AND l.source->>'counterId'=i.counter_id::text
      AND l.source->>'tokenFingerprint'=i.source_context->>'tokenFingerprint'
      AND l.source->>'goalOperationId'=i.source_context->>'leadGoalOperationId' AND l.source->>'goalId'=i.source_context->>'leadGoalId'
      AND EXISTS(SELECT 1 FROM analytics_operations g WHERE g.id=i.goal_operation_id AND g.owner_id=i.owner_id AND g.business_id=i.business_id
        AND g.source_id::text=i.source_context->>'connectionId' AND g.kind='paid_goal' AND g.state='verified'
        AND g.target_counter_id=i.counter_id AND g.website=b.website AND g.provider_id::text=i.source_context->>'goalId' AND g.request_input->>'eventName'=i.event_name)
      AND EXISTS(SELECT 1 FROM analytics_operations g WHERE g.id::text=i.source_context->>'leadGoalOperationId' AND g.owner_id=i.owner_id AND g.business_id=i.business_id
        AND g.source_id::text=i.source_context->>'connectionId' AND g.kind='lead_goal' AND g.state='verified'
        AND g.target_counter_id=i.counter_id AND g.website=b.website AND g.provider_id::text=i.source_context->>'leadGoalId'
        AND g.request_input->>'eventName'='shturman_lead_'||replace(i.business_id::text,'-',''))
  )
$$;

CREATE FUNCTION protect_customer_attribution_source_fact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Source-check facts are immutable' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER customer_attribution_source_check_immutable BEFORE UPDATE OR DELETE ON customer_attribution_source_checks FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_source_fact();
CREATE TRIGGER customer_attribution_source_read_immutable BEFORE UPDATE OR DELETE ON customer_attribution_source_reads FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_source_fact();
CREATE TRIGGER customer_attribution_source_observation_immutable BEFORE UPDATE OR DELETE ON customer_attribution_source_observations FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_source_fact();

CREATE FUNCTION guard_customer_attribution_source_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT customer_attribution_source_check_is_current(NEW.id) OR NOT EXISTS(SELECT 1 FROM jobs WHERE id=NEW.job_id AND owner_id=NEW.owner_id AND kind=NEW.job_kind
    AND state IN ('pending','running') AND dedupe_key='customer-attribution-source:'||NEW.id::text
    AND payload=jsonb_build_object('businessId',NEW.business_id::text,'checkId',NEW.id::text)) THEN
    RAISE EXCEPTION 'Own current historical source and job required' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER customer_attribution_source_check_guard AFTER INSERT ON customer_attribution_source_checks DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION guard_customer_attribution_source_check();

CREATE FUNCTION guard_customer_attribution_source_fact() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s customer_attribution_source_checks; r customer_attribution_source_reads; i customer_projection_inputs; live boolean;
BEGIN
  SELECT * INTO s FROM customer_attribution_source_checks WHERE id=NEW.check_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Own source check required' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='customer_attribution_source_reads' THEN
    live:=EXISTS(SELECT 1 FROM jobs WHERE id=s.job_id AND owner_id=s.owner_id AND kind=s.job_kind AND state='running' AND lease_token=NEW.lease_token AND lease_until>clock_timestamp());
    IF NOT live OR NOT customer_attribution_source_check_is_current(s.id) OR clock_timestamp()>=s.created_at+interval '15 minutes'
      OR EXISTS(SELECT 1 FROM customer_attribution_source_observations WHERE check_id=s.id AND accepted) THEN
      RAISE EXCEPTION 'Current live source check required before GET' USING ERRCODE='23514';
    END IF;
  ELSE
    SELECT * INTO r FROM customer_attribution_source_reads WHERE id=NEW.read_id AND check_id=s.id AND owner_id=s.owner_id AND business_id=s.business_id;
    IF r.id IS NULL THEN RAISE EXCEPTION 'Own saved GET permit required' USING ERRCODE='23514'; END IF;
    live:=EXISTS(SELECT 1 FROM jobs WHERE id=s.job_id AND owner_id=s.owner_id AND kind=s.job_kind AND state='running' AND lease_token=r.lease_token AND lease_until>clock_timestamp());
    IF NEW.accepted AND (NOT live OR NOT customer_attribution_source_check_is_current(s.id) OR clock_timestamp()>=s.created_at+interval '15 minutes'
      OR EXISTS(SELECT 1 FROM customer_attribution_source_observations WHERE check_id=s.id AND accepted)) THEN
      RAISE EXCEPTION 'Late or replaced permission cannot publish a source certificate' USING ERRCODE='23514';
    END IF;
    IF NEW.outcome='verified' THEN
      SELECT * INTO i FROM customer_projection_inputs WHERE id=s.input_id;
      IF NEW.response->'counter'->>'id' IS DISTINCT FROM i.counter_id::text
        OR NEW.response->'counter'->>'status' IS DISTINCT FROM 'Active'
        OR COALESCE(NEW.response->'counter'->>'permission','') NOT IN ('own','edit')
        OR NEW.response->'counter'->>'time_zone_name' IS DISTINCT FROM i.source_context->>'timeZone'
        OR jsonb_array_length(NEW.response->'goals') IS DISTINCT FROM 2
        OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.response->'goals') g WHERE g->>'id'=i.source_context->>'leadGoalId' AND g->>'type'='action' AND g->>'status'='Active' AND g->>'conditionCount'='1' AND g->>'conditionType'='exact' AND g->>'eventName'='shturman_lead_'||replace(i.business_id::text,'-',''))
        OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.response->'goals') g WHERE g->>'id'=i.source_context->>'goalId' AND g->>'type'='action' AND g->>'status'='Active' AND g->>'conditionCount'='1' AND g->>'conditionType'='exact' AND g->>'eventName'=i.event_name) THEN
        RAISE EXCEPTION 'Original active counter and both exact goals required' USING ERRCODE='23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_source_read_guard BEFORE INSERT ON customer_attribution_source_reads FOR EACH ROW EXECUTE FUNCTION guard_customer_attribution_source_fact();
CREATE TRIGGER customer_attribution_source_observation_guard BEFORE INSERT ON customer_attribution_source_observations FOR EACH ROW EXECUTE FUNCTION guard_customer_attribution_source_fact();

CREATE FUNCTION protect_customer_attribution_source_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.kind='customer_attribution_source' OR NEW.kind='customer_attribution_source') AND
    ROW(NEW.id,NEW.owner_id,NEW.kind,NEW.payload,NEW.dedupe_key) IS DISTINCT FROM ROW(OLD.id,OLD.owner_id,OLD.kind,OLD.payload,OLD.dedupe_key) THEN
    RAISE EXCEPTION 'Source-check job identity is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_source_job_immutable BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_source_job();

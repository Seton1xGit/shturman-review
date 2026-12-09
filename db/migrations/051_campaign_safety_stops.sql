CREATE TABLE campaign_safety_stops (
  id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL, plan_id uuid NOT NULL,
  execution_id uuid NOT NULL REFERENCES campaign_executions(id) ON DELETE CASCADE,
  step_id uuid NOT NULL REFERENCES campaign_execution_steps(id) ON DELETE CASCADE,
  campaign_id bigint NOT NULL CHECK(campaign_id>0), client_id text NOT NULL CHECK(client_id ~ '^[1-9][0-9]{0,15}$'),
  incident_hash text NOT NULL CHECK(incident_hash ~ '^[0-9a-f]{64}$'),
  reason text NOT NULL CHECK(reason IN ('spending_disabled','period_ended','source_changed','analytics_unavailable','report_stale','partial_preparation')),
  proof jsonb NOT NULL CHECK(jsonb_typeof(proof)='object'), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(step_id,incident_hash), UNIQUE(id,owner_id,business_id),
  FOREIGN KEY(plan_id,owner_id,business_id) REFERENCES budget_plans(id,owner_id,business_id) ON DELETE CASCADE
);
CREATE INDEX campaign_safety_history ON campaign_safety_stops(owner_id,business_id,created_at DESC);

CREATE FUNCTION campaign_safety_owns_campaign(stop uuid) RETURNS boolean LANGUAGE sql AS $$
 SELECT EXISTS(SELECT 1 FROM campaign_safety_stops h
   JOIN campaign_executions e ON e.id=h.execution_id AND e.owner_id=h.owner_id
   JOIN campaign_publications p ON p.id=e.publication_id AND p.owner_id=e.owner_id
   JOIN campaign_execution_steps s ON s.id=h.step_id AND s.execution_id=e.id
   WHERE h.id=stop AND p.business_id=h.business_id AND p.plan_id=h.plan_id AND p.client_id=h.client_id
     AND s.kind='create_campaign' AND s.provider_id=h.campaign_id
     AND s.dispatch_id::text=h.proof->>'dispatchId' AND s.params_hash=h.proof->>'paramsHash')
$$;

CREATE FUNCTION guard_campaign_safety_stop() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN
   IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
   RAISE EXCEPTION 'Safety requirements are immutable' USING ERRCODE='23514';
 END IF;
 PERFORM id FROM "user" WHERE id=NEW.owner_id FOR KEY SHARE;
 PERFORM id FROM budget_plans WHERE id=NEW.plan_id AND owner_id=NEW.owner_id FOR UPDATE;
 IF NOT EXISTS(SELECT 1 FROM campaign_executions e
   JOIN campaign_publications p ON p.id=e.publication_id AND p.owner_id=e.owner_id
   JOIN campaign_execution_steps s ON s.execution_id=e.id
   WHERE e.id=NEW.execution_id AND e.owner_id=NEW.owner_id AND p.business_id=NEW.business_id
     AND p.plan_id=NEW.plan_id AND p.client_id=NEW.client_id AND s.id=NEW.step_id
     AND s.kind='create_campaign' AND s.state='verified' AND NOT s.observations_pending
     AND s.provider_id=NEW.campaign_id AND s.dispatch_id IS NOT NULL
     AND jsonb_typeof(s.verification->'id')='number' AND s.verification->>'id'=s.provider_id::text AND s.verification->'matchesRequest'='true'::jsonb
     AND s.verification->>'state' IN ('OFF','ON','SUSPENDED','ENDED','ARCHIVED')
     AND NEW.proof=jsonb_build_object('dispatchId',s.dispatch_id::text,'paramsHash',s.params_hash,'verification',s.verification)) THEN
   RAISE EXCEPTION 'Verified own creation proof required for safety stop' USING ERRCODE='23514';
 END IF;
 NEW.created_at:=clock_timestamp(); RETURN NEW;
END $$;
CREATE TRIGGER campaign_safety_stop_guard BEFORE INSERT OR UPDATE OR DELETE ON campaign_safety_stops FOR EACH ROW EXECUTE FUNCTION guard_campaign_safety_stop();

CREATE TABLE campaign_safety_permits (
 id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL, stop_id uuid NOT NULL,
 job_id uuid NOT NULL, job_kind text NOT NULL DEFAULT 'budget_review' CHECK(job_kind='budget_review'), lease_token uuid NOT NULL,
 campaign_id bigint NOT NULL CHECK(campaign_id>0), operation text NOT NULL CHECK(operation IN ('account','get','suspend')),
 connection_id uuid NOT NULL, connection_version uuid NOT NULL,
 account_read uuid REFERENCES campaign_safety_permits(id), previous_read uuid REFERENCES campaign_safety_permits(id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '25 seconds',
 UNIQUE(id,owner_id,business_id),
 FOREIGN KEY(stop_id,owner_id,business_id) REFERENCES campaign_safety_stops(id,owner_id,business_id) ON DELETE CASCADE,
 FOREIGN KEY(job_id,owner_id,job_kind) REFERENCES jobs(id,owner_id,kind) DEFERRABLE INITIALLY DEFERRED,
 CHECK((operation='account')=(account_read IS NULL)), CHECK((operation='suspend')=(previous_read IS NOT NULL))
);
CREATE UNIQUE INDEX campaign_safety_one_send_per_lease ON campaign_safety_permits(job_id,lease_token) WHERE operation='suspend';
CREATE INDEX campaign_safety_requests ON campaign_safety_permits(stop_id,created_at DESC);
CREATE TABLE campaign_safety_transmissions (
 permit_id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(permit_id,owner_id,business_id) REFERENCES campaign_safety_permits(id,owner_id,business_id) ON DELETE CASCADE
);
CREATE TABLE campaign_safety_receipts (
 permit_id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('account_verified','observed','applied','rejected','unknown')),
 state text CHECK(state IN ('OFF','ON','SUSPENDED','ENDED','ARCHIVED')), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK((kind='observed')=(state IS NOT NULL)),
 FOREIGN KEY(permit_id,owner_id,business_id) REFERENCES campaign_safety_permits(id,owner_id,business_id) ON DELETE CASCADE
);
CREATE TABLE campaign_safety_confirmations (
 permit_id uuid PRIMARY KEY REFERENCES campaign_safety_receipts(permit_id) ON DELETE CASCADE,
 owner_id text NOT NULL, business_id uuid NOT NULL, stop_id uuid NOT NULL, campaign_id bigint NOT NULL,
 state text NOT NULL CHECK(state IN ('SUSPENDED','ENDED','ARCHIVED')), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(stop_id,owner_id,business_id) REFERENCES campaign_safety_stops(id,owner_id,business_id) ON DELETE CASCADE
);

CREATE FUNCTION campaign_safety_permit_is_current(q campaign_safety_permits) RETURNS boolean LANGUAGE sql AS $$
 SELECT q.expires_at>clock_timestamp() AND campaign_safety_owns_campaign(q.stop_id)
 AND EXISTS(SELECT 1 FROM jobs j JOIN campaign_safety_stops h ON h.id=q.stop_id
   JOIN direct_connections d ON d.id=q.connection_id AND d.owner_id=q.owner_id AND d.client_id=h.client_id
   WHERE j.id=q.job_id AND j.owner_id=q.owner_id AND j.kind='budget_review'
     AND j.payload=jsonb_build_object('action','safety_stop','stopId',h.id::text)
     AND j.state='running' AND j.lease_token=q.lease_token AND j.lease_until>clock_timestamp()
     AND h.owner_id=q.owner_id AND h.business_id=q.business_id AND h.campaign_id=q.campaign_id
     AND d.publication_version=q.connection_version AND d.currency='RUB' AND d.status='connected'
     AND d.tokens_envelope IS NOT NULL AND (d.token_expires_at IS NULL OR d.token_expires_at>clock_timestamp()))
$$;

CREATE FUNCTION guard_campaign_safety_action() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE q campaign_safety_permits; h campaign_safety_stops; r campaign_safety_receipts;
BEGIN
 IF TG_OP<>'INSERT' THEN
   IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
   RAISE EXCEPTION 'Safety request facts are immutable' USING ERRCODE='23514';
 END IF;
 NEW.created_at:=clock_timestamp();
 IF TG_TABLE_NAME='campaign_safety_permits' THEN
   PERFORM id FROM jobs WHERE id=NEW.job_id FOR UPDATE;
   NEW.expires_at:=LEAST(clock_timestamp()+interval '25 seconds',(SELECT lease_until FROM jobs WHERE id=NEW.job_id));
   IF NOT campaign_safety_permit_is_current(NEW) THEN RAISE EXCEPTION 'Current own safety permission required' USING ERRCODE='23514'; END IF;
   IF NEW.operation<>'account' AND NOT EXISTS(SELECT 1 FROM campaign_safety_permits a JOIN campaign_safety_receipts v ON v.permit_id=a.id
     WHERE a.id=NEW.account_read AND a.stop_id=NEW.stop_id AND a.job_id=NEW.job_id AND a.lease_token=NEW.lease_token
       AND a.connection_id=NEW.connection_id AND a.connection_version=NEW.connection_version AND a.operation='account'
       AND v.kind='account_verified' AND v.created_at>clock_timestamp()-interval '60 seconds') THEN
     RAISE EXCEPTION 'Own recently verified safety account required' USING ERRCODE='23514'; END IF;
   IF NEW.operation='suspend' AND NOT EXISTS(SELECT 1 FROM campaign_safety_permits a JOIN campaign_safety_receipts v ON v.permit_id=a.id
     WHERE a.id=NEW.previous_read AND a.stop_id=NEW.stop_id AND a.job_id=NEW.job_id AND a.lease_token=NEW.lease_token
       AND a.connection_id=NEW.connection_id AND a.connection_version=NEW.connection_version AND a.operation='get'
       AND v.kind='observed' AND v.state IN ('ON','OFF') AND v.created_at>clock_timestamp()-interval '25 seconds') THEN
     RAISE EXCEPTION 'Fresh own safety serving-state read required' USING ERRCODE='23514'; END IF;
 ELSE
   SELECT * INTO q FROM campaign_safety_permits WHERE id=NEW.permit_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id;
   IF q.id IS NULL THEN RAISE EXCEPTION 'Own safety permit required' USING ERRCODE='23514'; END IF;
   IF TG_TABLE_NAME='campaign_safety_transmissions' THEN
     PERFORM id FROM jobs WHERE id=q.job_id FOR UPDATE;
     IF NOT campaign_safety_permit_is_current(q) OR EXISTS(SELECT 1 FROM campaign_safety_receipts WHERE permit_id=q.id) THEN
       RAISE EXCEPTION 'Current unused safety permit required' USING ERRCODE='23514'; END IF;
     IF q.operation='suspend' THEN
       SELECT * INTO h FROM campaign_safety_stops WHERE id=q.stop_id;
       PERFORM pg_advisory_xact_lock(hashtextextended('safety-stop:'||q.owner_id||':'||h.client_id||':'||q.campaign_id::text,0));
       IF EXISTS(SELECT 1 FROM campaign_safety_transmissions t JOIN campaign_safety_permits a ON a.id=t.permit_id
         JOIN campaign_safety_stops other ON other.id=a.stop_id
         WHERE a.owner_id=q.owner_id AND a.campaign_id=q.campaign_id AND other.client_id=h.client_id AND a.operation='suspend'
           AND t.created_at>=(SELECT created_at FROM campaign_safety_receipts WHERE permit_id=q.previous_read)) THEN
         RAISE EXCEPTION 'Read again after the previous safety transmission' USING ERRCODE='23514'; END IF;
     END IF;
   ELSIF TG_TABLE_NAME='campaign_safety_receipts' THEN
     IF NEW.kind<>'unknown' AND NOT EXISTS(SELECT 1 FROM campaign_safety_transmissions WHERE permit_id=q.id) THEN
       RAISE EXCEPTION 'Safety result needs an actual transmission' USING ERRCODE='23514'; END IF;
     IF NOT(NEW.kind='unknown' OR (q.operation='account' AND NEW.kind='account_verified')
       OR(q.operation='get' AND NEW.kind='observed') OR(q.operation='suspend' AND NEW.kind IN ('applied','rejected'))) THEN
       RAISE EXCEPTION 'Safety result must match request' USING ERRCODE='23514'; END IF;
   ELSE
     PERFORM id FROM jobs WHERE id=q.job_id FOR UPDATE;
     SELECT * INTO r FROM campaign_safety_receipts WHERE permit_id=q.id;
     IF NOT campaign_safety_permit_is_current(q) OR q.operation<>'get' OR r.kind IS DISTINCT FROM 'observed'
       OR r.state IS DISTINCT FROM NEW.state OR NEW.stop_id<>q.stop_id OR NEW.campaign_id<>q.campaign_id
       OR EXISTS(SELECT 1 FROM campaign_safety_permits newer WHERE newer.stop_id=q.stop_id AND newer.operation='get'
         AND (newer.created_at,newer.id)>(q.created_at,q.id)) THEN
       RAISE EXCEPTION 'Fresh current safety read required for confirmation' USING ERRCODE='23514'; END IF;
   END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER campaign_safety_permit_guard BEFORE INSERT OR UPDATE OR DELETE ON campaign_safety_permits FOR EACH ROW EXECUTE FUNCTION guard_campaign_safety_action();
CREATE TRIGGER campaign_safety_transmission_guard BEFORE INSERT OR UPDATE OR DELETE ON campaign_safety_transmissions FOR EACH ROW EXECUTE FUNCTION guard_campaign_safety_action();
CREATE TRIGGER campaign_safety_receipt_guard BEFORE INSERT OR UPDATE OR DELETE ON campaign_safety_receipts FOR EACH ROW EXECUTE FUNCTION guard_campaign_safety_action();
CREATE TRIGGER campaign_safety_confirmation_guard BEFORE INSERT OR UPDATE OR DELETE ON campaign_safety_confirmations FOR EACH ROW EXECUTE FUNCTION guard_campaign_safety_action();

CREATE FUNCTION verify_campaign_safety_audit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected_key text; expected_kind text; expected_details jsonb; q campaign_safety_permits;
BEGIN
 IF TG_TABLE_NAME='campaign_safety_stops' THEN
   expected_key:='safety-required:'||NEW.id::text; expected_kind:='campaign_safety_stop_required';
   expected_details:=jsonb_build_object('stopId',NEW.id::text,'campaignId',NEW.campaign_id::text,'reason',NEW.reason);
 ELSIF TG_TABLE_NAME='campaign_safety_permits' THEN
   IF NEW.operation<>'suspend' THEN RETURN NULL; END IF;
   expected_key:='safety-request:'||NEW.id::text; expected_kind:='campaign_safety_stop_prepared';
   expected_details:=jsonb_build_object('stopId',NEW.stop_id::text,'campaignId',NEW.campaign_id::text,'permitId',NEW.id::text);
 ELSIF TG_TABLE_NAME='campaign_safety_receipts' THEN
   SELECT * INTO q FROM campaign_safety_permits WHERE id=NEW.permit_id;
   IF q.operation<>'suspend' THEN RETURN NULL; END IF;
   expected_key:='safety-response:'||NEW.permit_id::text; expected_kind:='campaign_safety_stop_response';
   expected_details:=jsonb_build_object('stopId',q.stop_id::text,'campaignId',q.campaign_id::text,'permitId',NEW.permit_id::text,'result',NEW.kind);
 ELSE
   expected_key:='safety-confirmed:'||NEW.stop_id::text||':'||NEW.state; expected_kind:='campaign_safety_stop_confirmed';
   expected_details:=jsonb_build_object('stopId',NEW.stop_id::text,'campaignId',NEW.campaign_id::text,'state',NEW.state);
 END IF;
 IF NOT EXISTS(SELECT 1 FROM audit_events WHERE owner_id=NEW.owner_id AND business_id=NEW.business_id
   AND event_key=expected_key AND kind=expected_kind AND details=expected_details) THEN
   RAISE EXCEPTION 'Own safety history required' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER campaign_safety_record_audit AFTER INSERT ON campaign_safety_stops DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_campaign_safety_audit();
CREATE CONSTRAINT TRIGGER campaign_safety_request_audit AFTER INSERT ON campaign_safety_permits DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_campaign_safety_audit();
CREATE CONSTRAINT TRIGGER campaign_safety_response_audit AFTER INSERT ON campaign_safety_receipts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_campaign_safety_audit();
CREATE CONSTRAINT TRIGGER campaign_safety_confirm_audit AFTER INSERT ON campaign_safety_confirmations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_campaign_safety_audit();

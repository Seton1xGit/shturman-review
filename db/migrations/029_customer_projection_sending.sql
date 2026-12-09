ALTER TABLE customer_projections DROP CONSTRAINT customer_projections_state_check;
ALTER TABLE customer_projections ADD CONSTRAINT customer_projections_state_check CHECK(state IN ('prepared','canceled','sending','uploaded','unknown','rejected','stale','conflict'));
ALTER TABLE customer_projections ADD COLUMN authorized_once boolean NOT NULL DEFAULT false;
ALTER TABLE customer_projections ADD COLUMN latest_attempt_id uuid;
ALTER TABLE customer_projections ADD CONSTRAINT customer_projection_authorized_state CHECK(authorized_once=(state NOT IN ('prepared','canceled')) AND authorized_once=(latest_attempt_id IS NOT NULL));
ALTER TABLE customer_projection_changes DROP CONSTRAINT customer_projection_changes_before_state_check;
ALTER TABLE customer_projection_changes DROP CONSTRAINT customer_projection_changes_after_state_check;
ALTER TABLE customer_projection_changes DROP CONSTRAINT customer_projection_changes_reason_check;
ALTER TABLE customer_projection_changes ADD CONSTRAINT customer_projection_changes_before_state_check CHECK(before_state IN ('prepared','canceled','sending','uploaded','unknown','rejected','stale','conflict'));
ALTER TABLE customer_projection_changes ADD CONSTRAINT customer_projection_changes_after_state_check CHECK(after_state IN ('prepared','canceled','sending','uploaded','unknown','rejected','stale','conflict'));
ALTER TABLE customer_projection_changes ADD CONSTRAINT customer_projection_changes_reason_check CHECK(reason IN ('eligible','source_changed','history_changed','payment_changed','unconfirmed','missing_payment','goal_not_ready','identifier_missing','sending','uploaded','unknown','rejected','conflict'));

CREATE TABLE customer_projection_attempts (
  id uuid PRIMARY KEY,
  projection_id uuid NOT NULL,
  input_id uuid NOT NULL,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  attempt_no integer NOT NULL CHECK(attempt_no BETWEEN 1 AND 3),
  job_id uuid NOT NULL REFERENCES jobs(id) DEFERRABLE INITIALLY DEFERRED,
  lease_token uuid NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  permitted_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(projection_id,attempt_no),
  UNIQUE(projection_id,lease_token),
  UNIQUE(id,projection_id,input_id,owner_id,business_id),
  FOREIGN KEY(projection_id,owner_id,business_id) REFERENCES customer_projections(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(input_id,projection_id,owner_id,business_id) REFERENCES customer_projection_inputs(id,projection_id,owner_id,business_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE customer_projection_observations (
  id uuid PRIMARY KEY,
  projection_id uuid NOT NULL,
  input_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('uploaded','unknown','rejected')),
  source text NOT NULL CHECK(source IN ('post','journal')),
  upload_id text CHECK(upload_id ~ '^[1-9][0-9]{0,19}$' AND upload_id::numeric<=18446744073709551615),
  observation_hash text NOT NULL CHECK(observation_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK((kind='uploaded')=(upload_id IS NOT NULL)),
  CHECK(kind<>'rejected' OR source='post'),
  UNIQUE(attempt_id,observation_hash),
  FOREIGN KEY(projection_id,owner_id,business_id) REFERENCES customer_projections(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(attempt_id,projection_id,input_id,owner_id,business_id) REFERENCES customer_projection_attempts(id,projection_id,input_id,owner_id,business_id) DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE customer_projections ADD CONSTRAINT customer_projection_latest_attempt FOREIGN KEY(latest_attempt_id,id,current_input_id,owner_id,business_id) REFERENCES customer_projection_attempts(id,projection_id,input_id,owner_id,business_id) DEFERRABLE INITIALLY DEFERRED;

CREATE OR REPLACE FUNCTION protect_customer_projection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allowed boolean;
BEGIN
  IF TG_TABLE_NAME<>'customer_projections' OR
    (to_jsonb(NEW)-ARRAY['state','current_input_id','revision','latest_change_id','updated_at','authorized_once','latest_attempt_id']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['state','current_input_id','revision','latest_change_id','updated_at','authorized_once','latest_attempt_id']) THEN
    RAISE EXCEPTION 'Customer projection input and history are immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.revision<>OLD.revision+1 OR NEW.latest_change_id=OLD.latest_change_id OR
    (OLD.authorized_once AND (NOT NEW.authorized_once OR NEW.current_input_id<>OLD.current_input_id)) THEN
    RAISE EXCEPTION 'Customer projection permission cannot be reset' USING ERRCODE='23514';
  END IF;
  allowed := (NOT OLD.authorized_once AND NOT NEW.authorized_once AND
    ((OLD.state='prepared' AND NEW.state='canceled' AND NEW.current_input_id=OLD.current_input_id) OR
     (OLD.state='canceled' AND NEW.state='prepared' AND NEW.current_input_id<>OLD.current_input_id)));
  IF NEW.authorized_once AND NEW.current_input_id=OLD.current_input_id THEN
    allowed := allowed OR (OLD.state IN ('prepared','rejected') AND NEW.state='sending' AND NEW.latest_attempt_id IS DISTINCT FROM OLD.latest_attempt_id);
    IF NEW.latest_attempt_id IS NOT DISTINCT FROM OLD.latest_attempt_id THEN
      allowed := allowed OR (OLD.state='sending' AND NEW.state IN ('uploaded','unknown','rejected','stale','conflict')) OR
        (OLD.state='unknown' AND NEW.state IN ('uploaded','rejected','stale','conflict')) OR
        (OLD.state IN ('uploaded','rejected') AND NEW.state IN ('uploaded','stale','conflict') AND OLD.state<>NEW.state) OR
        (OLD.state='stale' AND NEW.state='conflict');
    END IF;
  END IF;
  IF NOT allowed THEN RAISE EXCEPTION 'Invalid customer projection transition' USING ERRCODE='23514'; END IF;
  NEW.updated_at:=clock_timestamp();RETURN NEW;
END;
$$;
CREATE TRIGGER customer_projection_attempt_immutable BEFORE UPDATE ON customer_projection_attempts FOR EACH ROW EXECUTE FUNCTION protect_customer_projection();
CREATE TRIGGER customer_projection_observation_immutable BEFORE UPDATE ON customer_projection_observations FOR EACH ROW EXECUTE FUNCTION protect_customer_projection();

CREATE FUNCTION customer_projection_input_is_current(input_uuid uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT 1 FROM customer_projection_inputs i
    JOIN customer_ledger_leads l ON l.id=i.lead_id AND l.owner_id=i.owner_id AND l.business_id=i.business_id AND l.customer_id=i.person_id AND l.test_mode=i.test_mode
    JOIN customer_history_states h ON h.person_id=i.person_id AND h.owner_id=i.owner_id AND h.business_id=i.business_id AND h.test_mode=i.test_mode
    JOIN businesses b ON b.id=i.business_id AND b.owner_id=i.owner_id
    JOIN metrika_connections c ON c.business_id=i.business_id AND c.owner_id=i.owner_id
    JOIN analytics_operations g ON g.id=i.goal_operation_id AND g.owner_id=i.owner_id AND g.business_id=i.business_id AND g.source_id=c.id AND g.target_counter_id=c.counter_id
    JOIN analytics_operations n ON n.id::text=l.source->>'goalOperationId' AND n.owner_id=i.owner_id AND n.business_id=i.business_id AND n.source_id=c.id AND n.target_counter_id=c.counter_id
    WHERE i.id=input_uuid AND NOT i.test_mode AND l.status='paid' AND l.revision=i.lead_revision AND l.paid_at=i.paid_at
      AND h.classification='new' AND h.revision=i.history_revision AND h.anchor_lead_id=l.id AND h.anchor_paid_at=l.paid_at
      AND NOT EXISTS(SELECT 1 FROM customer_ledger_leads prior WHERE prior.owner_id=l.owner_id AND prior.business_id=l.business_id AND prior.customer_id=l.customer_id AND prior.test_mode=l.test_mode AND prior.status='paid' AND (prior.paid_at,prior.id)<(l.paid_at,l.id))
      AND c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp()) AND c.counter_id=i.counter_id
      AND g.kind='paid_goal' AND g.state='verified' AND g.website=b.website AND g.request_input->>'eventName'=i.event_name
      AND n.kind='lead_goal' AND n.state='verified' AND n.website=b.website AND n.provider_id::text=l.source->>'goalId'
      AND n.request_input->>'eventName'='shturman_lead_'||replace(i.business_id::text,'-','')
      AND i.source_context->>'website'=b.website AND i.source_context->>'siteVersion'=b.analytics_site_version::text
      AND i.source_context->>'connectionId'=c.id::text AND i.source_context->>'goalId'=g.provider_id::text
      AND i.source_context->>'tokenEnvelopeHash'=encode(sha256(convert_to(c.tokens_envelope,'UTF8')),'hex')
      AND l.source->>'website'=b.website AND l.source->>'siteVersion'=b.analytics_site_version::text
      AND l.source->>'connectionId'=c.id::text AND l.source->>'counterId'=c.counter_id::text
      AND i.source_context->>'tokenFingerprint'=l.source->>'tokenFingerprint'
  );
$$;
CREATE FUNCTION verify_customer_projection_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT customer_projection_input_is_current(NEW.input_id) THEN
    RAISE EXCEPTION 'Customer projection permission source is stale' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM customer_projections p JOIN customer_projection_inputs i ON i.id=p.current_input_id
    JOIN jobs j ON j.id=i.job_id AND j.owner_id=p.owner_id AND j.kind='customer_projection'
    WHERE p.id=NEW.projection_id AND p.latest_attempt_id=NEW.id AND p.state='sending' AND p.authorized_once
      AND i.id=NEW.input_id AND i.input_hash=NEW.request_hash AND i.job_id=NEW.job_id AND j.state='running'
      AND j.lease_token=NEW.lease_token AND j.lease_until>clock_timestamp()) THEN
    RAISE EXCEPTION 'Customer projection permission needs a live matching job' USING ERRCODE='23514';
  END IF;
  IF NEW.attempt_no<>(SELECT count(*) FROM customer_projection_attempts WHERE projection_id=NEW.projection_id) OR
    EXISTS(SELECT 1 FROM customer_projection_observations WHERE projection_id=NEW.projection_id AND kind='uploaded') OR
    (NEW.attempt_no>1 AND NOT EXISTS(SELECT 1 FROM customer_projection_attempts a JOIN customer_projection_observations o ON o.attempt_id=a.id
      WHERE a.projection_id=NEW.projection_id AND a.attempt_no=NEW.attempt_no-1 AND o.kind='rejected' AND o.source='post')) THEN
    RAISE EXCEPTION 'Customer projection repeat needs a proven rejection' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER customer_projection_attempt_checked AFTER INSERT ON customer_projection_attempts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_customer_projection_attempt();
CREATE CONSTRAINT TRIGGER customer_projection_attempt_kept AFTER DELETE ON customer_projection_attempts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION keep_customer_projection_history();
CREATE CONSTRAINT TRIGGER customer_projection_observation_kept AFTER DELETE ON customer_projection_observations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION keep_customer_projection_history();

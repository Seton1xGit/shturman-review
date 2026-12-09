ALTER TABLE jobs DROP CONSTRAINT jobs_kind_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_kind_check CHECK(kind IN ('budget_review','campaign_prepare','customer_projection'));

CREATE TABLE customer_projections (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  person_id uuid NOT NULL,
  test_mode boolean NOT NULL CHECK(NOT test_mode),
  counter_id bigint NOT NULL CHECK(counter_id BETWEEN 1 AND 9007199254740991),
  current_input_id uuid NOT NULL,
  state text NOT NULL CHECK(state IN ('prepared','canceled')),
  revision integer NOT NULL CHECK(revision BETWEEN 1 AND 2147483646),
  latest_change_id uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(owner_id,business_id,person_id,test_mode,counter_id),
  UNIQUE(id,owner_id,business_id),
  UNIQUE(id,owner_id,business_id,person_id,test_mode,counter_id),
  FOREIGN KEY(business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  FOREIGN KEY(person_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_people(id,owner_id,business_id,test_mode) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE customer_projection_inputs (
  id uuid PRIMARY KEY,
  projection_id uuid NOT NULL,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  person_id uuid NOT NULL,
  test_mode boolean NOT NULL CHECK(NOT test_mode),
  counter_id bigint NOT NULL,
  generation integer NOT NULL CHECK(generation BETWEEN 1 AND 2147483646),
  lead_id uuid NOT NULL,
  lead_revision integer NOT NULL CHECK(lead_revision>0),
  history_revision integer NOT NULL CHECK(history_revision>0),
  paid_at timestamptz(3) NOT NULL,
  goal_operation_id uuid NOT NULL REFERENCES analytics_operations(id) DEFERRABLE INITIALLY DEFERRED,
  event_name text NOT NULL CHECK(event_name ~ '^shturman_first_paid_[0-9a-f]{32}$'),
  source_context jsonb NOT NULL CHECK(jsonb_typeof(source_context)='object' AND length(source_context::text)<8192),
  context_hash text NOT NULL CHECK(context_hash ~ '^[0-9a-f]{64}$'),
  payload_envelope text NOT NULL CHECK(length(payload_envelope) BETWEEN 1 AND 16384),
  input_hash text NOT NULL CHECK(input_hash ~ '^[0-9a-f]{64}$'),
  comment text NOT NULL UNIQUE CHECK(comment ~ '^[A-Za-z0-9]{1,128}$'),
  job_id uuid NOT NULL UNIQUE,
  job_kind text NOT NULL DEFAULT 'customer_projection' CHECK(job_kind='customer_projection'),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(projection_id,generation),
  UNIQUE(id,projection_id,owner_id,business_id),
  FOREIGN KEY(projection_id,owner_id,business_id,person_id,test_mode,counter_id) REFERENCES customer_projections(id,owner_id,business_id,person_id,test_mode,counter_id) ON DELETE CASCADE,
  FOREIGN KEY(lead_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_leads(id,owner_id,business_id,test_mode) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(job_id,owner_id,job_kind) REFERENCES jobs(id,owner_id,kind) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE customer_projection_changes (
  id uuid PRIMARY KEY,
  projection_id uuid NOT NULL,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  revision integer NOT NULL CHECK(revision>0),
  before_state text CHECK(before_state IN ('prepared','canceled')),
  before_input_id uuid,
  after_state text NOT NULL CHECK(after_state IN ('prepared','canceled')),
  after_input_id uuid NOT NULL,
  reason text NOT NULL CHECK(reason IN ('eligible','source_changed','history_changed','payment_changed','unconfirmed','missing_payment','goal_not_ready','identifier_missing')),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK((before_state IS NULL)=(before_input_id IS NULL)),
  UNIQUE(projection_id,revision),
  UNIQUE(id,projection_id,owner_id,business_id),
  FOREIGN KEY(projection_id,owner_id,business_id) REFERENCES customer_projections(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(before_input_id,projection_id,owner_id,business_id) REFERENCES customer_projection_inputs(id,projection_id,owner_id,business_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(after_input_id,projection_id,owner_id,business_id) REFERENCES customer_projection_inputs(id,projection_id,owner_id,business_id) DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE customer_projections ADD CONSTRAINT customer_projection_current_input FOREIGN KEY(current_input_id,id,owner_id,business_id) REFERENCES customer_projection_inputs(id,projection_id,owner_id,business_id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE customer_projections ADD CONSTRAINT customer_projection_latest_change FOREIGN KEY(latest_change_id,id,owner_id,business_id) REFERENCES customer_projection_changes(id,projection_id,owner_id,business_id) DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION protect_customer_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME<>'customer_projections' OR
    (to_jsonb(NEW)-ARRAY['state','current_input_id','revision','latest_change_id','updated_at']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['state','current_input_id','revision','latest_change_id','updated_at']) THEN
    RAISE EXCEPTION 'Customer projection input and history are immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.revision<>OLD.revision+1 OR NEW.latest_change_id=OLD.latest_change_id OR
    NOT ((OLD.state='prepared' AND NEW.state='canceled' AND NEW.current_input_id=OLD.current_input_id) OR
         (OLD.state='canceled' AND NEW.state='prepared' AND NEW.current_input_id<>OLD.current_input_id)) THEN
    RAISE EXCEPTION 'Invalid customer projection transition' USING ERRCODE='23514';
  END IF;
  NEW.updated_at:=clock_timestamp();RETURN NEW;
END;
$$;
CREATE TRIGGER customer_projection_immutable BEFORE UPDATE ON customer_projections FOR EACH ROW EXECUTE FUNCTION protect_customer_projection();
CREATE TRIGGER customer_projection_input_immutable BEFORE UPDATE ON customer_projection_inputs FOR EACH ROW EXECUTE FUNCTION protect_customer_projection();
CREATE TRIGGER customer_projection_change_immutable BEFORE UPDATE ON customer_projection_changes FOR EACH ROW EXECUTE FUNCTION protect_customer_projection();

CREATE FUNCTION verify_customer_projection_input() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM customer_projections p JOIN jobs j ON j.id=NEW.job_id AND j.owner_id=NEW.owner_id AND j.kind=NEW.job_kind
    WHERE p.id=NEW.projection_id AND p.current_input_id=NEW.id AND p.state='prepared'
    AND j.payload=jsonb_build_object('projectionId',NEW.projection_id::text,'inputId',NEW.id::text) AND j.state IN ('pending','running')) THEN
    RAISE EXCEPTION 'Customer projection needs its current input and own job' USING ERRCODE='23514';
  END IF;
  IF NEW.event_name<>'shturman_first_paid_'||replace(NEW.business_id::text,'-','') OR NOT EXISTS(
    SELECT 1 FROM customer_ledger_leads l JOIN customer_history_states h ON h.person_id=l.customer_id AND h.owner_id=l.owner_id AND h.business_id=l.business_id AND h.test_mode=l.test_mode
    JOIN businesses b ON b.id=l.business_id AND b.owner_id=l.owner_id
    JOIN metrika_connections c ON c.business_id=b.id AND c.owner_id=b.owner_id
    JOIN analytics_operations o ON o.id=NEW.goal_operation_id AND o.owner_id=b.owner_id AND o.business_id=b.id AND o.kind='paid_goal' AND o.state='verified'
      AND o.source_id=c.id AND o.target_counter_id=c.counter_id AND o.website=b.website
    WHERE l.id=NEW.lead_id AND l.owner_id=NEW.owner_id AND l.business_id=NEW.business_id AND l.customer_id=NEW.person_id AND NOT l.test_mode
      AND l.status='paid' AND l.revision=NEW.lead_revision AND l.paid_at=NEW.paid_at AND l.paid_at<=clock_timestamp()
      AND h.classification='new' AND h.revision=NEW.history_revision AND h.anchor_lead_id=l.id AND h.anchor_paid_at=l.paid_at
      AND NOT EXISTS(SELECT 1 FROM customer_ledger_leads prior WHERE prior.owner_id=l.owner_id AND prior.business_id=l.business_id AND prior.customer_id=l.customer_id AND prior.test_mode=l.test_mode AND prior.status='paid' AND (prior.paid_at,prior.id)<(l.paid_at,l.id))
      AND c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp()) AND c.counter_id=NEW.counter_id
      AND o.request_input->>'eventName'=NEW.event_name AND NEW.source_context->>'website'=b.website
      AND NEW.source_context->>'siteVersion'=b.analytics_site_version::text AND NEW.source_context->>'connectionId'=c.id::text
      AND NEW.source_context->>'tokenFingerprint'=l.source->>'tokenFingerprint'
  ) THEN RAISE EXCEPTION 'Customer projection source or first payment is stale' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER customer_projection_input_checked AFTER INSERT ON customer_projection_inputs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_customer_projection_input();

CREATE FUNCTION verify_customer_projection_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p customer_projections; c customer_projection_changes; previous customer_projection_changes; i customer_projection_inputs; prior_input customer_projection_inputs;
BEGIN
  IF TG_TABLE_NAME='customer_projections' THEN
    SELECT * INTO p FROM customer_projections WHERE id=NEW.id;
  ELSE
    SELECT * INTO p FROM customer_projections WHERE id=NEW.projection_id;
  END IF;
  SELECT * INTO c FROM customer_projection_changes WHERE id=p.latest_change_id;
  IF NOT FOUND OR c.revision<>p.revision OR c.after_state<>p.state OR c.after_input_id<>p.current_input_id OR
    p.revision<>(SELECT max(revision) FROM customer_projection_changes WHERE projection_id=p.id) THEN
    RAISE EXCEPTION 'Customer projection state needs matching history' USING ERRCODE='23514';
  END IF;
  SELECT * INTO i FROM customer_projection_inputs WHERE id=p.current_input_id;
  IF p.revision=1 THEN
    IF c.before_state IS NOT NULL OR c.after_state<>'prepared' OR i.generation<>1 THEN RAISE EXCEPTION 'Invalid initial customer projection' USING ERRCODE='23514'; END IF;
  ELSE
    SELECT * INTO previous FROM customer_projection_changes WHERE projection_id=p.id AND revision=p.revision-1;
    IF NOT FOUND OR (c.before_state,c.before_input_id) IS DISTINCT FROM (previous.after_state,previous.after_input_id) THEN RAISE EXCEPTION 'Customer projection history differs' USING ERRCODE='23514'; END IF;
    IF c.after_input_id<>c.before_input_id THEN
      SELECT * INTO prior_input FROM customer_projection_inputs WHERE id=c.before_input_id;
      IF c.before_state<>'canceled' OR c.after_state<>'prepared' OR i.generation<>prior_input.generation+1 THEN RAISE EXCEPTION 'Invalid customer projection input generation' USING ERRCODE='23514'; END IF;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER customer_projection_state_checked AFTER INSERT OR UPDATE ON customer_projections DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_customer_projection_history();
CREATE CONSTRAINT TRIGGER customer_projection_change_checked AFTER INSERT ON customer_projection_changes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_customer_projection_history();
CREATE FUNCTION keep_customer_projection_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id AND owner_id=OLD.owner_id) THEN RAISE EXCEPTION 'Customer projection history can only be removed with its business' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER customer_projection_kept AFTER DELETE ON customer_projections DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION keep_customer_projection_history();
CREATE CONSTRAINT TRIGGER customer_projection_input_kept AFTER DELETE ON customer_projection_inputs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION keep_customer_projection_history();
CREATE CONSTRAINT TRIGGER customer_projection_change_kept AFTER DELETE ON customer_projection_changes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION keep_customer_projection_history();

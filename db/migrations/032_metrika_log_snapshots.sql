ALTER TABLE jobs DROP CONSTRAINT jobs_kind_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_kind_check CHECK(kind IN ('budget_review','campaign_prepare','customer_projection','customer_projection_setup','metrika_log_snapshot'));

CREATE TABLE metrika_log_exports (
  id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL,
  source_context jsonb NOT NULL CHECK(jsonb_typeof(source_context)='object' AND length(source_context::text)<8192),
  source_hash text NOT NULL CHECK(source_hash ~ '^[0-9a-f]{64}$'),
  slot_hash text NOT NULL CHECK(slot_hash ~ '^[0-9a-f]{64}$'),
  generation integer NOT NULL CHECK(generation BETWEEN 1 AND 2147483646),
  counter_id bigint NOT NULL CHECK(counter_id BETWEEN 1 AND 9007199254740991),
  day date NOT NULL CHECK(day BETWEEN '2000-01-01'::date AND '2099-12-31'::date),
  source text NOT NULL CHECK(source IN ('hits','visits')),
  plan jsonb NOT NULL CHECK(jsonb_typeof(plan)='object' AND length(plan::text)<8192),
  job_id uuid NOT NULL UNIQUE,
  job_kind text NOT NULL DEFAULT 'metrika_log_snapshot' CHECK(job_kind='metrika_log_snapshot'),
  state text NOT NULL DEFAULT 'prepared' CHECK(state IN ('prepared','creating','unknown','processing','reading','complete','rejected','stale','conflict')),
  request_id text CHECK(request_id ~ '^[1-9][0-9]{0,19}$' AND request_id::numeric<=18446744073709551615),
  expected_parts jsonb CHECK(jsonb_typeof(expected_parts)='array' AND jsonb_array_length(expected_parts)<=100),
  completed_at timestamptz(3), row_count integer CHECK(row_count BETWEEN 0 AND 100000),
  cleanup_state text NOT NULL DEFAULT 'pending' CHECK(cleanup_state IN ('pending','unknown','cleaned')),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK((completed_at IS NULL)=(row_count IS NULL)), CHECK(state<>'complete' OR completed_at IS NOT NULL),
  UNIQUE(id,owner_id,business_id), UNIQUE(id,owner_id,business_id,slot_hash),
  UNIQUE(owner_id,business_id,slot_hash,generation), UNIQUE(counter_id,request_id),
  FOREIGN KEY(business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  FOREIGN KEY(job_id,owner_id,job_kind) REFERENCES jobs(id,owner_id,kind) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX metrika_log_exports_scope ON metrika_log_exports(owner_id,business_id,counter_id,day,source);
CREATE UNIQUE INDEX metrika_log_one_active ON metrika_log_exports(owner_id,business_id,counter_id,day,source) WHERE state IN ('prepared','creating','unknown','processing','reading');
CREATE TABLE metrika_log_export_attempts (
  id uuid PRIMARY KEY, export_id uuid NOT NULL, owner_id text NOT NULL, business_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('create','clean')), job_id uuid NOT NULL, lease_token uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,export_id,owner_id,business_id), UNIQUE(export_id,kind,lease_token),
  FOREIGN KEY(export_id,owner_id,business_id) REFERENCES metrika_log_exports(id,owner_id,business_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX metrika_log_one_create ON metrika_log_export_attempts(export_id) WHERE kind='create';
CREATE TABLE metrika_log_export_observations (
  id uuid PRIMARY KEY, export_id uuid NOT NULL, owner_id text NOT NULL, business_id uuid NOT NULL,
  attempt_id uuid, kind text NOT NULL CHECK(kind IN ('create','clean','read')),
  response jsonb CHECK(response IS NULL OR (jsonb_typeof(response)='object' AND length(response::text)<32768)),
  observation_hash text NOT NULL CHECK(observation_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK((kind='read')=(attempt_id IS NULL)), UNIQUE(export_id,observation_hash),
  FOREIGN KEY(export_id,owner_id,business_id) REFERENCES metrika_log_exports(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(attempt_id,export_id,owner_id,business_id) REFERENCES metrika_log_export_attempts(id,export_id,owner_id,business_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE metrika_log_parts (
  export_id uuid NOT NULL, owner_id text NOT NULL, business_id uuid NOT NULL,
  part_number integer NOT NULL CHECK(part_number BETWEEN 0 AND 9999),
  bytes integer NOT NULL CHECK(bytes BETWEEN 1 AND 8388608), provider_bytes integer NOT NULL CHECK(provider_bytes BETWEEN 0 AND 8388608 AND provider_bytes<=bytes),
  sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'), row_count integer NOT NULL CHECK(row_count BETWEEN 0 AND 10000),
  payload_envelope text NOT NULL CHECK(length(payload_envelope) BETWEEN 1 AND 16777216),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(export_id,part_number),
  UNIQUE(export_id,part_number,owner_id,business_id),
  FOREIGN KEY(export_id,owner_id,business_id) REFERENCES metrika_log_exports(id,owner_id,business_id) ON DELETE CASCADE
);
CREATE TABLE metrika_log_row_keys (
  export_id uuid NOT NULL, part_number integer NOT NULL, owner_id text NOT NULL, business_id uuid NOT NULL,
  row_key text NOT NULL CHECK(row_key ~ '^[0-9a-f]{64}$'), PRIMARY KEY(export_id,row_key),
  FOREIGN KEY(export_id,part_number,owner_id,business_id) REFERENCES metrika_log_parts(export_id,part_number,owner_id,business_id) ON DELETE CASCADE
);
CREATE INDEX metrika_log_row_keys_part ON metrika_log_row_keys(export_id,part_number);
CREATE TABLE metrika_log_current (
  owner_id text NOT NULL, business_id uuid NOT NULL, slot_hash text NOT NULL, export_id uuid NOT NULL,
  PRIMARY KEY(owner_id,business_id,slot_hash),
  FOREIGN KEY(export_id,owner_id,business_id,slot_hash) REFERENCES metrika_log_exports(id,owner_id,business_id,slot_hash) ON DELETE CASCADE
);

CREATE FUNCTION protect_metrika_log_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' OR EXISTS(SELECT 1 FROM metrika_log_exports WHERE id=OLD.export_id) THEN
    RAISE EXCEPTION 'Log evidence and parts are immutable' USING ERRCODE='23514';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER metrika_log_attempt_immutable BEFORE UPDATE OR DELETE ON metrika_log_export_attempts FOR EACH ROW EXECUTE FUNCTION protect_metrika_log_record();
CREATE TRIGGER metrika_log_observation_immutable BEFORE UPDATE OR DELETE ON metrika_log_export_observations FOR EACH ROW EXECUTE FUNCTION protect_metrika_log_record();
CREATE TRIGGER metrika_log_part_immutable BEFORE UPDATE OR DELETE ON metrika_log_parts FOR EACH ROW EXECUTE FUNCTION protect_metrika_log_record();
CREATE TRIGGER metrika_log_row_immutable BEFORE UPDATE OR DELETE ON metrika_log_row_keys FOR EACH ROW EXECUTE FUNCTION protect_metrika_log_record();

CREATE FUNCTION protect_metrika_log_export() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id AND owner_id=OLD.owner_id) THEN
      RAISE EXCEPTION 'Retained log export cannot be deleted' USING ERRCODE='23514';
    END IF;
    RETURN OLD;
  END IF;
  IF (to_jsonb(NEW)-ARRAY['state','request_id','expected_parts','completed_at','row_count','cleanup_state','updated_at']) IS DISTINCT FROM
     (to_jsonb(OLD)-ARRAY['state','request_id','expected_parts','completed_at','row_count','cleanup_state','updated_at']) OR
     (OLD.request_id IS NOT NULL AND NEW.request_id IS DISTINCT FROM OLD.request_id) OR
     (OLD.expected_parts IS NOT NULL AND NEW.expected_parts IS DISTINCT FROM OLD.expected_parts) OR
     (OLD.completed_at IS NOT NULL AND ROW(NEW.completed_at,NEW.row_count) IS DISTINCT FROM ROW(OLD.completed_at,OLD.row_count)) OR
     (OLD.cleanup_state='cleaned' AND NEW.cleanup_state<>'cleaned') THEN
    RAISE EXCEPTION 'Log export identity and committed result are immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.state<>OLD.state AND NOT (
    (OLD.state='prepared' AND NEW.state IN ('creating','stale')) OR
    (OLD.state='creating' AND NEW.state IN ('unknown','processing','rejected','stale','conflict')) OR
    (OLD.state='unknown' AND NEW.state IN ('processing','rejected','stale','conflict')) OR
    (OLD.state='processing' AND NEW.state IN ('reading','rejected','stale','conflict')) OR
    (OLD.state='reading' AND NEW.state IN ('complete','rejected','stale','conflict')) OR
    (OLD.state='complete' AND NEW.state IN ('stale','conflict'))) THEN
    RAISE EXCEPTION 'Invalid log export transition' USING ERRCODE='23514';
  END IF;
  NEW.updated_at:=clock_timestamp();RETURN NEW;
END;
$$;
CREATE TRIGGER metrika_log_export_protected BEFORE UPDATE OR DELETE ON metrika_log_exports FOR EACH ROW EXECUTE FUNCTION protect_metrika_log_export();

CREATE FUNCTION protect_metrika_log_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.kind='metrika_log_snapshot' AND ROW(NEW.id,NEW.owner_id,NEW.kind,NEW.dedupe_key,NEW.payload,NEW.max_attempts,NEW.created_at)
      IS DISTINCT FROM ROW(OLD.id,OLD.owner_id,OLD.kind,OLD.dedupe_key,OLD.payload,OLD.max_attempts,OLD.created_at) THEN
      RAISE EXCEPTION 'Log job identity is immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.kind<>'metrika_log_snapshot' AND NEW.kind='metrika_log_snapshot' THEN
      RAISE EXCEPTION 'Existing job cannot become log export' USING ERRCODE='23514';
    END IF;
  END IF;
  IF TG_OP='INSERT' AND NEW.kind='metrika_log_snapshot' THEN
    IF jsonb_typeof(NEW.payload)<>'object' OR NEW.payload-'businessId'-'exportId'<>'{}'::jsonb OR
      NOT EXISTS(SELECT 1 FROM metrika_log_exports e WHERE e.job_id=NEW.id AND e.owner_id=NEW.owner_id
        AND NEW.payload=jsonb_build_object('businessId',e.business_id::text,'exportId',e.id::text)
        AND NEW.dedupe_key='metrika-log-export:'||e.id::text) THEN
      RAISE EXCEPTION 'Log job must belong to its own export' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER metrika_log_job_protected BEFORE INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION protect_metrika_log_job();

CREATE FUNCTION verify_metrika_log_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e metrika_log_exports;
BEGIN
  SELECT * INTO e FROM metrika_log_exports WHERE id=NEW.export_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id;
  IF e.id IS NULL OR NOT EXISTS(SELECT 1 FROM jobs j WHERE j.id=e.job_id AND j.id=NEW.job_id AND j.owner_id=e.owner_id
    AND j.kind='metrika_log_snapshot' AND j.payload=jsonb_build_object('businessId',e.business_id::text,'exportId',e.id::text)
    AND j.state='running' AND j.lease_token=NEW.lease_token AND j.lease_until>clock_timestamp()) OR
    (NEW.kind='create' AND (e.state<>'prepared' OR e.request_id IS NOT NULL)) OR
    (NEW.kind='clean' AND (e.state<>'complete' OR e.completed_at IS NULL OR e.request_id IS NULL)) THEN
    RAISE EXCEPTION 'Log mutation requires its current live job and snapshot' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER metrika_log_attempt_checked BEFORE INSERT ON metrika_log_export_attempts FOR EACH ROW EXECUTE FUNCTION verify_metrika_log_attempt();

CREATE FUNCTION verify_metrika_log_export() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e metrika_log_exports; part_count bigint; part_rows bigint; part_bytes bigint; keys_count bigint;
BEGIN
  SELECT * INTO e FROM metrika_log_exports WHERE id=NEW.id;
  IF e.id IS NULL THEN RETURN NULL; END IF;
  IF NOT EXISTS(SELECT 1 FROM jobs j WHERE j.id=e.job_id AND j.owner_id=e.owner_id AND j.kind=e.job_kind
    AND j.payload=jsonb_build_object('businessId',e.business_id::text,'exportId',e.id::text)) THEN
    RAISE EXCEPTION 'Log snapshot requires its own job' USING ERRCODE='23514';
  END IF;
  IF e.request_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM metrika_log_export_observations o JOIN metrika_log_export_attempts a ON a.id=o.attempt_id
    WHERE o.export_id=e.id AND o.owner_id=e.owner_id AND o.business_id=e.business_id AND o.kind='create' AND a.kind='create'
    AND o.response->>'requestId'=e.request_id AND o.response->>'counterId'=e.counter_id::text AND o.response->>'day'=e.day::text
    AND o.response->>'source'=e.source AND o.response->>'timeZone'=e.plan->>'timeZone') THEN
    RAISE EXCEPTION 'Log request number requires its own creation evidence' USING ERRCODE='23514';
  END IF;
  SELECT count(*),COALESCE(sum(row_count),0),COALESCE(sum(bytes),0) INTO part_count,part_rows,part_bytes FROM metrika_log_parts WHERE export_id=e.id;
  IF part_count>100 OR part_rows>100000 OR part_bytes>67108864 THEN RAISE EXCEPTION 'Log snapshot exceeds local capacity' USING ERRCODE='23514'; END IF;
  IF e.expected_parts IS NOT NULL AND (
    (SELECT count(DISTINCT p."partNumber") FROM jsonb_to_recordset(e.expected_parts) AS p("partNumber" integer,bytes integer))<>jsonb_array_length(e.expected_parts) OR
    EXISTS(SELECT 1 FROM jsonb_to_recordset(e.expected_parts) AS p("partNumber" integer,bytes integer) WHERE p."partNumber" IS NULL OR p."partNumber" NOT BETWEEN 0 AND 9999 OR p.bytes IS NULL OR p.bytes NOT BETWEEN 0 AND 8388608)) THEN
    RAISE EXCEPTION 'Invalid full log manifest' USING ERRCODE='23514';
  END IF;
  IF e.completed_at IS NOT NULL THEN
    SELECT count(*) INTO keys_count FROM metrika_log_row_keys WHERE export_id=e.id;
    IF e.request_id IS NULL OR e.expected_parts IS NULL OR part_count<>jsonb_array_length(e.expected_parts) OR e.row_count<>part_rows OR keys_count<>part_rows OR
      EXISTS(SELECT 1 FROM metrika_log_parts s WHERE s.export_id=e.id AND s.row_count<>(SELECT count(*) FROM metrika_log_row_keys k WHERE k.export_id=e.id AND k.part_number=s.part_number)) OR
      EXISTS(SELECT 1 FROM jsonb_to_recordset(e.expected_parts) AS p("partNumber" integer,bytes integer)
        LEFT JOIN metrika_log_parts s ON s.export_id=e.id AND s.part_number=p."partNumber" WHERE s.export_id IS NULL OR s.provider_bytes<>p.bytes) THEN
      RAISE EXCEPTION 'A full log snapshot needs every verified part and row' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER metrika_log_export_checked AFTER INSERT OR UPDATE ON metrika_log_exports DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_metrika_log_export();

CREATE FUNCTION verify_metrika_log_publication() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e metrika_log_exports; old_generation integer;
BEGIN
  SELECT * INTO e FROM metrika_log_exports WHERE id=NEW.export_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id AND slot_hash=NEW.slot_hash;
  IF e.id IS NULL OR e.state<>'complete' OR e.completed_at IS NULL OR NOT EXISTS(SELECT 1 FROM jobs j WHERE j.id=e.job_id AND j.owner_id=e.owner_id
    AND j.state='running' AND j.lease_until>clock_timestamp()) THEN
    RAISE EXCEPTION 'Publication requires a full snapshot and live job' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' THEN
    SELECT generation INTO old_generation FROM metrika_log_exports WHERE id=OLD.export_id;
    IF e.generation<old_generation THEN RAISE EXCEPTION 'Old snapshot cannot replace a newer publication' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER metrika_log_publication_checked BEFORE INSERT OR UPDATE ON metrika_log_current FOR EACH ROW EXECUTE FUNCTION verify_metrika_log_publication();

ALTER TABLE jobs DROP CONSTRAINT jobs_kind_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_kind_check CHECK(kind IN ('budget_review','campaign_prepare','customer_projection','customer_projection_setup','metrika_log_snapshot','customer_attribution'));

CREATE TABLE customer_attribution_checks (
  id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL,
  projection_id uuid NOT NULL, input_id uuid NOT NULL UNIQUE, attempt_id uuid NOT NULL,
  upload_id text NOT NULL CHECK(upload_id ~ '^[1-9][0-9]{0,19}$' AND upload_id::numeric<=18446744073709551615),
  context_hash text NOT NULL CHECK(context_hash ~ '^[a-f0-9]{64}$'),
  identifier_type text NOT NULL CHECK(identifier_type IN ('CLIENT_ID','YCLID')),
  job_id uuid NOT NULL UNIQUE, job_kind text NOT NULL DEFAULT 'customer_attribution' CHECK(job_kind='customer_attribution'),
  state text NOT NULL DEFAULT 'waiting' CHECK(state IN ('waiting','processed','linkage_failure','stale','conflict')),
  processed_receipt_id uuid,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,owner_id,business_id), UNIQUE(id,input_id,owner_id,business_id),
  FOREIGN KEY(input_id,projection_id,owner_id,business_id) REFERENCES customer_projection_inputs(id,projection_id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(attempt_id,projection_id,input_id,owner_id,business_id) REFERENCES customer_projection_attempts(id,projection_id,input_id,owner_id,business_id),
  FOREIGN KEY(job_id,owner_id,job_kind) REFERENCES jobs(id,owner_id,kind) DEFERRABLE INITIALLY DEFERRED,
  CHECK(state<>'processed' OR processed_receipt_id IS NOT NULL)
);
CREATE TABLE customer_attribution_reads (
  id uuid PRIMARY KEY, check_id uuid NOT NULL, owner_id text NOT NULL, business_id uuid NOT NULL,
  job_id uuid NOT NULL, lease_token uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(check_id,lease_token), UNIQUE(id,check_id,owner_id,business_id),
  FOREIGN KEY(check_id,owner_id,business_id) REFERENCES customer_attribution_checks(id,owner_id,business_id) ON DELETE CASCADE
);
CREATE TABLE customer_attribution_receipts (
  id uuid PRIMARY KEY, check_id uuid NOT NULL, owner_id text NOT NULL, business_id uuid NOT NULL, read_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('verified','unknown','invalid')),
  response jsonb CHECK(response IS NULL OR (jsonb_typeof(response)='object' AND length(response::text)<4096)),
  response_hash text NOT NULL CHECK(response_hash ~ '^[a-f0-9]{64}$'),
  observed_at timestamptz(3) NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),
  UNIQUE(check_id,response_hash), UNIQUE(id,check_id,owner_id,business_id),
  CHECK((kind='verified')=(response IS NOT NULL)),
  FOREIGN KEY(read_id,check_id,owner_id,business_id) REFERENCES customer_attribution_reads(id,check_id,owner_id,business_id) ON DELETE CASCADE
);
ALTER TABLE customer_attribution_checks ADD CONSTRAINT customer_attribution_processed_receipt
  FOREIGN KEY(processed_receipt_id,id,owner_id,business_id) REFERENCES customer_attribution_receipts(id,check_id,owner_id,business_id) DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION protect_customer_attribution_fact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM customer_attribution_checks WHERE id=OLD.check_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Attribution read permits and receipts are immutable' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER customer_attribution_read_immutable BEFORE UPDATE OR DELETE ON customer_attribution_reads FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_fact();
CREATE TRIGGER customer_attribution_receipt_immutable BEFORE UPDATE OR DELETE ON customer_attribution_receipts FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_fact();

CREATE FUNCTION check_customer_attribution_fact() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c customer_attribution_checks; i customer_projection_inputs; a customer_projection_attempts;
BEGIN
  SELECT * INTO c FROM customer_attribution_checks WHERE id=NEW.check_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id FOR UPDATE;
  IF c.id IS NULL THEN RAISE EXCEPTION 'Own attribution check required' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='customer_attribution_reads' THEN
    IF c.state<>'waiting' OR NOT customer_projection_input_is_current(c.input_id) OR NOT EXISTS(
      SELECT 1 FROM jobs WHERE id=c.job_id AND id=NEW.job_id AND owner_id=c.owner_id AND kind='customer_attribution'
      AND state='running' AND lease_token=NEW.lease_token AND lease_until>clock_timestamp()) THEN
      RAISE EXCEPTION 'A current live job is required for this read' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.kind='verified' THEN
    SELECT * INTO i FROM customer_projection_inputs WHERE id=c.input_id;
    SELECT * INTO a FROM customer_projection_attempts WHERE id=c.attempt_id;
    IF NEW.response->>'id' IS DISTINCT FROM c.upload_id OR NEW.response->>'comment' IS DISTINCT FROM i.comment
      OR NEW.response->>'type' IS DISTINCT FROM 'BASIC' OR NEW.response->>'client_id_type' IS DISTINCT FROM c.identifier_type
      OR NEW.response->>'source_quantity' IS DISTINCT FROM '1' OR NEW.response->>'line_quantity' IS DISTINCT FROM '1'
      OR NEW.response->>'status' NOT IN ('PREPARED','UPLOADED','EXPORTED','MATCHED','PROCESSED','LINKAGE_FAILURE')
      OR NEW.response->>'status' IS NULL OR NEW.response->>'create_time' IS NULL
      OR (NEW.response->>'create_time')::timestamptz NOT BETWEEN a.permitted_at-interval '60 seconds' AND a.permitted_at+interval '120 seconds' THEN
      RAISE EXCEPTION 'Receipt must describe its own accepted upload' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_read_checked BEFORE INSERT ON customer_attribution_reads FOR EACH ROW EXECUTE FUNCTION check_customer_attribution_fact();
CREATE TRIGGER customer_attribution_receipt_checked BEFORE INSERT ON customer_attribution_receipts FOR EACH ROW EXECUTE FUNCTION check_customer_attribution_fact();

CREATE FUNCTION protect_customer_attribution_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.state<>'waiting' OR NEW.processed_receipt_id IS NOT NULL OR NOT EXISTS(
      SELECT 1 FROM customer_projection_inputs i JOIN customer_projections p ON p.id=i.projection_id
      JOIN customer_projection_observations o ON o.input_id=i.id AND o.projection_id=p.id
      WHERE i.id=NEW.input_id AND i.owner_id=NEW.owner_id AND i.business_id=NEW.business_id AND i.projection_id=NEW.projection_id
      AND i.context_hash=NEW.context_hash AND p.current_input_id=i.id AND p.state='uploaded'
      AND o.kind='uploaded' AND o.upload_id=NEW.upload_id AND o.attempt_id=NEW.attempt_id
      AND customer_projection_input_is_current(i.id)) THEN
      RAISE EXCEPTION 'Own accepted current payment is required' USING ERRCODE='23514';
    END IF;
  ELSE
    IF (to_jsonb(NEW)-ARRAY['state','processed_receipt_id','updated_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','processed_receipt_id','updated_at'])
      OR (OLD.processed_receipt_id IS NOT NULL AND NEW.processed_receipt_id IS DISTINCT FROM OLD.processed_receipt_id)
      OR (OLD.state IN ('stale','conflict') AND NEW.state<>OLD.state)
      OR (OLD.state='processed' AND NEW.state NOT IN ('processed','stale','conflict'))
      OR (OLD.state='linkage_failure' AND NEW.state NOT IN ('linkage_failure','stale','conflict')) THEN
      RAISE EXCEPTION 'Attribution identity and published facts cannot be rewritten' USING ERRCODE='23514';
    END IF;
    IF NEW.state IN ('processed','linkage_failure') AND NEW.state IS DISTINCT FROM OLD.state THEN
      IF NOT customer_projection_input_is_current(NEW.input_id) OR NOT EXISTS(
        SELECT 1 FROM jobs WHERE id=NEW.job_id AND owner_id=NEW.owner_id AND kind='customer_attribution' AND state='running' AND lease_until>clock_timestamp())
        OR NOT EXISTS(SELECT 1 FROM customer_attribution_receipts r WHERE r.check_id=NEW.id AND r.kind='verified'
          AND ((NEW.state='processed' AND r.id=NEW.processed_receipt_id AND r.response->>'status'='PROCESSED')
            OR (NEW.state='linkage_failure' AND r.response->>'status'='LINKAGE_FAILURE'))) THEN
        RAISE EXCEPTION 'Publication requires a live job and its verified receipt' USING ERRCODE='23514';
      END IF;
    END IF;
    NEW.updated_at:=clock_timestamp();
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_check_protected BEFORE INSERT OR UPDATE ON customer_attribution_checks FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_check();

CREATE FUNCTION protect_customer_attribution_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (OLD.kind='customer_attribution' AND ROW(NEW.id,NEW.owner_id,NEW.kind,NEW.dedupe_key,NEW.payload,NEW.max_attempts,NEW.created_at)
      IS DISTINCT FROM ROW(OLD.id,OLD.owner_id,OLD.kind,OLD.dedupe_key,OLD.payload,OLD.max_attempts,OLD.created_at))
      OR (OLD.kind<>'customer_attribution' AND NEW.kind='customer_attribution') THEN
      RAISE EXCEPTION 'Attribution job identity is immutable' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.kind='customer_attribution' THEN
    IF NOT EXISTS(SELECT 1 FROM customer_attribution_checks c WHERE c.job_id=NEW.id AND c.owner_id=NEW.owner_id
      AND NEW.payload=jsonb_build_object('businessId',c.business_id::text,'checkId',c.id::text) AND NEW.dedupe_key='customer-attribution:'||c.input_id::text) THEN
      RAISE EXCEPTION 'Attribution job must belong to its own check' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_job_protected BEFORE INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_job();

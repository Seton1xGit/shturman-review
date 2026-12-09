ALTER TABLE customer_attribution_checks DROP CONSTRAINT customer_attribution_checks_state_check;
ALTER TABLE customer_attribution_checks ADD CONSTRAINT customer_attribution_checks_state_check
  CHECK(state IN ('waiting','processed','linkage_failure','stale','conflict','attention'));

CREATE TABLE customer_attribution_attention (
  id uuid PRIMARY KEY, check_id uuid NOT NULL, owner_id text NOT NULL, business_id uuid NOT NULL,
  ordinal bigint NOT NULL CHECK(ordinal>0), reason text NOT NULL CHECK(reason IN ('processing_timeout','network_failure')),
  created_at timestamptz(3) NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),
  UNIQUE(check_id,ordinal), UNIQUE(id,check_id,owner_id,business_id),
  FOREIGN KEY(check_id,owner_id,business_id) REFERENCES customer_attribution_checks(id,owner_id,business_id) ON DELETE CASCADE
);
CREATE TABLE customer_attribution_retry_windows (
  id uuid PRIMARY KEY, check_id uuid NOT NULL, owner_id text NOT NULL, business_id uuid NOT NULL,
  operation_id uuid NOT NULL, attention_id uuid NOT NULL UNIQUE,
  requested_at timestamptz(3) NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),
  UNIQUE(check_id,operation_id),
  FOREIGN KEY(attention_id,check_id,owner_id,business_id) REFERENCES customer_attribution_attention(id,check_id,owner_id,business_id) ON DELETE CASCADE
);
CREATE TRIGGER customer_attribution_attention_immutable BEFORE UPDATE OR DELETE ON customer_attribution_attention FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_fact();
CREATE TRIGGER customer_attribution_retry_immutable BEFORE UPDATE OR DELETE ON customer_attribution_retry_windows FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_fact();

CREATE FUNCTION customer_attribution_wait_deadline(check_uuid uuid) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT max(w.requested_at) FROM customer_attribution_retry_windows w WHERE w.check_id=c.id),c.created_at)+interval '24 hours'
  FROM customer_attribution_checks c WHERE c.id=check_uuid;
$$;

CREATE FUNCTION verify_customer_attribution_retry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c customer_attribution_checks; attention_uuid uuid;
BEGIN
  IF TG_TABLE_NAME='customer_attribution_attention' THEN
    IF pg_trigger_depth()<2 THEN RAISE EXCEPTION 'Attention facts are created by the check transition' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO c FROM customer_attribution_checks WHERE id=NEW.check_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id FOR UPDATE;
  SELECT id INTO attention_uuid FROM customer_attribution_attention WHERE check_id=c.id ORDER BY ordinal DESC LIMIT 1;
  IF c.id IS NULL OR c.state<>'attention' OR NEW.attention_id IS DISTINCT FROM attention_uuid
    OR NOT customer_projection_input_is_current(c.input_id) OR NOT EXISTS(SELECT 1 FROM customer_projections WHERE id=c.projection_id AND current_input_id=c.input_id AND state='uploaded')
    OR NOT EXISTS(SELECT 1 FROM jobs WHERE id=c.job_id AND owner_id=c.owner_id AND kind='customer_attribution' AND state='failed') THEN
    RAISE EXCEPTION 'Retry requires its own current stopped check' USING ERRCODE='23514';
  END IF;
  NEW.requested_at:=date_trunc('milliseconds',clock_timestamp());
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_attention_checked BEFORE INSERT ON customer_attribution_attention FOR EACH ROW EXECUTE FUNCTION verify_customer_attribution_retry();
CREATE TRIGGER customer_attribution_retry_checked BEFORE INSERT ON customer_attribution_retry_windows FOR EACH ROW EXECUTE FUNCTION verify_customer_attribution_retry();

CREATE FUNCTION protect_customer_attribution_wait() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE exhausted boolean; live_job boolean; expired boolean; attention_uuid uuid; next_ordinal bigint;
BEGIN
  IF TG_TABLE_NAME='customer_attribution_reads' THEN
    IF customer_attribution_wait_deadline(NEW.check_id)<=clock_timestamp() THEN
      RAISE EXCEPTION 'Processing wait expired before the read' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state='attention' AND OLD.state<>'attention' THEN
    SELECT state='failed' AND attempts>=max_attempts,state='running' AND lease_until>clock_timestamp() INTO exhausted,live_job
      FROM jobs WHERE id=NEW.job_id AND owner_id=NEW.owner_id AND kind='customer_attribution';
    expired:=customer_attribution_wait_deadline(NEW.id)<=clock_timestamp();
    IF OLD.state<>'waiting' OR NOT (coalesce(exhausted,false) OR (expired AND coalesce(live_job,false))) THEN
      RAISE EXCEPTION 'Stopping requires expired processing or exhausted network errors' USING ERRCODE='23514';
    END IF;
    SELECT coalesce(max(ordinal),0)+1 INTO next_ordinal FROM customer_attribution_attention WHERE check_id=NEW.id;
    INSERT INTO customer_attribution_attention(id,check_id,owner_id,business_id,ordinal,reason)
      VALUES(gen_random_uuid(),NEW.id,NEW.owner_id,NEW.business_id,next_ordinal,CASE WHEN expired THEN 'processing_timeout' ELSE 'network_failure' END);
  ELSIF OLD.state='attention' AND NEW.state='waiting' THEN
    SELECT id INTO attention_uuid FROM customer_attribution_attention WHERE check_id=NEW.id ORDER BY ordinal DESC LIMIT 1;
    IF NOT EXISTS(SELECT 1 FROM customer_attribution_retry_windows WHERE attention_id=attention_uuid AND check_id=NEW.id)
      OR NOT customer_projection_input_is_current(NEW.input_id)
      OR NOT EXISTS(SELECT 1 FROM jobs WHERE id=NEW.job_id AND owner_id=NEW.owner_id AND state='pending' AND attempts=0)
      OR customer_attribution_wait_deadline(NEW.id)<=clock_timestamp() THEN
      RAISE EXCEPTION 'Resuming requires a new explicit retry window' USING ERRCODE='23514';
    END IF;
  ELSIF OLD.state='attention' AND NEW.state NOT IN ('attention','stale','conflict') THEN
    RAISE EXCEPTION 'Stopped checks require an explicit retry' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_wait_protected BEFORE UPDATE ON customer_attribution_checks FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_wait();
CREATE TRIGGER customer_attribution_read_wait_protected BEFORE INSERT ON customer_attribution_reads FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_wait();

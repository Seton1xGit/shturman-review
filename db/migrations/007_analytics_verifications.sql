CREATE TABLE analytics_verifications (
  id uuid PRIMARY KEY,
  business_id uuid NOT NULL,
  owner_id text NOT NULL,
  connection_id uuid NOT NULL,
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  operation_id uuid NOT NULL,
  counter_id bigint NOT NULL CHECK (counter_id>0 AND counter_id<=9007199254740991),
  goal_id bigint NOT NULL CHECK (goal_id>0 AND goal_id<=9007199254740991),
  event_name text NOT NULL CHECK (event_name ~ '^shturman_check_[a-f0-9]{32}$'),
  website text NOT NULL,
  entry_url text NOT NULL CHECK (length(entry_url)<=2048),
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','confirmed')),
  claim_id uuid,
  next_check_at timestamptz NOT NULL DEFAULT now(),
  checked_at timestamptz,
  result jsonb CHECK (result IS NULL OR jsonb_typeof(result)='object'),
  error_code text CHECK (error_code IN ('unavailable','unauthorized','forbidden','quota','invalid_response','configuration_changed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '45 minutes',
  FOREIGN KEY (business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  CHECK (expires_at>created_at),
  CHECK (state<>'confirmed' OR (checked_at IS NOT NULL AND result IS NOT NULL AND error_code IS NULL))
);
CREATE INDEX analytics_verifications_latest_idx ON analytics_verifications(owner_id,business_id,created_at DESC,id);
CREATE FUNCTION protect_analytics_verification_context() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.business_id,NEW.owner_id,NEW.connection_id,NEW.source_hash,NEW.operation_id,NEW.counter_id,NEW.goal_id,NEW.event_name,NEW.website,NEW.entry_url,NEW.created_at,NEW.expires_at)
     IS DISTINCT FROM
     ROW(OLD.id,OLD.business_id,OLD.owner_id,OLD.connection_id,OLD.source_hash,OLD.operation_id,OLD.counter_id,OLD.goal_id,OLD.event_name,OLD.website,OLD.entry_url,OLD.created_at,OLD.expires_at) THEN
    RAISE EXCEPTION 'Analytics verification context is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER analytics_verification_context_immutable BEFORE UPDATE ON analytics_verifications
  FOR EACH ROW EXECUTE FUNCTION protect_analytics_verification_context();

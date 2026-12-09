CREATE TABLE analytics_operations (
  id uuid PRIMARY KEY,
  business_id uuid NOT NULL,
  owner_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('counter','check_goal','lead_goal')),
  source_id uuid NOT NULL,
  website text NOT NULL,
  target_counter_id bigint CHECK (target_counter_id>0 AND target_counter_id<=9007199254740991),
  request_input jsonb NOT NULL CHECK (jsonb_typeof(request_input)='object'),
  request_payload jsonb NOT NULL CHECK (jsonb_typeof(request_payload)='object'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'prepared' CHECK (state IN ('prepared','sending','unknown','verified','rejected','conflict','stale')),
  claim_token uuid,
  source_token_hash text CHECK (source_token_hash ~ '^[0-9a-f]{64}$'),
  may_have_applied boolean NOT NULL DEFAULT false,
  provider_id bigint CHECK (provider_id>0 AND provider_id<=9007199254740991),
  reason text NOT NULL DEFAULT 'prepared' CHECK (reason IN ('prepared','sending','unknown','verified','rejected','conflict','source_changed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  UNIQUE (business_id,source_id,kind),
  CHECK ((kind='counter') = (target_counter_id IS NULL)),
  CHECK (state<>'prepared' OR (claim_token IS NULL AND NOT may_have_applied)),
  CHECK (state NOT IN ('sending','unknown','verified','conflict') OR (claim_token IS NOT NULL AND source_token_hash IS NOT NULL AND may_have_applied)),
  CHECK (state<>'verified' OR provider_id IS NOT NULL),
  CHECK (state<>'rejected' OR NOT may_have_applied)
);
CREATE INDEX analytics_operations_owner_idx ON analytics_operations(owner_id,business_id,created_at);
-- Unknown changes remain barriers after reconnecting, including when their source is stale.
CREATE UNIQUE INDEX analytics_uncertain_counter_idx ON analytics_operations(business_id)
  WHERE kind='counter' AND may_have_applied;
CREATE UNIQUE INDEX analytics_uncertain_goal_idx ON analytics_operations(business_id,target_counter_id,kind)
  WHERE kind<>'counter' AND may_have_applied AND state<>'verified';

CREATE FUNCTION protect_analytics_intent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.business_id,NEW.owner_id,NEW.kind,NEW.source_id,NEW.website,NEW.target_counter_id,NEW.request_input,NEW.request_payload,NEW.request_hash,NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id,OLD.business_id,OLD.owner_id,OLD.kind,OLD.source_id,OLD.website,OLD.target_counter_id,OLD.request_input,OLD.request_payload,OLD.request_hash,OLD.created_at) THEN
    RAISE EXCEPTION 'Analytics intent is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER analytics_intent_immutable BEFORE UPDATE ON analytics_operations
  FOR EACH ROW EXECUTE FUNCTION protect_analytics_intent();

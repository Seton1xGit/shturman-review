ALTER TABLE campaign_publications ADD CONSTRAINT campaign_publications_execution_owner UNIQUE(id,owner_id);
CREATE TABLE campaign_executions (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  publication_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  source_hash text NOT NULL,
  connection_id uuid NOT NULL,
  connection_version uuid NOT NULL,
  request_hash text NOT NULL,
  lease_token uuid,
  lease_until timestamptz,
  cancel_requested boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(publication_id,owner_id) REFERENCES campaign_publications(id,owner_id) ON DELETE CASCADE,
  UNIQUE(owner_id,operation_id),
  CHECK ((lease_token IS NULL)=(lease_until IS NULL))
);
CREATE UNIQUE INDEX campaign_executions_active_publication ON campaign_executions(publication_id) WHERE active;
CREATE TABLE campaign_execution_steps (
  id uuid PRIMARY KEY,
  execution_id uuid NOT NULL REFERENCES campaign_executions(id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK(ordinal>=0),
  channel text NOT NULL CHECK(channel IN ('search','network')),
  kind text NOT NULL CHECK(kind IN ('create_campaign','suspend_campaign')),
  marker text NOT NULL CHECK(length(marker) BETWEEN 1 AND 255),
  params jsonb,
  params_hash text,
  state text NOT NULL DEFAULT 'prepared' CHECK(state IN ('prepared','dispatch_possible','applied','rejected','unknown','verified','cancelled')),
  dispatch_id uuid UNIQUE,
  dispatched_at timestamptz,
  provider_id bigint CHECK(provider_id BETWEEN 1 AND 9007199254740991),
  observations_pending boolean NOT NULL DEFAULT false,
  verification jsonb,
  UNIQUE(execution_id,ordinal), UNIQUE(execution_id,channel,kind), UNIQUE(id,dispatch_id),
  CHECK((params IS NULL)=(params_hash IS NULL)),
  CHECK(params IS NULL OR jsonb_typeof(params)='object'),
  CHECK(kind<>'create_campaign' OR params IS NOT NULL),
  CHECK((dispatch_id IS NULL)=(state IN ('prepared','cancelled'))),
  CHECK((dispatch_id IS NULL)=(dispatched_at IS NULL)),
  CHECK(state NOT IN ('applied','verified') OR provider_id IS NOT NULL),
  CHECK(state<>'verified' OR verification IS NOT NULL)
);
CREATE TABLE campaign_execution_observations (
  id uuid PRIMARY KEY,
  step_id uuid NOT NULL,
  dispatch_id uuid NOT NULL,
  result jsonb NOT NULL CHECK(jsonb_typeof(result)='object'),
  result_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(step_id,dispatch_id) REFERENCES campaign_execution_steps(id,dispatch_id) ON DELETE CASCADE,
  UNIQUE(dispatch_id,result_hash)
);
CREATE FUNCTION keep_campaign_execution_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.owner_id,NEW.publication_id,NEW.operation_id,NEW.source_hash,NEW.connection_id,NEW.connection_version,NEW.request_hash,NEW.created_at)
    IS DISTINCT FROM ROW(OLD.id,OLD.owner_id,OLD.publication_id,OLD.operation_id,OLD.source_hash,OLD.connection_id,OLD.connection_version,OLD.request_hash,OLD.created_at)
    OR (OLD.cancel_requested AND NOT NEW.cancel_requested) OR (NOT OLD.active AND NEW.active) THEN
    RAISE EXCEPTION 'Execution identity is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER campaign_execution_identity BEFORE UPDATE ON campaign_executions FOR EACH ROW EXECUTE FUNCTION keep_campaign_execution_identity();
CREATE FUNCTION keep_campaign_execution_step() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.execution_id,NEW.ordinal,NEW.channel,NEW.kind,NEW.marker)
    IS DISTINCT FROM ROW(OLD.id,OLD.execution_id,OLD.ordinal,OLD.channel,OLD.kind,OLD.marker)
    OR (OLD.params IS NOT NULL AND ROW(NEW.params,NEW.params_hash) IS DISTINCT FROM ROW(OLD.params,OLD.params_hash))
    OR (OLD.dispatch_id IS NOT NULL AND ROW(NEW.dispatch_id,NEW.dispatched_at) IS DISTINCT FROM ROW(OLD.dispatch_id,OLD.dispatched_at))
    OR (OLD.state<>'prepared' AND NEW.state='prepared') THEN
    RAISE EXCEPTION 'Execution request or dispatch cannot be rewritten' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER campaign_execution_step_identity BEFORE UPDATE ON campaign_execution_steps FOR EACH ROW EXECUTE FUNCTION keep_campaign_execution_step();
CREATE FUNCTION keep_campaign_execution_observation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Execution observation is immutable' USING ERRCODE='23514';
END $$;
CREATE TRIGGER campaign_execution_observation_identity BEFORE UPDATE ON campaign_execution_observations FOR EACH ROW EXECUTE FUNCTION keep_campaign_execution_observation();

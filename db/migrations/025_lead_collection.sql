CREATE TABLE lead_collection_sources (
  id uuid PRIMARY KEY,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  test_mode boolean NOT NULL,
  origin text NOT NULL CHECK(length(origin) BETWEEN 1 AND 2048),
  state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','disabled')),
  context_hash text NOT NULL CHECK(context_hash ~ '^[0-9a-f]{64}$'),
  context_data jsonb NOT NULL CHECK(jsonb_typeof(context_data)='object' AND length(context_data::text)<8192),
  key_digest text NOT NULL CHECK(key_digest ~ '^[0-9a-f]{64}$'),
  key_envelope text NOT NULL CHECK(length(key_envelope) BETWEEN 1 AND 4096),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  UNIQUE(id,owner_id,business_id)
);
CREATE UNIQUE INDEX one_active_lead_source ON lead_collection_sources(business_id,test_mode) WHERE state='active';
CREATE TABLE lead_collection_commands (
  owner_id text NOT NULL,
  operation_id uuid NOT NULL,
  business_id uuid NOT NULL,
  source_id uuid NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,operation_id),
  FOREIGN KEY(source_id,owner_id,business_id) REFERENCES lead_collection_sources(id,owner_id,business_id) ON DELETE CASCADE
);
CREATE TABLE lead_collection_limits (
  business_id uuid NOT NULL,
  owner_id text NOT NULL,
  test_mode boolean NOT NULL,
  window_start timestamptz NOT NULL,
  window_count integer NOT NULL CHECK(window_count BETWEEN 1 AND 120),
  day date NOT NULL,
  day_count integer NOT NULL CHECK(day_count BETWEEN 0 AND 500),
  PRIMARY KEY(business_id,test_mode),
  FOREIGN KEY(business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE
);
CREATE FUNCTION protect_lead_collection_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.sequence,NEW.owner_id,NEW.business_id,NEW.test_mode,NEW.origin,NEW.context_hash,NEW.context_data,NEW.key_digest,NEW.key_envelope,NEW.created_at)
    IS DISTINCT FROM ROW(OLD.id,OLD.sequence,OLD.owner_id,OLD.business_id,OLD.test_mode,OLD.origin,OLD.context_hash,OLD.context_data,OLD.key_digest,OLD.key_envelope,OLD.created_at)
    OR (OLD.state='disabled' AND NEW.state<>'disabled') THEN
    RAISE EXCEPTION 'Lead source identity is immutable and cannot be reenabled' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER lead_source_immutable BEFORE UPDATE ON lead_collection_sources FOR EACH ROW EXECUTE FUNCTION protect_lead_collection_source();
CREATE TRIGGER lead_collection_command_immutable BEFORE UPDATE ON lead_collection_commands FOR EACH ROW EXECUTE FUNCTION protect_customer_ledger_append_only();

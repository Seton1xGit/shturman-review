ALTER TABLE campaign_drafts ADD CONSTRAINT campaign_drafts_publication_identity UNIQUE (id, plan_id, business_id, owner_id);

CREATE TABLE campaign_publications (
  id uuid PRIMARY KEY,
  operation_id uuid NOT NULL,
  owner_id text NOT NULL,
  plan_id uuid NOT NULL,
  business_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  draft_revision integer NOT NULL CHECK (draft_revision > 0),
  connection_id uuid NOT NULL,
  client_id text NOT NULL CHECK (client_id ~ '^[1-9][0-9]{0,15}$'),
  connection_source_hash text NOT NULL CHECK (connection_source_hash ~ '^[0-9a-f]{64}$'),
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot)='object' AND snapshot ?& ARRAY['version','business','draft','budget'] AND snapshot->>'version'='1'),
  state text NOT NULL DEFAULT 'prepared' CHECK (state='prepared'),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (plan_id, owner_id, business_id) REFERENCES budget_plans(id, owner_id, business_id) ON DELETE CASCADE,
  FOREIGN KEY (draft_id, plan_id, business_id, owner_id) REFERENCES campaign_drafts(id, plan_id, business_id, owner_id) ON DELETE CASCADE,
  UNIQUE (owner_id, operation_id),
  UNIQUE (draft_id, draft_revision, source_hash)
);
CREATE INDEX campaign_publications_owner_idx ON campaign_publications(owner_id, created_at DESC);

-- Connection IDs are replaced during reconnect. Validate on insert without a
-- historical foreign key that would prevent replacing the live connection.
CREATE FUNCTION validate_campaign_publication_connection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM direct_connections
    WHERE owner_id=NEW.owner_id AND id=NEW.connection_id AND client_id=NEW.client_id
      AND status='connected' AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp())
      AND encode(sha256(convert_to(tokens_envelope,'UTF8')),'hex')=NEW.connection_source_hash
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Publication connection does not belong to the current owner and account' USING ERRCODE='23503';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER campaign_publications_connection BEFORE INSERT ON campaign_publications FOR EACH ROW EXECUTE FUNCTION validate_campaign_publication_connection();

CREATE FUNCTION keep_campaign_publication_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A prepared publication snapshot cannot be rewritten' USING ERRCODE='23514';
END $$;
CREATE TRIGGER campaign_publications_immutable BEFORE UPDATE ON campaign_publications FOR EACH ROW EXECUTE FUNCTION keep_campaign_publication_immutable();

ALTER TABLE direct_connections ADD COLUMN publication_version uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE campaign_publications ADD COLUMN connection_version uuid NOT NULL DEFAULT gen_random_uuid();

CREATE FUNCTION change_direct_publication_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.owner_id,NEW.client_id,NEW.login,NEW.currency,NEW.account_type,NEW.status,NEW.tokens_envelope,NEW.token_expires_at)
    IS DISTINCT FROM ROW(OLD.id,OLD.owner_id,OLD.client_id,OLD.login,OLD.currency,OLD.account_type,OLD.status,OLD.tokens_envelope,OLD.token_expires_at) THEN
    NEW.publication_version := gen_random_uuid();
  ELSE
    NEW.publication_version := OLD.publication_version;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER direct_connections_publication_version BEFORE UPDATE ON direct_connections FOR EACH ROW EXECUTE FUNCTION change_direct_publication_version();

CREATE OR REPLACE FUNCTION validate_campaign_publication_connection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM direct_connections
    WHERE owner_id=NEW.owner_id AND id=NEW.connection_id AND client_id=NEW.client_id
      AND publication_version=NEW.connection_version
      AND status='connected' AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp())
      AND encode(sha256(convert_to(tokens_envelope,'UTF8')),'hex')=NEW.connection_source_hash
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Publication connection does not belong to the current owner and account version' USING ERRCODE='23503';
  END IF;
  RETURN NEW;
END $$;

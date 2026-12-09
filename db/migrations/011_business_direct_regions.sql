CREATE TABLE business_direct_regions (
  business_id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  connection_version uuid NOT NULL,
  regions jsonb NOT NULL CHECK (jsonb_typeof(regions)='array' AND jsonb_array_length(regions) BETWEEN 1 AND 50),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id, owner_id) REFERENCES businesses(id, owner_id) ON DELETE CASCADE
);

CREATE TABLE business_direct_region_operations (
  owner_id text NOT NULL,
  operation_id uuid NOT NULL,
  business_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  result jsonb NOT NULL CHECK (jsonb_typeof(result)='object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, operation_id),
  FOREIGN KEY (business_id, owner_id) REFERENCES businesses(id, owner_id) ON DELETE CASCADE
);

CREATE FUNCTION validate_business_region_connection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM direct_connections WHERE owner_id=NEW.owner_id
    AND publication_version=NEW.connection_version AND status='connected'
    AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Region selection requires the current connected account' USING ERRCODE='23503';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER business_direct_regions_connection BEFORE INSERT OR UPDATE ON business_direct_regions
  FOR EACH ROW EXECUTE FUNCTION validate_business_region_connection();

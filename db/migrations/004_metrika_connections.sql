CREATE TABLE metrika_connection_attempts (
  business_id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  id uuid NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('pending','exchanging','review','confirmed','failed')),
  verifier_envelope text,
  tokens_envelope text,
  counters jsonb,
  token_expires_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  CHECK ((state='pending') = (verifier_envelope IS NOT NULL)),
  CHECK ((state='review') = (tokens_envelope IS NOT NULL)),
  CHECK (state <> 'review' OR jsonb_typeof(counters)='array')
);
CREATE TABLE metrika_connections (
  business_id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  id uuid NOT NULL UNIQUE,
  counter_id bigint NOT NULL CHECK (counter_id>0 AND counter_id<=9007199254740991),
  counter_name text NOT NULL,
  site text NOT NULL,
  time_zone_name text NOT NULL,
  permission text NOT NULL CHECK (permission IN ('own','edit')),
  status text NOT NULL CHECK (status IN ('connected','disconnected')),
  tokens_envelope text,
  token_expires_at timestamptz,
  verified_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  CHECK ((status='connected') = (tokens_envelope IS NOT NULL))
);
CREATE INDEX metrika_connections_owner_idx ON metrika_connections(owner_id);

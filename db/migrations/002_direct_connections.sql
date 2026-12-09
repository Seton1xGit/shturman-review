CREATE TABLE direct_connection_attempts (
  owner_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  id uuid NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('pending','exchanging','review','confirmed','failed')),
  verifier_envelope text,
  tokens_envelope text,
  account jsonb,
  token_expires_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((state = 'pending') = (verifier_envelope IS NOT NULL)),
  CHECK ((state = 'review') = (tokens_envelope IS NOT NULL)),
  CHECK (state <> 'review' OR account IS NOT NULL)
);

CREATE TABLE direct_connections (
  owner_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  id uuid NOT NULL UNIQUE,
  client_id text NOT NULL,
  login text NOT NULL,
  currency text NOT NULL,
  account_type text NOT NULL CHECK (account_type IN ('CLIENT','SUBCLIENT')),
  status text NOT NULL CHECK (status IN ('connected','disconnected')),
  tokens_envelope text,
  token_expires_at timestamptz,
  verified_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'connected') = (tokens_envelope IS NOT NULL))
);

CREATE TABLE businesses (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  name text NOT NULL,
  services text NOT NULL,
  city text NOT NULL,
  website text NOT NULL,
  offer text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, owner_id)
);
CREATE INDEX businesses_owner_idx ON businesses(owner_id);

CREATE TABLE budget_plans (
  id uuid PRIMARY KEY,
  business_id uuid NOT NULL,
  owner_id text NOT NULL,
  limit_kopecks bigint NOT NULL CHECK (limit_kopecks > 0),
  reserved_kopecks bigint NOT NULL DEFAULT 0 CHECK (reserved_kopecks >= 0),
  settled_kopecks bigint NOT NULL DEFAULT 0 CHECK (settled_kopecks >= 0),
  starts_on date NOT NULL,
  ends_on date NOT NULL CHECK (ends_on >= starts_on AND ends_on - starts_on < 90),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused','closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id, owner_id) REFERENCES businesses(id, owner_id) ON DELETE CASCADE,
  CHECK (reserved_kopecks + settled_kopecks <= limit_kopecks)
);
CREATE INDEX budget_plans_owner_idx ON budget_plans(owner_id);

CREATE TABLE budget_reservations (
  id uuid PRIMARY KEY,
  plan_id uuid NOT NULL REFERENCES budget_plans(id) ON DELETE CASCADE,
  amount_kopecks bigint NOT NULL CHECK (amount_kopecks > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_events (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  business_id uuid REFERENCES businesses(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  kind text NOT NULL,
  explanation text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, event_key)
);
CREATE INDEX audit_events_owner_idx ON audit_events(owner_id, created_at DESC);

CREATE TABLE jobs (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('budget_review')),
  dedupe_key text NOT NULL,
  payload jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','succeeded','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  run_after timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (owner_id, dedupe_key),
  CHECK ((state = 'running') = (lease_token IS NOT NULL AND lease_until IS NOT NULL))
);
CREATE INDEX jobs_pending_idx ON jobs(run_after, created_at) WHERE state IN ('pending','running');

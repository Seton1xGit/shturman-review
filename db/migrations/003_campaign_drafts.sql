ALTER TABLE budget_plans ADD CONSTRAINT budget_plans_identity UNIQUE (id, owner_id, business_id);

CREATE TABLE campaign_drafts (
  id uuid PRIMARY KEY,
  plan_id uuid NOT NULL UNIQUE,
  business_id uuid NOT NULL,
  owner_id text NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved')),
  copy jsonb NOT NULL CHECK (jsonb_typeof(copy)='object'),
  last_operation_id uuid NOT NULL,
  approved_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (plan_id, owner_id, business_id) REFERENCES budget_plans(id, owner_id, business_id) ON DELETE CASCADE,
  CHECK ((status='approved') = (approved_at IS NOT NULL))
);
CREATE INDEX campaign_drafts_owner_idx ON campaign_drafts(owner_id, updated_at DESC);

ALTER TABLE campaign_preparations ADD CONSTRAINT campaign_preparation_command_owner UNIQUE(id,owner_id,plan_id);
CREATE TABLE campaign_preparation_commands (
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  operation_id uuid NOT NULL,
  action text NOT NULL CHECK(action IN ('prepare','retry','cancel')),
  request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  plan_id uuid NOT NULL,
  preparation_id uuid NOT NULL,
  job_id uuid NOT NULL,
  job_kind text NOT NULL DEFAULT 'campaign_prepare' CHECK(job_kind='campaign_prepare'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,operation_id),
  FOREIGN KEY(preparation_id,owner_id,plan_id) REFERENCES campaign_preparations(id,owner_id,plan_id) ON DELETE CASCADE,
  FOREIGN KEY(job_id,owner_id,job_kind) REFERENCES jobs(id,owner_id,kind) DEFERRABLE INITIALLY DEFERRED
);
CREATE FUNCTION keep_campaign_preparation_command() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A preparation command cannot be rewritten' USING ERRCODE='23514';
END $$;
CREATE TRIGGER campaign_preparation_command_immutable BEFORE UPDATE ON campaign_preparation_commands
  FOR EACH ROW EXECUTE FUNCTION keep_campaign_preparation_command();

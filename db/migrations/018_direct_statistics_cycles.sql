CREATE TABLE direct_statistics_cycles (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL CHECK(ends_on>=starts_on AND ends_on-starts_on<90),
  source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
  specification jsonb NOT NULL CHECK(jsonb_typeof(specification)='object'),
  state text NOT NULL CHECK(state IN ('pending','ready','failed')),
  created_at timestamptz NOT NULL,
  deadline_at timestamptz NOT NULL CHECK(deadline_at>created_at),
  next_check_at timestamptz,
  lease_id uuid,
  lease_until timestamptz,
  snapshot jsonb,
  reason text CHECK(reason IN ('provider_error','report_expired')),
  FOREIGN KEY(business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  CHECK((lease_id IS NULL)=(lease_until IS NULL)),
  CHECK((state='pending')=(next_check_at IS NOT NULL)),
  CHECK(state='pending' OR lease_id IS NULL),
  CHECK((state='ready')=(snapshot IS NOT NULL)),
  CHECK(state<>'failed' OR reason IS NOT NULL),
  CHECK(state<>'ready' OR reason IS NULL)
);
CREATE UNIQUE INDEX direct_statistics_one_pending ON direct_statistics_cycles(owner_id,business_id,starts_on,ends_on) WHERE state='pending';
CREATE INDEX direct_statistics_previous ON direct_statistics_cycles(owner_id,business_id,starts_on,ends_on,created_at DESC) WHERE state='ready';

CREATE FUNCTION protect_direct_statistics_cycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.owner_id,NEW.business_id,NEW.starts_on,NEW.ends_on,NEW.source_hash,NEW.specification,NEW.created_at,NEW.deadline_at)
      IS DISTINCT FROM ROW(OLD.id,OLD.owner_id,OLD.business_id,OLD.starts_on,OLD.ends_on,OLD.source_hash,OLD.specification,OLD.created_at,OLD.deadline_at)
      OR OLD.state<>'pending' THEN
    RAISE EXCEPTION 'A report cycle identity or completed result cannot be rewritten' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER direct_statistics_cycle_identity BEFORE UPDATE ON direct_statistics_cycles FOR EACH ROW EXECUTE FUNCTION protect_direct_statistics_cycle();

CREATE TABLE customer_ledger_people (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  test_mode boolean NOT NULL,
  reference_digest text NOT NULL CHECK(reference_digest ~ '^[0-9a-f]{64}$'),
  reference_envelope text NOT NULL CHECK(length(reference_envelope) BETWEEN 1 AND 4096),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  UNIQUE(owner_id,business_id,test_mode,reference_digest),
  UNIQUE(id,owner_id,business_id,test_mode)
);
CREATE TABLE customer_ledger_leads (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  test_mode boolean NOT NULL,
  external_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  source jsonb NOT NULL CHECK(jsonb_typeof(source)='object'),
  payload_envelope text NOT NULL CHECK(length(payload_envelope) BETWEEN 1 AND 4096),
  event_fingerprint text NOT NULL CHECK(event_fingerprint ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'new' CHECK(status IN ('new','booked','paid','lost')),
  customer_id uuid,
  paid_at timestamptz,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  latest_change_id uuid,
  FOREIGN KEY(business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  FOREIGN KEY(customer_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_people(id,owner_id,business_id,test_mode),
  UNIQUE(business_id,test_mode,external_id),
  UNIQUE(id,owner_id,business_id,test_mode),
  CHECK((status='paid' AND customer_id IS NOT NULL AND paid_at IS NOT NULL) OR (status<>'paid' AND customer_id IS NULL AND paid_at IS NULL)),
  CHECK(paid_at IS NULL OR paid_at>=occurred_at),
  CHECK((revision=1)=(latest_change_id IS NULL))
);
CREATE INDEX customer_leads_page ON customer_ledger_leads(owner_id,business_id,test_mode,received_at DESC,id DESC);
CREATE INDEX customer_leads_person ON customer_ledger_leads(customer_id,paid_at,id) WHERE status='paid';
CREATE TABLE customer_ledger_changes (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  test_mode boolean NOT NULL,
  lead_id uuid NOT NULL,
  revision integer NOT NULL CHECK(revision>=2),
  kind text NOT NULL CHECK(kind IN ('set_status','confirm_paid','undo')),
  before_status text NOT NULL CHECK(before_status IN ('new','booked','paid','lost')),
  before_customer_id uuid,
  before_paid_at timestamptz,
  after_status text NOT NULL CHECK(after_status IN ('new','booked','paid','lost')),
  after_customer_id uuid,
  after_paid_at timestamptz,
  undo_of uuid,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(lead_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_leads(id,owner_id,business_id,test_mode) ON DELETE CASCADE,
  FOREIGN KEY(before_customer_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_people(id,owner_id,business_id,test_mode),
  FOREIGN KEY(after_customer_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_people(id,owner_id,business_id,test_mode),
  UNIQUE(lead_id,revision),
  UNIQUE(id,lead_id,owner_id,business_id,test_mode),
  UNIQUE(id,lead_id,owner_id,business_id,test_mode,revision),
  CHECK((kind='undo')=(undo_of IS NOT NULL)),
  CHECK((before_status='paid' AND before_customer_id IS NOT NULL AND before_paid_at IS NOT NULL) OR (before_status<>'paid' AND before_customer_id IS NULL AND before_paid_at IS NULL)),
  CHECK((after_status='paid' AND after_customer_id IS NOT NULL AND after_paid_at IS NOT NULL) OR (after_status<>'paid' AND after_customer_id IS NULL AND after_paid_at IS NULL)),
  FOREIGN KEY(undo_of,lead_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_changes(id,lead_id,owner_id,business_id,test_mode) DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE customer_ledger_leads ADD CONSTRAINT customer_lead_latest_change
  FOREIGN KEY(latest_change_id,id,owner_id,business_id,test_mode,revision)
  REFERENCES customer_ledger_changes(id,lead_id,owner_id,business_id,test_mode,revision) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE customer_ledger_commands (
  owner_id text NOT NULL,
  operation_id uuid NOT NULL,
  business_id uuid NOT NULL,
  test_mode boolean NOT NULL,
  lead_id uuid NOT NULL,
  action text NOT NULL CHECK(action IN ('receive','set_status','confirm_paid','undo')),
  request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,operation_id),
  FOREIGN KEY(lead_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_leads(id,owner_id,business_id,test_mode) ON DELETE CASCADE
);
CREATE FUNCTION protect_customer_ledger_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Customer ledger identity and history are immutable' USING ERRCODE='23514'; END;
$$;
CREATE TRIGGER customer_person_immutable BEFORE UPDATE ON customer_ledger_people FOR EACH ROW EXECUTE FUNCTION protect_customer_ledger_append_only();
CREATE TRIGGER customer_change_immutable BEFORE UPDATE ON customer_ledger_changes FOR EACH ROW EXECUTE FUNCTION protect_customer_ledger_append_only();
CREATE TRIGGER customer_command_immutable BEFORE UPDATE ON customer_ledger_commands FOR EACH ROW EXECUTE FUNCTION protect_customer_ledger_append_only();
CREATE FUNCTION protect_customer_lead() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.owner_id,NEW.business_id,NEW.test_mode,NEW.external_id,NEW.occurred_at,NEW.received_at,NEW.source,NEW.payload_envelope,NEW.event_fingerprint)
    IS DISTINCT FROM ROW(OLD.id,OLD.owner_id,OLD.business_id,OLD.test_mode,OLD.external_id,OLD.occurred_at,OLD.received_at,OLD.source,OLD.payload_envelope,OLD.event_fingerprint)
    OR NEW.revision<>OLD.revision+1 OR NEW.latest_change_id IS NULL OR NEW.latest_change_id IS NOT DISTINCT FROM OLD.latest_change_id THEN
    RAISE EXCEPTION 'Customer lead source is immutable; changes require the next revision' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_lead_protected BEFORE UPDATE ON customer_ledger_leads FOR EACH ROW EXECUTE FUNCTION protect_customer_lead();
CREATE FUNCTION verify_customer_ledger_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE l customer_ledger_leads; c customer_ledger_changes; previous customer_ledger_changes;
BEGIN
  IF TG_TABLE_NAME='customer_ledger_leads' THEN SELECT * INTO l FROM customer_ledger_leads WHERE id=NEW.id;
  ELSE SELECT * INTO l FROM customer_ledger_leads WHERE id=NEW.lead_id; END IF;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF l.revision=1 THEN RETURN NULL; END IF;
  SELECT * INTO c FROM customer_ledger_changes WHERE id=l.latest_change_id;
  IF NOT FOUND OR ROW(l.status,l.customer_id,l.paid_at) IS DISTINCT FROM ROW(c.after_status,c.after_customer_id,c.after_paid_at) THEN
    RAISE EXCEPTION 'Customer lead and history differ' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='customer_ledger_changes' THEN
    IF NEW.revision=2 THEN
      IF ROW(NEW.before_status,NEW.before_customer_id,NEW.before_paid_at) IS DISTINCT FROM ROW('new'::text,NULL::uuid,NULL::timestamptz) THEN
        RAISE EXCEPTION 'Customer history has no matching initial state' USING ERRCODE='23514';
      END IF;
    ELSE
      SELECT * INTO previous FROM customer_ledger_changes WHERE lead_id=NEW.lead_id AND revision=NEW.revision-1;
      IF NOT FOUND OR ROW(NEW.before_status,NEW.before_customer_id,NEW.before_paid_at) IS DISTINCT FROM ROW(previous.after_status,previous.after_customer_id,previous.after_paid_at) THEN
        RAISE EXCEPTION 'Customer history chain differs' USING ERRCODE='23514';
      END IF;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER customer_lead_history_consistent AFTER INSERT OR UPDATE ON customer_ledger_leads DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_customer_ledger_history();
CREATE CONSTRAINT TRIGGER customer_change_history_consistent AFTER INSERT ON customer_ledger_changes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_customer_ledger_history();

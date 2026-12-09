CREATE TABLE customer_history_states (
  person_id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  test_mode boolean NOT NULL,
  revision integer NOT NULL CHECK(revision BETWEEN 1 AND 2147483646),
  classification text NOT NULL CHECK(classification IN ('unknown','new','existing')),
  anchor_lead_id uuid,
  anchor_paid_at timestamptz(3),
  latest_change_id uuid NOT NULL,
  FOREIGN KEY(person_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_people(id,owner_id,business_id,test_mode) ON DELETE CASCADE,
  FOREIGN KEY(anchor_lead_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_leads(id,owner_id,business_id,test_mode) DEFERRABLE INITIALLY DEFERRED,
  CHECK((anchor_lead_id IS NULL)=(anchor_paid_at IS NULL)),
  CHECK(classification='unknown' OR anchor_lead_id IS NOT NULL)
);
CREATE TABLE customer_history_changes (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  test_mode boolean NOT NULL,
  person_id uuid NOT NULL,
  revision integer NOT NULL CHECK(revision BETWEEN 1 AND 2147483646),
  kind text NOT NULL CHECK(kind IN ('set_history','undo')),
  before_classification text NOT NULL CHECK(before_classification IN ('unknown','new','existing')),
  before_lead_id uuid,
  before_paid_at timestamptz(3),
  after_classification text NOT NULL CHECK(after_classification IN ('unknown','new','existing')),
  after_lead_id uuid,
  after_paid_at timestamptz(3),
  undo_of uuid,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(person_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_people(id,owner_id,business_id,test_mode) ON DELETE CASCADE,
  FOREIGN KEY(before_lead_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_leads(id,owner_id,business_id,test_mode) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(after_lead_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_leads(id,owner_id,business_id,test_mode) DEFERRABLE INITIALLY DEFERRED,
  CHECK((before_lead_id IS NULL)=(before_paid_at IS NULL)),
  CHECK((after_lead_id IS NULL)=(after_paid_at IS NULL)),
  CHECK(before_classification='unknown' OR before_lead_id IS NOT NULL),
  CHECK(after_classification='unknown' OR after_lead_id IS NOT NULL),
  CHECK((kind='undo')=(undo_of IS NOT NULL)),
  CHECK(ROW(before_classification,before_lead_id,before_paid_at) IS DISTINCT FROM ROW(after_classification,after_lead_id,after_paid_at)),
  UNIQUE(person_id,revision),
  UNIQUE(id,person_id,owner_id,business_id,test_mode),
  UNIQUE(id,person_id,owner_id,business_id,test_mode,revision),
  FOREIGN KEY(undo_of,person_id,owner_id,business_id,test_mode) REFERENCES customer_history_changes(id,person_id,owner_id,business_id,test_mode) DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE customer_history_states ADD CONSTRAINT customer_history_latest
  FOREIGN KEY(latest_change_id,person_id,owner_id,business_id,test_mode,revision)
  REFERENCES customer_history_changes(id,person_id,owner_id,business_id,test_mode,revision) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE customer_history_commands (
  owner_id text NOT NULL,
  operation_id uuid NOT NULL,
  business_id uuid NOT NULL,
  test_mode boolean NOT NULL,
  person_id uuid NOT NULL,
  change_id uuid NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  reply jsonb NOT NULL CHECK(jsonb_typeof(reply)='object'),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,operation_id),
  FOREIGN KEY(person_id,owner_id,business_id,test_mode) REFERENCES customer_ledger_people(id,owner_id,business_id,test_mode) ON DELETE CASCADE,
  FOREIGN KEY(change_id,person_id,owner_id,business_id,test_mode) REFERENCES customer_history_changes(id,person_id,owner_id,business_id,test_mode) DEFERRABLE INITIALLY DEFERRED,
  CHECK(reply->>'personId'=person_id::text AND (reply->>'testMode')::boolean=test_mode AND reply->>'latestChangeId'=change_id::text)
);
CREATE TRIGGER customer_history_change_immutable BEFORE UPDATE ON customer_history_changes FOR EACH ROW EXECUTE FUNCTION protect_customer_ledger_append_only();
CREATE TRIGGER customer_history_command_immutable BEFORE UPDATE ON customer_history_commands FOR EACH ROW EXECUTE FUNCTION protect_customer_ledger_append_only();
CREATE FUNCTION protect_customer_history_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.person_id,NEW.owner_id,NEW.business_id,NEW.test_mode) IS DISTINCT FROM ROW(OLD.person_id,OLD.owner_id,OLD.business_id,OLD.test_mode)
      OR NEW.revision<>OLD.revision+1 OR NEW.latest_change_id IS NOT DISTINCT FROM OLD.latest_change_id THEN
    RAISE EXCEPTION 'Customer history requires the next revision and change' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_history_state_protected BEFORE UPDATE ON customer_history_states FOR EACH ROW EXECUTE FUNCTION protect_customer_history_state();

CREATE FUNCTION verify_customer_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s customer_history_states; c customer_history_changes; previous customer_history_changes; first_payment customer_ledger_leads;
BEGIN
  SELECT * INTO s FROM customer_history_states WHERE person_id=NEW.person_id;
  IF NOT FOUND THEN
    IF EXISTS(SELECT 1 FROM customer_ledger_people WHERE id=NEW.person_id) THEN RAISE EXCEPTION 'Customer history state is missing' USING ERRCODE='23514'; END IF;
    RETURN NULL;
  END IF;
  SELECT * INTO c FROM customer_history_changes WHERE id=s.latest_change_id;
  IF NOT FOUND OR ROW(s.classification,s.anchor_lead_id,s.anchor_paid_at) IS DISTINCT FROM ROW(c.after_classification,c.after_lead_id,c.after_paid_at) THEN
    RAISE EXCEPTION 'Customer history state differs from its change' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='customer_history_changes' THEN
    IF NEW.revision>s.revision OR (NEW.revision=s.revision AND NEW.id<>s.latest_change_id) THEN
      RAISE EXCEPTION 'Customer history change was not applied' USING ERRCODE='23514';
    END IF;
    IF NEW.revision=1 THEN
      IF ROW(NEW.before_classification,NEW.before_lead_id,NEW.before_paid_at) IS DISTINCT FROM ROW('unknown'::text,NULL::uuid,NULL::timestamptz) OR NEW.kind='undo' THEN
        RAISE EXCEPTION 'Customer history has an invalid initial state' USING ERRCODE='23514';
      END IF;
    ELSE
      SELECT * INTO previous FROM customer_history_changes WHERE person_id=NEW.person_id AND revision=NEW.revision-1;
      IF NOT FOUND OR ROW(NEW.before_classification,NEW.before_lead_id,NEW.before_paid_at) IS DISTINCT FROM ROW(previous.after_classification,previous.after_lead_id,previous.after_paid_at) THEN
        RAISE EXCEPTION 'Customer history chain differs' USING ERRCODE='23514';
      END IF;
      IF NEW.kind='undo' AND (NEW.undo_of IS DISTINCT FROM previous.id OR ROW(NEW.after_classification,NEW.after_lead_id,NEW.after_paid_at) IS DISTINCT FROM ROW(previous.before_classification,previous.before_lead_id,previous.before_paid_at)) THEN
        RAISE EXCEPTION 'Customer history undo does not restore the last change' USING ERRCODE='23514';
      END IF;
    END IF;
    IF NEW.kind='set_history' THEN
      SELECT * INTO first_payment FROM customer_ledger_leads WHERE owner_id=NEW.owner_id AND business_id=NEW.business_id AND test_mode=NEW.test_mode AND customer_id=NEW.person_id AND status='paid' ORDER BY paid_at,id LIMIT 1;
      IF NOT FOUND OR ROW(NEW.after_lead_id,NEW.after_paid_at) IS DISTINCT FROM ROW(first_payment.id,first_payment.paid_at) THEN
        RAISE EXCEPTION 'Customer history confirmation needs the current first payment' USING ERRCODE='23514';
      END IF;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER customer_history_state_consistent AFTER INSERT OR UPDATE ON customer_history_states DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_customer_history();
CREATE CONSTRAINT TRIGGER customer_history_change_consistent AFTER INSERT ON customer_history_changes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_customer_history();
CREATE FUNCTION protect_customer_history_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM customer_ledger_people WHERE id=OLD.person_id) THEN RAISE EXCEPTION 'Customer history can only be removed with its person' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER customer_history_state_kept AFTER DELETE ON customer_history_states DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION protect_customer_history_deletion();
CREATE CONSTRAINT TRIGGER customer_history_change_kept AFTER DELETE ON customer_history_changes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION protect_customer_history_deletion();
CREATE CONSTRAINT TRIGGER customer_history_command_kept AFTER DELETE ON customer_history_commands DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION protect_customer_history_deletion();

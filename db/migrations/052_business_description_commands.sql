CREATE FUNCTION business_description_hash(value jsonb) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(value->>'name',value->>'services',value->>'city',value->>'website',value->>'offer')::text,'UTF8')),'hex');
$$;
CREATE FUNCTION business_description_values(value businesses) RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT jsonb_build_object('name',value.name,'services',value.services,'city',value.city,'website',value.website,'offer',value.offer);
$$;
CREATE TABLE business_description_commands (
  id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL, operation_id uuid NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  before_values jsonb NOT NULL, after_values jsonb NOT NULL,
  before_hash text NOT NULL, after_hash text NOT NULL, changed_fields text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(owner_id,business_id,operation_id),
  FOREIGN KEY(business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  CHECK(before_hash=business_description_hash(before_values)),
  CHECK(after_hash=business_description_hash(after_values))
);
CREATE FUNCTION guard_business_description_command() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actual jsonb; changes text[];
BEGIN
  IF TG_OP<>'INSERT' THEN
    IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Business description history is immutable' USING ERRCODE='23514';
  END IF;
  PERFORM id FROM "user" WHERE id=NEW.owner_id FOR KEY SHARE;
  SELECT business_description_values(b) INTO actual FROM businesses b WHERE id=NEW.business_id AND owner_id=NEW.owner_id FOR UPDATE;
  IF NOT FOUND OR actual IS DISTINCT FROM NEW.after_values THEN
    RAISE EXCEPTION 'Description command needs current own business' USING ERRCODE='23514';
  END IF;
  IF jsonb_typeof(NEW.before_values)<>'object' OR
    (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(NEW.before_values) k) IS DISTINCT FROM ARRAY['city','name','offer','services','website']::text[] OR
    EXISTS(SELECT 1 FROM jsonb_each(NEW.before_values) WHERE jsonb_typeof(value)<>'string') THEN
    RAISE EXCEPTION 'Description command needs exact previous fields' USING ERRCODE='23514';
  END IF;
  SELECT coalesce(array_agg(k ORDER BY ord),'{}'::text[]) INTO changes
    FROM unnest(ARRAY['name','services','city','website','offer']) WITH ORDINALITY AS keys(k,ord)
    WHERE NEW.before_values->k IS DISTINCT FROM NEW.after_values->k;
  IF changes IS DISTINCT FROM NEW.changed_fields THEN
    RAISE EXCEPTION 'Description changes must match fields' USING ERRCODE='23514';
  END IF;
  NEW.created_at=clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER business_description_command_guard BEFORE INSERT OR UPDATE OR DELETE ON business_description_commands FOR EACH ROW EXECUTE FUNCTION guard_business_description_command();
CREATE FUNCTION verify_business_description_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM audit_events WHERE owner_id=NEW.owner_id AND business_id=NEW.business_id
    AND event_key='business-description:'||NEW.id::text AND kind='business_description_saved'
    AND details=jsonb_build_object('commandId',NEW.id::text,'operationId',NEW.operation_id::text,'changedFields',to_jsonb(NEW.changed_fields))) THEN
    RAISE EXCEPTION 'Description command needs its audit record' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER business_description_audit AFTER INSERT ON business_description_commands DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_business_description_audit();

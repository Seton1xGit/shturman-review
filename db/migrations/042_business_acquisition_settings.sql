CREATE TABLE business_acquisition_setting_versions (
  id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL,
  revision integer NOT NULL CHECK(revision BETWEEN 1 AND 2147483646),
  previous_version_id uuid, maximum_acquisition_kopecks bigint CHECK(maximum_acquisition_kopecks>0),
  operation_id uuid NOT NULL, request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(owner_id,business_id,revision), UNIQUE(owner_id,business_id,operation_id), UNIQUE(id,owner_id,business_id),
  CHECK((revision=1)=(previous_version_id IS NULL)),
  FOREIGN KEY(business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  FOREIGN KEY(previous_version_id,owner_id,business_id) REFERENCES business_acquisition_setting_versions(id,owner_id,business_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE FUNCTION guard_business_acquisition_setting() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous business_acquisition_setting_versions;
BEGIN
  IF TG_OP<>'INSERT' THEN
    IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Acquisition setting history is immutable' USING ERRCODE='23514';
  END IF;
  PERFORM id FROM "user" WHERE id=NEW.owner_id FOR KEY SHARE;
  PERFORM id FROM businesses WHERE id=NEW.business_id AND owner_id=NEW.owner_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Own business required' USING ERRCODE='23514'; END IF;
  SELECT * INTO previous FROM business_acquisition_setting_versions WHERE owner_id=NEW.owner_id AND business_id=NEW.business_id ORDER BY revision DESC LIMIT 1;
  IF NEW.revision<>COALESCE(previous.revision,0)+1 OR NEW.previous_version_id IS DISTINCT FROM previous.id THEN
    RAISE EXCEPTION 'Acquisition setting needs exact previous revision' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER business_acquisition_setting_guard BEFORE INSERT OR UPDATE OR DELETE ON business_acquisition_setting_versions FOR EACH ROW EXECUTE FUNCTION guard_business_acquisition_setting();
CREATE FUNCTION verify_business_acquisition_setting_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM audit_events WHERE owner_id=NEW.owner_id AND business_id=NEW.business_id
    AND event_key='business-acquisition:'||NEW.id::text AND kind='business_acquisition_setting_changed'
    AND details=jsonb_build_object('versionId',NEW.id::text,'revision',NEW.revision,'maximumAcquisitionKopecks',NEW.maximum_acquisition_kopecks::text)) THEN
    RAISE EXCEPTION 'Acquisition setting needs its own audit record' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER business_acquisition_setting_audit AFTER INSERT ON business_acquisition_setting_versions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_business_acquisition_setting_audit();

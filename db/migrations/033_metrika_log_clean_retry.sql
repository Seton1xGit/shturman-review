-- Unknown cleanup outcomes require a confirmed read before a new permit.
CREATE OR REPLACE FUNCTION verify_metrika_log_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e metrika_log_exports;
BEGIN
  SELECT * INTO e FROM metrika_log_exports WHERE id=NEW.export_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id FOR UPDATE;
  IF e.id IS NULL OR NOT EXISTS(SELECT 1 FROM jobs j WHERE j.id=e.job_id AND j.id=NEW.job_id AND j.owner_id=e.owner_id
    AND j.kind='metrika_log_snapshot' AND j.payload=jsonb_build_object('businessId',e.business_id::text,'exportId',e.id::text)
    AND j.state='running' AND j.lease_token=NEW.lease_token AND j.lease_until>clock_timestamp()) OR
    (NEW.kind='create' AND (e.state<>'prepared' OR e.request_id IS NOT NULL)) OR
    (NEW.kind='clean' AND (e.state<>'complete' OR e.completed_at IS NULL OR e.request_id IS NULL OR e.cleanup_state<>'pending')) THEN
    RAISE EXCEPTION 'Log mutation requires its current live job and snapshot' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

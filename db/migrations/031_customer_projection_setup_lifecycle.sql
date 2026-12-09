-- A deleted business/person must not prevent ordinary job failure or lease recovery.
-- Identity stays immutable; ownership is required when the preparation is inserted.
CREATE OR REPLACE FUNCTION protect_customer_projection_setup_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.kind='customer_projection_setup' AND ROW(NEW.id,NEW.owner_id,NEW.kind,NEW.dedupe_key,NEW.payload,NEW.max_attempts,NEW.created_at)
       IS DISTINCT FROM ROW(OLD.id,OLD.owner_id,OLD.kind,OLD.dedupe_key,OLD.payload,OLD.max_attempts,OLD.created_at) THEN
      RAISE EXCEPTION 'Customer preparation identity is immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.kind<>'customer_projection_setup' AND NEW.kind='customer_projection_setup' THEN
      RAISE EXCEPTION 'Existing job cannot become customer preparation' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.kind='customer_projection_setup' AND TG_OP='INSERT' THEN
    IF NEW.dedupe_key IS DISTINCT FROM 'customer-projection-setup:'||(NEW.payload->>'personId')
       OR NOT EXISTS(SELECT 1 FROM customer_ledger_people p WHERE p.owner_id=NEW.owner_id
         AND p.id::text=NEW.payload->>'personId' AND p.business_id::text=NEW.payload->>'businessId' AND NOT p.test_mode) THEN
      RAISE EXCEPTION 'Customer preparation must belong to a real person of this owner and business' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

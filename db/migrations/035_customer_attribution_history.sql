CREATE FUNCTION protect_customer_attribution_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id AND owner_id=OLD.owner_id) THEN
    RAISE EXCEPTION 'Attribution history belongs to the existing business' USING ERRCODE='23514';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER customer_attribution_history_protected BEFORE DELETE ON customer_attribution_checks
  FOR EACH ROW EXECUTE FUNCTION protect_customer_attribution_history();

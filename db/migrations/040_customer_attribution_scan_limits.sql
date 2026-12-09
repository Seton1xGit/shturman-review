CREATE FUNCTION customer_attribution_scan_size_allowed(day_count bigint, row_count bigint) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT day_count BETWEEN 1 AND 512 AND row_count BETWEEN 0 AND 1000000
$$;

CREATE FUNCTION guard_customer_attribution_scan_size() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allowed boolean;
BEGIN
  IF NEW.phase='stale' THEN RETURN NEW; END IF;
  SELECT customer_attribution_scan_size_allowed(count(*),coalesce(sum(e.row_count),0)::bigint) INTO allowed
    FROM customer_attribution_days d JOIN metrika_log_exports e ON e.id=d.export_id WHERE d.plan_id=NEW.day_plan_id;
  IF NOT coalesce(allowed,false) THEN
    RAISE EXCEPTION 'Attribution scan exceeds bounded coverage limits' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_scan_size_guard BEFORE INSERT OR UPDATE ON customer_attribution_scans FOR EACH ROW EXECUTE FUNCTION guard_customer_attribution_scan_size();

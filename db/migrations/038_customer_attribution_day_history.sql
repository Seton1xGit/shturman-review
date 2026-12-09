-- Whole-business removal may visit log exports before the attribution cascade.
-- Check these references at commit, after both cascades have completed.
DO $$
DECLARE item record;
BEGIN
  FOR item IN SELECT conrelid::regclass AS target,conname FROM pg_constraint WHERE contype='f' AND
    ((conrelid='customer_attribution_days'::regclass AND confrelid='metrika_log_exports'::regclass)
    OR (conrelid='customer_attribution_day_plans'::regclass AND confrelid='customer_attribution_receipts'::regclass)) LOOP
    EXECUTE format('ALTER TABLE %s ALTER CONSTRAINT %I DEFERRABLE INITIALLY DEFERRED',item.target,item.conname);
  END LOOP;
END;
$$;

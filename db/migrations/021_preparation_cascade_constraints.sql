-- Owner deletion reaches jobs, publications and preparations by different cascade paths.
-- Keep historical references restrictive, but check their final state at transaction commit.
DO $$
DECLARE constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT conname FROM pg_constraint WHERE conrelid='campaign_preparations'::regclass AND contype='f'
      AND confrelid IN ('jobs'::regclass,'campaign_publications'::regclass,'campaign_financial_plans'::regclass,'campaign_executions'::regclass)
  LOOP
    EXECUTE format('ALTER TABLE campaign_preparations ALTER CONSTRAINT %I DEFERRABLE INITIALLY DEFERRED',constraint_name);
  END LOOP;
END $$;

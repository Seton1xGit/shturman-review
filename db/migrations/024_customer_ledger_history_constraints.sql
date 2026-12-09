-- Historical person references must be checked after the entire owner/business
-- cascade, not halfway through its deletion order. Applied 023 stays unchanged.
DO $$
DECLARE link record;
BEGIN
  FOR link IN
    SELECT conrelid::regclass AS relation,conname FROM pg_constraint
    WHERE contype='f' AND confrelid='customer_ledger_people'::regclass
      AND conrelid IN ('customer_ledger_leads'::regclass,'customer_ledger_changes'::regclass)
  LOOP
    EXECUTE format('ALTER TABLE %s ALTER CONSTRAINT %I DEFERRABLE INITIALLY DEFERRED',link.relation,link.conname);
  END LOOP;
END;
$$;
ALTER TABLE customer_ledger_leads ADD CONSTRAINT customer_lead_initial_state CHECK(revision>1 OR status='new');

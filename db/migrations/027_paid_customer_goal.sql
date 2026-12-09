-- A dedicated paid-customer signal; existing check and lead goals remain separate.
ALTER TABLE analytics_operations DROP CONSTRAINT analytics_operations_kind_check;
ALTER TABLE analytics_operations ADD CONSTRAINT analytics_operations_kind_check
  CHECK (kind IN ('counter','check_goal','lead_goal','paid_goal'));

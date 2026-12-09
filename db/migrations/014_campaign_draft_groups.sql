ALTER TABLE campaign_execution_steps DROP CONSTRAINT campaign_execution_steps_kind_check;
ALTER TABLE campaign_execution_steps ADD CONSTRAINT campaign_execution_steps_kind_check
  CHECK(kind IN ('create_campaign','suspend_campaign','create_draft_group'));
ALTER TABLE campaign_execution_steps ADD CONSTRAINT campaign_draft_group_request_required
  CHECK(kind<>'create_draft_group' OR params IS NOT NULL);

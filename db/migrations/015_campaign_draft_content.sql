ALTER TABLE campaign_execution_steps DROP CONSTRAINT campaign_execution_steps_kind_check;
ALTER TABLE campaign_execution_steps ADD CONSTRAINT campaign_execution_steps_kind_check
  CHECK(kind IN ('create_campaign','suspend_campaign','create_draft_group','configure_autotargeting','create_draft_ad'));
ALTER TABLE campaign_execution_steps ADD CONSTRAINT campaign_draft_content_request_required
  CHECK(kind NOT IN ('configure_autotargeting','create_draft_ad') OR params IS NOT NULL);

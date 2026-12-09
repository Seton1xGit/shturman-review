ALTER TABLE campaign_execution_steps DROP CONSTRAINT campaign_execution_steps_provider_id_check;
ALTER TABLE campaign_execution_steps ADD CONSTRAINT campaign_execution_steps_provider_id_check
  CHECK(provider_id>=1 AND (kind='create_draft_ad' OR provider_id<=9007199254740991));

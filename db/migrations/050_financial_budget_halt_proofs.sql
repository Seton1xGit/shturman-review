-- Keep historical migrations immutable. Accept the exact financial-draft creation proof too.

CREATE OR REPLACE FUNCTION guard_budget_halt_record() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE budget_row budget_plans; c direct_statistics_cycles; x jsonb; last_id bigint:=0; ids jsonb;
BEGIN
  IF TG_OP<>'INSERT' THEN
    IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Budget halt records are immutable' USING ERRCODE='23514';
  END IF;
  PERFORM id FROM "user" WHERE id=NEW.owner_id FOR KEY SHARE;
  SELECT * INTO budget_row FROM budget_plans WHERE id=NEW.plan_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id FOR UPDATE;
  PERFORM id FROM businesses WHERE id=NEW.business_id AND owner_id=NEW.owner_id FOR SHARE;
  SELECT * INTO c FROM direct_statistics_cycles WHERE id=NEW.cycle_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id;
  IF budget_row.id IS NULL OR c.id IS NULL OR c.state<>'ready' OR c.source_hash<>NEW.source_hash
    OR budget_row.limit_kopecks<>NEW.limit_kopecks OR budget_row.starts_on<>NEW.starts_on OR budget_row.ends_on<>NEW.ends_on
    OR c.starts_on<>NEW.starts_on OR c.ends_on<>NEW.observed_until
    OR NEW.observed_until<>LEAST(budget_row.ends_on,(clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date)
    OR NEW.fetched_at IS DISTINCT FROM (c.snapshot->>'fetchedAt')::timestamptz
    OR NEW.fetched_at<clock_timestamp()-interval '5 minutes' OR NEW.fetched_at>clock_timestamp()+interval '5 seconds'
    OR NEW.cost_kopecks IS DISTINCT FROM (c.snapshot->'totals'->>'costKopecks')::bigint
    OR c.snapshot->>'includesVAT' IS DISTINCT FROM 'true' OR c.snapshot->>'includesSubscriptionDiscount' IS DISTINCT FROM 'true'
    OR c.specification->>'currency' IS DISTINCT FROM 'RUB'
    OR c.specification->'connection'->>'connectionId' IS DISTINCT FROM NEW.connection_id::text
    OR c.specification->'connection'->>'connectionVersion' IS DISTINCT FROM NEW.connection_version::text
    OR c.specification->'connection'->>'clientId' IS DISTINCT FROM NEW.client_id
    OR NOT EXISTS(SELECT 1 FROM direct_connections d WHERE d.owner_id=NEW.owner_id AND d.id=NEW.connection_id
      AND d.publication_version=NEW.connection_version AND d.client_id=NEW.client_id AND d.currency='RUB' AND d.status='connected'
      AND (d.token_expires_at IS NULL OR d.token_expires_at>clock_timestamp()))
    OR c.id IS DISTINCT FROM (SELECT id FROM direct_statistics_cycles WHERE owner_id=NEW.owner_id AND business_id=NEW.business_id
      AND starts_on=NEW.starts_on AND ends_on=NEW.observed_until AND source_hash=NEW.source_hash ORDER BY created_at DESC,id DESC LIMIT 1) THEN
    RAISE EXCEPTION 'Own current complete budget report required' USING ERRCODE='23514';
  END IF;
  FOR x IN SELECT value FROM jsonb_array_elements(NEW.campaign_ids) LOOP
    IF jsonb_typeof(x)<>'string' OR (x#>>'{}') !~ '^[1-9][0-9]{0,18}$' OR (x#>>'{}')::numeric>9223372036854775807
      OR (x#>>'{}')::bigint<=last_id THEN RAISE EXCEPTION 'Exact ordered own campaigns required' USING ERRCODE='23514'; END IF;
    last_id:=(x#>>'{}')::bigint;
  END LOOP;
  SELECT jsonb_agg(to_jsonb(value) ORDER BY value::bigint) INTO ids FROM jsonb_array_elements_text(c.specification->'campaignIds');
  IF ids IS DISTINCT FROM NEW.campaign_ids THEN RAISE EXCEPTION 'Exact report campaigns required' USING ERRCODE='23514'; END IF;
  IF (SELECT count(*) FROM campaign_publications p JOIN campaign_executions e ON e.publication_id=p.id AND e.owner_id=p.owner_id
    JOIN campaign_execution_steps s ON s.execution_id=e.id WHERE p.owner_id=NEW.owner_id AND p.business_id=NEW.business_id AND s.kind='create_campaign')>10000
    OR EXISTS(SELECT 1 FROM campaign_publications p JOIN campaign_executions e ON e.publication_id=p.id AND e.owner_id=p.owner_id
      JOIN campaign_execution_steps s ON s.execution_id=e.id WHERE p.owner_id=NEW.owner_id AND p.business_id=NEW.business_id AND s.kind='create_campaign'
      AND (s.observations_pending OR NOT COALESCE(
        (s.state IN ('prepared','cancelled') AND s.dispatch_id IS NULL AND s.provider_id IS NULL)
        OR (s.state='rejected' AND s.provider_id IS NULL)
        OR (s.state='verified' AND s.dispatch_id IS NOT NULL AND s.provider_id BETWEEN 1 AND 9007199254740991
          AND p.client_id=NEW.client_id AND ((SELECT count(*) FROM jsonb_object_keys(s.verification))=3 OR (e.mode='financial_drafts' AND (SELECT count(*) FROM jsonb_object_keys(s.verification))=4 AND s.verification->>'status'='DRAFT' AND s.verification->>'state'='OFF')) AND jsonb_typeof(s.verification->'id')='number'
          AND s.verification->>'id'=s.provider_id::text AND s.verification->'matchesRequest'='true'::jsonb
          AND s.verification->>'state' IN ('OFF','ON','SUSPENDED','ENDED','ARCHIVED')),false))) THEN
    RAISE EXCEPTION 'Current complete own campaign scope required' USING ERRCODE='23514';
  END IF;
  SELECT jsonb_agg(to_jsonb(provider_id::text) ORDER BY provider_id) INTO ids FROM (
    SELECT DISTINCT s.provider_id FROM campaign_publications p JOIN campaign_executions e ON e.publication_id=p.id AND e.owner_id=p.owner_id
      JOIN campaign_execution_steps s ON s.execution_id=e.id WHERE p.owner_id=NEW.owner_id AND p.business_id=NEW.business_id AND s.kind='create_campaign'
        AND s.state='verified' AND s.provider_id IS NOT NULL
  ) own_ids;
  IF ids IS DISTINCT FROM NEW.campaign_ids THEN RAISE EXCEPTION 'Current report scope changed' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION budget_halt_context_is_current(halt uuid, cycle uuid) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE h budget_halt_records; p budget_plans; c direct_statistics_cycles; ids jsonb;
BEGIN
  SELECT * INTO h FROM budget_halt_records WHERE id=halt;
  IF h.id IS NULL THEN RETURN false; END IF;
  PERFORM id FROM "user" WHERE id=h.owner_id FOR KEY SHARE;
  SELECT * INTO p FROM budget_plans WHERE id=h.plan_id AND owner_id=h.owner_id FOR UPDATE;
  PERFORM id FROM businesses WHERE id=h.business_id AND owner_id=h.owner_id FOR SHARE;
  SELECT * INTO c FROM direct_statistics_cycles WHERE id=cycle AND owner_id=h.owner_id AND business_id=h.business_id;
  IF p.id IS NULL OR c.id IS NULL OR c.state<>'ready' OR c.source_hash<>h.source_hash
    OR p.limit_kopecks<>h.limit_kopecks OR p.starts_on<>h.starts_on OR p.ends_on<>h.ends_on
    OR c.starts_on<>h.starts_on OR c.ends_on<>LEAST(p.ends_on,(clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date)
    OR c.snapshot->>'fetchedAt' IS NULL
    OR (c.snapshot->>'fetchedAt')::timestamptz<clock_timestamp()-interval '5 minutes'
    OR (c.snapshot->>'fetchedAt')::timestamptz>clock_timestamp()+interval '5 seconds'
    OR COALESCE((c.snapshot->'totals'->>'costKopecks')::bigint,-1)<p.limit_kopecks
    OR c.snapshot->>'includesVAT' IS DISTINCT FROM 'true' OR c.snapshot->>'includesSubscriptionDiscount' IS DISTINCT FROM 'true'
    OR c.specification->>'currency' IS DISTINCT FROM 'RUB'
    OR c.specification->'connection'->>'connectionId' IS DISTINCT FROM h.connection_id::text
    OR c.specification->'connection'->>'connectionVersion' IS DISTINCT FROM h.connection_version::text
    OR c.specification->'connection'->>'clientId' IS DISTINCT FROM h.client_id
    OR NOT EXISTS(SELECT 1 FROM direct_connections d WHERE d.id=h.connection_id AND d.owner_id=h.owner_id
      AND d.publication_version=h.connection_version AND d.client_id=h.client_id AND d.currency='RUB' AND d.status='connected'
      AND (d.token_expires_at IS NULL OR d.token_expires_at>clock_timestamp()))
    OR c.id IS DISTINCT FROM (SELECT id FROM direct_statistics_cycles WHERE owner_id=h.owner_id AND business_id=h.business_id
      AND starts_on=c.starts_on AND ends_on=c.ends_on AND source_hash=h.source_hash ORDER BY created_at DESC,id DESC LIMIT 1)
    THEN RETURN false; END IF;
  SELECT jsonb_agg(to_jsonb(value) ORDER BY value::bigint) INTO ids FROM jsonb_array_elements_text(c.specification->'campaignIds');
  IF ids IS DISTINCT FROM h.campaign_ids THEN RETURN false; END IF;
  IF (SELECT count(*) FROM campaign_publications pub JOIN campaign_executions e ON e.publication_id=pub.id AND e.owner_id=pub.owner_id
    JOIN campaign_execution_steps s ON s.execution_id=e.id WHERE pub.owner_id=h.owner_id AND pub.business_id=h.business_id AND s.kind='create_campaign')>10000
    OR EXISTS(SELECT 1 FROM campaign_publications pub JOIN campaign_executions e ON e.publication_id=pub.id AND e.owner_id=pub.owner_id
      JOIN campaign_execution_steps s ON s.execution_id=e.id WHERE pub.owner_id=h.owner_id AND pub.business_id=h.business_id AND s.kind='create_campaign'
      AND (s.observations_pending OR NOT COALESCE(
        (s.state IN ('prepared','cancelled') AND s.dispatch_id IS NULL AND s.provider_id IS NULL)
        OR (s.state='rejected' AND s.provider_id IS NULL)
        OR (s.state='verified' AND s.dispatch_id IS NOT NULL AND s.provider_id BETWEEN 1 AND 9007199254740991
          AND pub.client_id=h.client_id AND ((SELECT count(*) FROM jsonb_object_keys(s.verification))=3 OR (e.mode='financial_drafts' AND (SELECT count(*) FROM jsonb_object_keys(s.verification))=4 AND s.verification->>'status'='DRAFT' AND s.verification->>'state'='OFF'))
          AND jsonb_typeof(s.verification->'id')='number' AND s.verification->>'id'=s.provider_id::text
          AND s.verification->'matchesRequest'='true'::jsonb AND s.verification->>'state' IN ('OFF','ON','SUSPENDED','ENDED','ARCHIVED')),false))) THEN RETURN false; END IF;
  SELECT jsonb_agg(to_jsonb(provider_id::text) ORDER BY provider_id) INTO ids FROM (
    SELECT DISTINCT s.provider_id FROM campaign_publications pub JOIN campaign_executions e ON e.publication_id=pub.id AND e.owner_id=pub.owner_id
    JOIN campaign_execution_steps s ON s.execution_id=e.id WHERE pub.owner_id=h.owner_id AND pub.business_id=h.business_id
      AND s.kind='create_campaign' AND s.state='verified' AND s.provider_id IS NOT NULL
  ) own_ids;
  RETURN ids IS NOT DISTINCT FROM h.campaign_ids;
END $$;

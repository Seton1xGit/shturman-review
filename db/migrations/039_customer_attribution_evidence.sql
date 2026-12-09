ALTER TABLE jobs DROP CONSTRAINT jobs_kind_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_kind_check CHECK(kind IN ('budget_review','campaign_prepare','customer_projection','customer_projection_setup','metrika_log_snapshot','customer_attribution','customer_attribution_evidence'));

CREATE FUNCTION customer_attribution_days_are_ready(plan uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT 1 FROM customer_attribution_day_plans p JOIN customer_attribution_checks c ON c.id=p.check_id
    WHERE p.id=plan AND p.hits_from IS NOT NULL AND p.hits_next IS NULL AND p.visits_next IS NULL
      AND c.state='processed' AND customer_projection_input_is_current(c.input_id)
      AND (SELECT count(*) FROM customer_attribution_days d WHERE d.plan_id=p.id)=(p.hits_to-p.hits_from+1)+(p.visits_to-p.visits_from+1)
      AND NOT EXISTS(SELECT 1 FROM customer_attribution_days d JOIN metrika_log_exports e ON e.id=d.export_id
        LEFT JOIN metrika_log_current x ON x.owner_id=e.owner_id AND x.business_id=e.business_id AND x.slot_hash=e.slot_hash
        WHERE d.plan_id=p.id AND (e.state<>'complete' OR e.source_hash<>p.source_hash OR e.generation<>d.generation OR x.export_id IS DISTINCT FROM e.id)))
$$;

CREATE TABLE customer_attribution_scans (
  id uuid PRIMARY KEY, owner_id text NOT NULL, business_id uuid NOT NULL, day_plan_id uuid NOT NULL UNIQUE,
  input_id uuid NOT NULL, job_id uuid NOT NULL UNIQUE,
  job_kind text NOT NULL DEFAULT 'customer_attribution_evidence' CHECK(job_kind='customer_attribution_evidence'),
  source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
  phase text NOT NULL DEFAULT 'hits' CHECK(phase IN ('hits','visits','complete','stale')),
  result jsonb CHECK(result IS NULL OR (jsonb_typeof(result)='object' AND length(result::text)<=4096 AND coalesce(result->>'kind','') IN ('candidate','needs_data'))),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,owner_id,business_id),
  CHECK((phase='complete')=(result IS NOT NULL)),
  FOREIGN KEY(day_plan_id,owner_id,business_id) REFERENCES customer_attribution_day_plans(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(input_id) REFERENCES customer_projection_inputs(id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(job_id,owner_id,job_kind) REFERENCES jobs(id,owner_id,kind) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE customer_attribution_scan_parts (
  scan_id uuid NOT NULL, owner_id text NOT NULL, business_id uuid NOT NULL,
  export_id uuid NOT NULL, generation integer NOT NULL, source text NOT NULL CHECK(source IN ('hits','visits')),
  part_number integer NOT NULL, sha256 text NOT NULL, row_count integer NOT NULL,
  matching_indices jsonb NOT NULL CHECK(jsonb_typeof(matching_indices)='array' AND jsonb_array_length(matching_indices)<=2),
  lease_token uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(scan_id,export_id,part_number),
  FOREIGN KEY(scan_id,owner_id,business_id) REFERENCES customer_attribution_scans(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(export_id,part_number,owner_id,business_id) REFERENCES metrika_log_parts(export_id,part_number,owner_id,business_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE FUNCTION customer_attribution_scan_is_complete(scan uuid, source_name text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT 1 FROM customer_attribution_scans WHERE id=scan) AND NOT EXISTS(SELECT 1 FROM customer_attribution_scans s JOIN customer_attribution_days d ON d.plan_id=s.day_plan_id AND d.source=source_name
    JOIN metrika_log_parts p ON p.export_id=d.export_id
    LEFT JOIN customer_attribution_scan_parts r ON r.scan_id=s.id AND r.export_id=p.export_id AND r.part_number=p.part_number
    WHERE s.id=scan AND (r.scan_id IS NULL OR r.sha256<>p.sha256 OR r.row_count<>p.row_count OR r.generation<>d.generation))
$$;

CREATE FUNCTION guard_customer_attribution_scan_part() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s customer_attribution_scans; index_text text;
BEGIN
  IF TG_OP<>'INSERT' THEN
    IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Attribution scan receipts are immutable' USING ERRCODE='23514';
  END IF;
  SELECT * INTO s FROM customer_attribution_scans WHERE id=NEW.scan_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id FOR UPDATE;
  IF s.id IS NULL OR s.phase<>NEW.source OR NOT customer_attribution_days_are_ready(s.day_plan_id)
    OR NOT EXISTS(SELECT 1 FROM jobs WHERE id=s.job_id AND state='running' AND lease_token=NEW.lease_token AND lease_until>clock_timestamp())
    OR NOT EXISTS(SELECT 1 FROM customer_attribution_days d JOIN metrika_log_parts p ON p.export_id=d.export_id AND p.owner_id=d.owner_id AND p.business_id=d.business_id
      WHERE d.plan_id=s.day_plan_id AND d.source=NEW.source AND d.export_id=NEW.export_id AND d.generation=NEW.generation
        AND p.part_number=NEW.part_number AND p.sha256=NEW.sha256 AND p.row_count=NEW.row_count) THEN
    RAISE EXCEPTION 'Own current part and live scan required' USING ERRCODE='23514';
  END IF;
  FOR index_text IN SELECT jsonb_array_elements_text(NEW.matching_indices) LOOP
    IF index_text IS NULL OR index_text !~ '^(0|[1-9][0-9]{0,4})$' OR index_text::integer>=NEW.row_count THEN
      RAISE EXCEPTION 'Matching row must be inside its part' USING ERRCODE='23514';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM jsonb_array_elements_text(NEW.matching_indices))<>(SELECT count(DISTINCT value) FROM jsonb_array_elements_text(NEW.matching_indices)) THEN
    RAISE EXCEPTION 'Duplicate matching row' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_scan_part_guard BEFORE INSERT OR UPDATE OR DELETE ON customer_attribution_scan_parts FOR EACH ROW EXECUTE FUNCTION guard_customer_attribution_scan_part();

CREATE FUNCTION guard_customer_attribution_scan() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p customer_attribution_day_plans; ref jsonb; source_name text;
BEGIN
  IF TG_OP='DELETE' THEN
    IF NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Attribution result history cannot be deleted' USING ERRCODE='23514';
  END IF;
  SELECT * INTO p FROM customer_attribution_day_plans WHERE id=NEW.day_plan_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id;
  IF TG_OP='INSERT' THEN
    IF NEW.phase<>'hits' OR NEW.result IS NOT NULL OR p.id IS NULL OR p.source_hash<>NEW.source_hash
      OR NOT customer_attribution_days_are_ready(p.id) OR NOT EXISTS(SELECT 1 FROM customer_attribution_checks WHERE id=p.check_id AND input_id=NEW.input_id) THEN
      RAISE EXCEPTION 'A scan requires its full own current period' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW)-ARRAY['phase','result','updated_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['phase','result','updated_at'])
    OR OLD.phase IN ('complete','stale') OR NOT ((OLD.phase='hits' AND NEW.phase IN ('visits','complete','stale')) OR (OLD.phase='visits' AND NEW.phase IN ('complete','stale'))) THEN
    RAISE EXCEPTION 'Scan history cannot be rewritten or rewound' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM jobs WHERE id=NEW.job_id AND owner_id=NEW.owner_id AND kind=NEW.job_kind AND state='running' AND lease_until>clock_timestamp()) THEN
    RAISE EXCEPTION 'Scan publication requires a live job' USING ERRCODE='23514';
  END IF;
  IF NEW.phase<>'stale' AND (NOT customer_attribution_days_are_ready(p.id) OR NOT customer_attribution_scan_is_complete(NEW.id,'hits')) THEN
    RAISE EXCEPTION 'Complete current hit scan required' USING ERRCODE='23514';
  END IF;
  IF NEW.phase='complete' AND NEW.result->>'kind'='candidate' THEN
    IF OLD.phase<>'visits' OR NOT customer_attribution_scan_is_complete(NEW.id,'visits') OR NEW.result->>'sourceHash' IS DISTINCT FROM NEW.source_hash
      OR coalesce(NEW.result->>'scopeHash','') !~ '^[a-f0-9]{64}$' THEN
      RAISE EXCEPTION 'Candidate requires both complete scans and source proofs' USING ERRCODE='23514';
    END IF;
    FOREACH source_name IN ARRAY ARRAY['hits','visits'] LOOP
      ref:=CASE source_name WHEN 'hits' THEN NEW.result->'hit' ELSE NEW.result->'visit' END;
      IF ref IS NULL OR NOT EXISTS(SELECT 1 FROM customer_attribution_scan_parts r
        WHERE r.scan_id=NEW.id AND r.source=source_name AND r.export_id::text=ref->>'exportId' AND r.generation::text=ref->>'generation'
          AND r.part_number::text=ref->>'partNumber' AND r.sha256=ref->>'sha256' AND r.matching_indices @> jsonb_build_array((ref->>'rowIndex')::integer))
        OR (SELECT coalesce(sum(jsonb_array_length(matching_indices)),0) FROM customer_attribution_scan_parts WHERE scan_id=NEW.id AND source=source_name)<>1 THEN
        RAISE EXCEPTION 'Unique own matching row receipt required' USING ERRCODE='23514';
      END IF;
    END LOOP;
    IF NOT EXISTS(SELECT 1 FROM direct_connections c JOIN campaign_publications pub ON pub.owner_id=c.owner_id AND pub.client_id=c.client_id
      JOIN campaign_executions e ON e.publication_id=pub.id AND e.owner_id=pub.owner_id
      JOIN campaign_execution_steps step ON step.execution_id=e.id AND step.kind='create_campaign'
      WHERE c.owner_id=NEW.owner_id AND c.status='connected' AND c.currency='RUB' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp())
        AND pub.business_id=NEW.business_id AND step.state='verified' AND NOT step.observations_pending
        AND step.provider_id::text=NEW.result->>'campaignId' AND step.verification->>'id'=NEW.result->>'campaignId' AND step.verification->>'matchesRequest'='true') THEN
      RAISE EXCEPTION 'Candidate requires own verified campaign' USING ERRCODE='23514';
    END IF;
  END IF;
  NEW.updated_at:=clock_timestamp(); RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_scan_guard BEFORE INSERT OR UPDATE OR DELETE ON customer_attribution_scans FOR EACH ROW EXECUTE FUNCTION guard_customer_attribution_scan();

CREATE FUNCTION guard_customer_attribution_evidence_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (OLD.kind='customer_attribution_evidence' AND ROW(NEW.id,NEW.owner_id,NEW.kind,NEW.dedupe_key,NEW.payload,NEW.max_attempts,NEW.created_at) IS DISTINCT FROM ROW(OLD.id,OLD.owner_id,OLD.kind,OLD.dedupe_key,OLD.payload,OLD.max_attempts,OLD.created_at))
      OR (OLD.kind<>'customer_attribution_evidence' AND NEW.kind='customer_attribution_evidence') THEN
      RAISE EXCEPTION 'Evidence job identity is immutable' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.kind='customer_attribution_evidence' AND NOT EXISTS(SELECT 1 FROM customer_attribution_scans s WHERE s.job_id=NEW.id AND s.owner_id=NEW.owner_id
    AND NEW.payload=jsonb_build_object('businessId',s.business_id::text,'scanId',s.id::text) AND NEW.dedupe_key='customer-attribution-evidence:'||s.day_plan_id::text) THEN
    RAISE EXCEPTION 'Evidence job must belong to its own scan' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_evidence_job_guard BEFORE INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION guard_customer_attribution_evidence_job();

CREATE TABLE customer_attribution_day_plans (
  id uuid PRIMARY KEY, check_id uuid NOT NULL UNIQUE, owner_id text NOT NULL, business_id uuid NOT NULL,
  receipt_id uuid NOT NULL, source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
  counter_id bigint NOT NULL, time_zone text NOT NULL,
  fresh_after timestamptz(3) NOT NULL,
  hits_from date, hits_to date, visits_from date, visits_to date,
  hits_next date, visits_next date,
  next_check_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,owner_id,business_id),
  FOREIGN KEY(check_id,owner_id,business_id) REFERENCES customer_attribution_checks(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(receipt_id,check_id,owner_id,business_id) REFERENCES customer_attribution_receipts(id,check_id,owner_id,business_id),
  CHECK((hits_from IS NULL)=(hits_to IS NULL)), CHECK((visits_from IS NULL)=(visits_to IS NULL)),
  CHECK(hits_from<=hits_to AND visits_from<=visits_to),
  CHECK(hits_next BETWEEN hits_from AND hits_to), CHECK(visits_next BETWEEN visits_from AND visits_to)
);
CREATE INDEX customer_attribution_day_schedule ON customer_attribution_day_plans(next_check_at);
CREATE TABLE customer_attribution_days (
  plan_id uuid NOT NULL, owner_id text NOT NULL, business_id uuid NOT NULL,
  source text NOT NULL CHECK(source IN ('hits','visits')), day date NOT NULL,
  export_id uuid NOT NULL, generation integer NOT NULL,
  PRIMARY KEY(plan_id,source,day),
  FOREIGN KEY(plan_id,owner_id,business_id) REFERENCES customer_attribution_day_plans(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(export_id,owner_id,business_id) REFERENCES metrika_log_exports(id,owner_id,business_id)
);

CREATE FUNCTION guard_customer_attribution_day_plan() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c customer_attribution_checks; i customer_projection_inputs; a customer_projection_attempts;
  r customer_attribution_receipts; earliest timestamptz; zone text;
BEGIN
  IF TG_OP='DELETE' THEN
    IF NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Day plan history cannot be deleted' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF (to_jsonb(NEW)-ARRAY['hits_next','visits_next','next_check_at']) IS DISTINCT FROM
       (to_jsonb(OLD)-ARRAY['hits_next','visits_next','next_check_at'])
      OR (OLD.hits_next IS NULL AND NEW.hits_next IS NOT NULL)
      OR (OLD.visits_next IS NULL AND NEW.visits_next IS NOT NULL)
      OR NEW.hits_next<OLD.hits_next OR NEW.visits_next<OLD.visits_next THEN
      RAISE EXCEPTION 'Day plan identity and boundaries are immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO c FROM customer_attribution_checks WHERE id=NEW.check_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id FOR UPDATE;
  IF c.state IS DISTINCT FROM 'processed' OR c.processed_receipt_id IS DISTINCT FROM NEW.receipt_id
    OR NOT customer_projection_input_is_current(c.input_id) THEN
    RAISE EXCEPTION 'Current own processed upload required' USING ERRCODE='23514';
  END IF;
  SELECT * INTO i FROM customer_projection_inputs WHERE id=c.input_id;
  SELECT * INTO a FROM customer_projection_attempts WHERE id=c.attempt_id;
  SELECT * INTO r FROM customer_attribution_receipts WHERE id=NEW.receipt_id;
  zone:=i.source_context->>'timeZone';
  IF NEW.time_zone IS DISTINCT FROM zone OR NEW.counter_id::text IS DISTINCT FROM i.source_context->>'counterId' THEN
    RAISE EXCEPTION 'Day plan must use the original counter and calendar' USING ERRCODE='23514';
  END IF;
  earliest:=least((r.response->>'create_time')::timestamptz,a.permitted_at-interval '60 seconds')-interval '504 hours';
  NEW.fresh_after:=r.observed_at;
  IF i.paid_at<earliest THEN
    NEW.hits_from:=NULL; NEW.hits_to:=NULL; NEW.visits_from:=NULL; NEW.visits_to:=NULL;
  ELSE
    NEW.hits_from:=(earliest AT TIME ZONE zone)::date; NEW.visits_from:=NEW.hits_from;
    NEW.hits_to:=(r.observed_at AT TIME ZONE zone)::date;
    NEW.visits_to:=(i.paid_at AT TIME ZONE zone)::date;
  END IF;
  NEW.hits_next:=NEW.hits_from; NEW.visits_next:=NEW.visits_from;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_day_plan_guard BEFORE INSERT OR UPDATE OR DELETE ON customer_attribution_day_plans FOR EACH ROW EXECUTE FUNCTION guard_customer_attribution_day_plan();

CREATE FUNCTION guard_customer_attribution_day() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p customer_attribution_day_plans; e metrika_log_exports;
BEGIN
  IF TG_OP<>'INSERT' THEN
    IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Mapped days are immutable' USING ERRCODE='23514';
  END IF;
  SELECT * INTO p FROM customer_attribution_day_plans WHERE id=NEW.plan_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id FOR UPDATE;
  SELECT * INTO e FROM metrika_log_exports WHERE id=NEW.export_id AND owner_id=NEW.owner_id AND business_id=NEW.business_id;
  IF p.id IS NULL OR e.id IS NULL OR e.source_hash IS DISTINCT FROM p.source_hash OR e.counter_id<>p.counter_id
    OR e.generation<>NEW.generation OR e.day<>NEW.day OR e.source<>NEW.source OR e.created_at<p.fresh_after
    OR NEW.day>=(clock_timestamp() AT TIME ZONE p.time_zone)::date
    OR NEW.day NOT BETWEEN (CASE NEW.source WHEN 'hits' THEN p.hits_from ELSE p.visits_from END) AND (CASE NEW.source WHEN 'hits' THEN p.hits_to ELSE p.visits_to END)
    OR NOT EXISTS(SELECT 1 FROM customer_attribution_checks c WHERE c.id=p.check_id AND c.state='processed' AND customer_projection_input_is_current(c.input_id)) THEN
    RAISE EXCEPTION 'Own fresh export inside the exact period required' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_attribution_day_guard BEFORE INSERT OR UPDATE OR DELETE ON customer_attribution_days FOR EACH ROW EXECUTE FUNCTION guard_customer_attribution_day();

CREATE FUNCTION check_customer_attribution_day_prefix() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p customer_attribution_day_plans; plan uuid; source_name text; first_day date; last_day date; next_day date; actual bigint; expected bigint;
BEGIN
  IF TG_TABLE_NAME='customer_attribution_day_plans' THEN plan:=NEW.id; ELSE plan:=NEW.plan_id; END IF;
  SELECT * INTO p FROM customer_attribution_day_plans WHERE id=plan;
  IF p.id IS NULL THEN RETURN NULL; END IF;
  FOREACH source_name IN ARRAY ARRAY['hits','visits'] LOOP
    IF source_name='hits' THEN first_day:=p.hits_from; last_day:=p.hits_to; next_day:=p.hits_next;
    ELSE first_day:=p.visits_from; last_day:=p.visits_to; next_day:=p.visits_next; END IF;
    expected:=CASE WHEN first_day IS NULL THEN 0 ELSE coalesce(next_day,last_day+1)-first_day END;
    SELECT count(*) INTO actual FROM customer_attribution_days WHERE plan_id=plan AND source=source_name;
    IF actual<>expected OR EXISTS(SELECT 1 FROM customer_attribution_days WHERE plan_id=plan AND source=source_name AND (day<first_day OR day>=coalesce(next_day,last_day+1))) THEN
      RAISE EXCEPTION 'Cursor requires every preceding mapped day exactly once' USING ERRCODE='23514';
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER customer_attribution_day_prefix AFTER INSERT OR UPDATE ON customer_attribution_day_plans DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_customer_attribution_day_prefix();
CREATE CONSTRAINT TRIGGER customer_attribution_day_mapping_prefix AFTER INSERT ON customer_attribution_days DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_customer_attribution_day_prefix();

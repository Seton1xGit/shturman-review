CREATE TABLE advertising_experiment_plans (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  business_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  publication_id uuid NOT NULL REFERENCES campaign_publications(id) ON DELETE CASCADE,
  publication_source_hash text NOT NULL CHECK(publication_source_hash ~ '^[0-9a-f]{64}$'),
  operation_id uuid NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  hypothesis text NOT NULL CHECK(length(btrim(hypothesis)) BETWEEN 10 AND 500 AND hypothesis=btrim(hypothesis)),
  changed_field text NOT NULL CHECK(changed_field IN ('title','text')),
  replacement text NOT NULL CHECK(length(replacement)>0 AND replacement=btrim(replacement)),
  baseline_copy jsonb NOT NULL CHECK(jsonb_typeof(baseline_copy)='object'),
  candidate_copy jsonb NOT NULL CHECK(jsonb_typeof(candidate_copy)='object'),
  minimum_improvement_basis_points integer NOT NULL CHECK(minimum_improvement_basis_points BETWEEN 1 AND 10000),
  analysis_on date NOT NULL,
  primary_metric text NOT NULL DEFAULT 'confirmed_first_paid_customers' CHECK(primary_metric='confirmed_first_paid_customers'),
  control_share_basis_points integer NOT NULL DEFAULT 5000 CHECK(control_share_basis_points=5000),
  candidate_share_basis_points integer NOT NULL DEFAULT 5000 CHECK(candidate_share_basis_points=5000),
  state text NOT NULL DEFAULT 'planned' CHECK(state='planned'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(owner_id,business_id,operation_id),
  FOREIGN KEY(business_id,owner_id) REFERENCES businesses(id,owner_id) ON DELETE CASCADE,
  FOREIGN KEY(plan_id,owner_id,business_id) REFERENCES budget_plans(id,owner_id,business_id) ON DELETE CASCADE
);
CREATE INDEX advertising_experiment_plans_owner_idx ON advertising_experiment_plans(owner_id,business_id,created_at,id);

CREATE FUNCTION guard_advertising_experiment_plan() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE publication campaign_publications; expected_copy jsonb;
BEGIN
  IF TG_OP<>'INSERT' THEN
    IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=OLD.business_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Experiment plan history is immutable' USING ERRCODE='23514';
  END IF;
  PERFORM id FROM "user" WHERE id=NEW.owner_id FOR KEY SHARE;
  PERFORM id FROM businesses WHERE id=NEW.business_id AND owner_id=NEW.owner_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Own business required' USING ERRCODE='23514'; END IF;
  PERFORM id FROM budget_plans WHERE id=NEW.plan_id AND business_id=NEW.business_id AND owner_id=NEW.owner_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Own budget required' USING ERRCODE='23514'; END IF;
  SELECT * INTO publication FROM campaign_publications WHERE id=NEW.publication_id AND owner_id=NEW.owner_id
    AND business_id=NEW.business_id AND plan_id=NEW.plan_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Own publication required' USING ERRCODE='23514'; END IF;
  IF NEW.publication_source_hash IS DISTINCT FROM publication.source_hash
    OR NEW.baseline_copy IS DISTINCT FROM publication.snapshot#>'{draft,copy}'
    OR NEW.analysis_on < (publication.snapshot#>>'{budget,endsOn}')::date THEN
    RAISE EXCEPTION 'Experiment plan source differs from publication' USING ERRCODE='23514';
  END IF;
  IF NEW.changed_field='title' THEN
    IF length(NEW.replacement)>56 THEN RAISE EXCEPTION 'Experiment title is too long' USING ERRCODE='23514'; END IF;
    expected_copy:=jsonb_set(NEW.baseline_copy,'{titles,0}',to_jsonb(NEW.replacement),false);
  ELSIF NEW.changed_field='text' THEN
    IF length(NEW.replacement)>81 THEN RAISE EXCEPTION 'Experiment text is too long' USING ERRCODE='23514'; END IF;
    expected_copy:=jsonb_set(NEW.baseline_copy,'{texts,0}',to_jsonb(NEW.replacement),false);
  ELSE
    RAISE EXCEPTION 'Unsupported experiment field' USING ERRCODE='23514';
  END IF;
  IF NEW.candidate_copy IS DISTINCT FROM expected_copy OR NEW.candidate_copy=NEW.baseline_copy THEN
    RAISE EXCEPTION 'Experiment needs exactly one changed element' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER advertising_experiment_plan_guard BEFORE INSERT OR UPDATE OR DELETE ON advertising_experiment_plans
  FOR EACH ROW EXECUTE FUNCTION guard_advertising_experiment_plan();

CREATE FUNCTION verify_advertising_experiment_plan_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM audit_events WHERE owner_id=NEW.owner_id AND business_id=NEW.business_id
    AND event_key='experiment-plan:'||NEW.id::text AND kind='advertising_experiment_planned'
    AND details=jsonb_build_object('experimentPlanId',NEW.id::text,'publicationId',NEW.publication_id::text,
      'changedField',NEW.changed_field,'analysisOn',to_char(NEW.analysis_on,'YYYY-MM-DD'),
      'minimumImprovementBasisPoints',NEW.minimum_improvement_basis_points)) THEN
    RAISE EXCEPTION 'Experiment plan needs its own audit record' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER advertising_experiment_plan_audit AFTER INSERT ON advertising_experiment_plans
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_advertising_experiment_plan_audit();

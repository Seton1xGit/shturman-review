ALTER TABLE budget_reservations ADD COLUMN released_at timestamptz;
ALTER TABLE budget_reservations ADD CONSTRAINT budget_reservations_plan_identity UNIQUE(id,plan_id);
ALTER TABLE campaign_publications ADD CONSTRAINT campaign_publications_financial_identity UNIQUE(id,owner_id,plan_id,business_id);

CREATE FUNCTION protect_budget_reservation_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.plan_id,NEW.amount_kopecks,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.id,OLD.plan_id,OLD.amount_kopecks,OLD.created_at)
     OR (OLD.released_at IS NOT NULL AND NEW.released_at IS DISTINCT FROM OLD.released_at) THEN
    RAISE EXCEPTION 'A budget reservation cannot be rewritten or revived' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER budget_reservations_identity BEFORE UPDATE ON budget_reservations
  FOR EACH ROW EXECUTE FUNCTION protect_budget_reservation_identity();

CREATE TABLE campaign_financial_plans (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  operation_id uuid NOT NULL,
  publication_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  business_id uuid NOT NULL,
  reservation_id uuid NOT NULL UNIQUE,
  reserved_kopecks bigint NOT NULL CHECK(reserved_kopecks>0),
  source_hash text NOT NULL CHECK(source_hash ~ '^[0-9a-f]{64}$'),
  analytics_source_hash text NOT NULL CHECK(analytics_source_hash ~ '^[0-9a-f]{64}$'),
  connection_id uuid NOT NULL,
  connection_version uuid NOT NULL,
  client_id text NOT NULL CHECK(client_id ~ '^[1-9][0-9]{0,15}$'),
  state text NOT NULL DEFAULT 'awaiting_charges' CHECK(state='awaiting_charges'),
  can_spend boolean NOT NULL DEFAULT false CHECK(NOT can_spend),
  snapshot jsonb NOT NULL CHECK(
    jsonb_typeof(snapshot)='object' AND snapshot->>'version'='1'
    AND snapshot ?& ARRAY['financials','plan','requests','policy','admission','analytics']
    AND jsonb_typeof(snapshot->'admission')='object'
    AND snapshot->'admission' @> '{"canSpend":false,"otherCharges":"unverified"}'::jsonb
    AND snapshot#>>'{plan,limitKopecks}'=reserved_kopecks::text
    AND snapshot#>>'{financials,clientId}'=client_id
    AND jsonb_typeof(snapshot->'requests')='array'
    AND jsonb_array_length(snapshot->'requests') BETWEEN 1 AND 2
  ),
  read_started_at timestamptz NOT NULL,
  read_finished_at timestamptz NOT NULL CHECK(read_finished_at>=read_started_at AND read_finished_at-read_started_at<=interval '5 minutes'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  cancelled_at timestamptz,
  FOREIGN KEY(publication_id,owner_id,plan_id,business_id) REFERENCES campaign_publications(id,owner_id,plan_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(plan_id,owner_id,business_id) REFERENCES budget_plans(id,owner_id,business_id) ON DELETE CASCADE,
  FOREIGN KEY(reservation_id,plan_id) REFERENCES budget_reservations(id,plan_id) ON DELETE CASCADE,
  UNIQUE(owner_id,operation_id)
);
CREATE UNIQUE INDEX campaign_financial_plans_active_budget ON campaign_financial_plans(plan_id) WHERE cancelled_at IS NULL;
CREATE INDEX campaign_financial_plans_owner ON campaign_financial_plans(owner_id,created_at DESC);

CREATE FUNCTION validate_financial_plan_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM budget_reservations r JOIN budget_plans p ON p.id=r.plan_id
    WHERE r.id=NEW.reservation_id AND r.plan_id=NEW.plan_id AND r.released_at IS NULL
      AND r.amount_kopecks=NEW.reserved_kopecks AND p.owner_id=NEW.owner_id
      AND p.business_id=NEW.business_id AND p.limit_kopecks=NEW.reserved_kopecks
      AND p.reserved_kopecks>=NEW.reserved_kopecks FOR SHARE OF r,p;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A financial plan requires its own active full-budget reservation' USING ERRCODE='23503';
  END IF;
  PERFORM 1 FROM campaign_publications WHERE id=NEW.publication_id AND owner_id=NEW.owner_id
    AND connection_id=NEW.connection_id AND connection_version=NEW.connection_version AND client_id=NEW.client_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A financial plan must use its publication account version' USING ERRCODE='23503';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER campaign_financial_plans_reservation BEFORE INSERT ON campaign_financial_plans
  FOR EACH ROW EXECUTE FUNCTION validate_financial_plan_reservation();

CREATE FUNCTION protect_financial_plan_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW)-'cancelled_at') IS DISTINCT FROM (to_jsonb(OLD)-'cancelled_at')
    OR (OLD.cancelled_at IS NOT NULL AND NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at) THEN
    RAISE EXCEPTION 'A financial plan snapshot cannot be rewritten or revived' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER campaign_financial_plans_immutable BEFORE UPDATE ON campaign_financial_plans
  FOR EACH ROW EXECUTE FUNCTION protect_financial_plan_snapshot();

CREATE TABLE direct_browser_connections (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  connection_version uuid NOT NULL,
  client_id text NOT NULL,
  login text NOT NULL,
  consent_version text NOT NULL CHECK(consent_version='direct-browser-v1'),
  consented_at timestamptz NOT NULL,
  status text NOT NULL CHECK(status IN ('pending','connected','revoked','expired')),
  expires_at timestamptz NOT NULL,
  state_envelope text,
  completion_hash text CHECK(completion_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CHECK((status='connected')=(state_envelope IS NOT NULL)),
  CHECK(state_envelope IS NULL OR (state_envelope LIKE 'browser1.%' AND octet_length(state_envelope)<=1400000)),
  CHECK(status<>'connected' OR completion_hash IS NOT NULL)
);
CREATE UNIQUE INDEX direct_browser_one_current_owner ON direct_browser_connections(owner_id) WHERE status IN ('pending','connected');
CREATE INDEX direct_browser_history_owner ON direct_browser_connections(owner_id,created_at DESC,id);

CREATE FUNCTION guard_direct_browser_connection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source direct_connections;
BEGIN
  IF TG_OP='DELETE' THEN
    IF NOT EXISTS(SELECT 1 FROM "user" WHERE id=OLD.owner_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Browser connection history is immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.status<>'pending' OR NEW.state_envelope IS NOT NULL OR NEW.completion_hash IS NOT NULL
      OR NEW.expires_at<=NEW.consented_at OR NEW.expires_at>NEW.consented_at+interval '10 minutes'
      OR NEW.consented_at>clock_timestamp() OR NEW.created_at IS DISTINCT FROM NEW.consented_at THEN
      RAISE EXCEPTION 'Browser connection needs fresh consent and pending state' USING ERRCODE='23514';
    END IF;
  ELSE
    IF ROW(NEW.id,NEW.owner_id,NEW.connection_id,NEW.connection_version,NEW.client_id,NEW.login,NEW.consent_version,NEW.consented_at,NEW.created_at)
      IS DISTINCT FROM ROW(OLD.id,OLD.owner_id,OLD.connection_id,OLD.connection_version,OLD.client_id,OLD.login,OLD.consent_version,OLD.consented_at,OLD.created_at)
      OR OLD.status NOT IN ('pending','connected') OR NEW.status=OLD.status
      OR (OLD.status='connected' AND NEW.status NOT IN ('revoked','expired'))
      OR (OLD.status='pending' AND NEW.status NOT IN ('connected','revoked','expired')) THEN
      RAISE EXCEPTION 'Browser connection history is immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.status<>'connected' AND ROW(NEW.expires_at,NEW.completion_hash) IS DISTINCT FROM ROW(OLD.expires_at,OLD.completion_hash) THEN
      RAISE EXCEPTION 'Browser connection history is immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.status='connected' AND (OLD.expires_at<=clock_timestamp() OR NEW.expires_at<=clock_timestamp() OR NEW.expires_at>clock_timestamp()+interval '1 day') THEN
      RAISE EXCEPTION 'Browser connection has expired or invalid lifetime' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.status IN ('pending','connected') THEN
    SELECT * INTO source FROM direct_connections WHERE owner_id=NEW.owner_id AND id=NEW.connection_id
      AND publication_version=NEW.connection_version AND client_id=NEW.client_id AND login=NEW.login AND status='connected'
      AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR SHARE;
    IF NOT FOUND OR (NEW.status='connected' AND source.token_expires_at IS NOT NULL AND NEW.expires_at>source.token_expires_at) THEN
      RAISE EXCEPTION 'Browser connection needs current own Direct permission' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER direct_browser_guard BEFORE INSERT OR UPDATE OR DELETE ON direct_browser_connections
  FOR EACH ROW EXECUTE FUNCTION guard_direct_browser_connection();

CREATE FUNCTION audit_direct_browser_connection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE explanation text;
BEGIN
  explanation:=CASE NEW.status
    WHEN 'pending' THEN 'Подготовлено отдельное подключение браузера. Подтвердите вход в Яндекс.'
    WHEN 'connected' THEN 'Сохранено подтверждённое подключение браузера к своему кабинету. Это не запускает рекламу.'
    WHEN 'revoked' THEN 'Браузерное подключение отозвано. Для новых проверок вариантов потребуется повторный вход. Реклама этим действием не останавливается.'
    ELSE 'Срок браузерного подключения истёк. Для новых проверок вариантов потребуется повторный вход.' END;
  INSERT INTO audit_events(id,owner_id,event_key,kind,explanation,details)
    VALUES(gen_random_uuid(),NEW.owner_id,'direct-browser:'||NEW.id::text||':'||NEW.status,'direct_browser_'||NEW.status,explanation,
      jsonb_build_object('attemptId',NEW.id::text,'connectionId',NEW.connection_id::text,'connectionVersion',NEW.connection_version::text,'status',NEW.status));
  RETURN NULL;
END;
$$;
CREATE TRIGGER direct_browser_audit AFTER INSERT OR UPDATE ON direct_browser_connections
  FOR EACH ROW EXECUTE FUNCTION audit_direct_browser_connection();

CREATE FUNCTION revoke_changed_direct_browser_connections() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.publication_version=OLD.publication_version THEN RETURN NEW; END IF;
  END IF;
  UPDATE direct_browser_connections SET status='revoked',state_envelope=NULL,updated_at=clock_timestamp()
    WHERE owner_id=OLD.owner_id AND connection_id=OLD.id AND status IN ('pending','connected');
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER direct_browser_revoke_changed_permission AFTER UPDATE OR DELETE ON direct_connections
  FOR EACH ROW EXECUTE FUNCTION revoke_changed_direct_browser_connections();

-- A return to the previous URL must not revive an old installation check.
ALTER TABLE businesses ADD COLUMN analytics_site_version uuid NOT NULL DEFAULT gen_random_uuid();
CREATE FUNCTION advance_analytics_site_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.analytics_site_version := CASE WHEN NEW.website IS DISTINCT FROM OLD.website
    THEN gen_random_uuid() ELSE OLD.analytics_site_version END;
  RETURN NEW;
END;
$$;
CREATE TRIGGER businesses_analytics_site_version BEFORE UPDATE ON businesses
  FOR EACH ROW EXECUTE FUNCTION advance_analytics_site_version();

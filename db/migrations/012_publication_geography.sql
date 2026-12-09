ALTER TABLE campaign_publications DROP CONSTRAINT campaign_publications_snapshot_check;
ALTER TABLE campaign_publications ADD CONSTRAINT campaign_publications_snapshot_check CHECK (
  jsonb_typeof(snapshot)='object' AND snapshot ?& ARRAY['version','business','draft','budget'] AND
  (snapshot->>'version'='1' OR (snapshot->>'version'='2' AND snapshot ? 'geography'
    AND jsonb_typeof(snapshot->'geography')='object'
    AND snapshot->'geography' ?& ARRAY['revision','regions']
    AND jsonb_typeof(snapshot->'geography'->'regions')='array'
    AND jsonb_array_length(snapshot->'geography'->'regions') BETWEEN 1 AND 50))
);

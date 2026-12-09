-- A known result on a former site must not prevent configuring a genuinely different site.
-- Unknown results remain barriers, including after the source connection changes.
DROP INDEX analytics_uncertain_counter_idx;
CREATE UNIQUE INDEX analytics_uncertain_counter_idx ON analytics_operations(business_id)
  WHERE kind='counter' AND may_have_applied AND state<>'verified';

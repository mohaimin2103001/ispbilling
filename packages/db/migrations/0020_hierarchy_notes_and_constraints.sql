-- 0020_hierarchy_notes_and_constraints.sql
-- Adds optional note fields to POPs, Zones, Areas and enforces case-insensitive uniqueness
-- within the parent level (Areas unique within Zone, not across the entire POP).

ALTER TABLE pops ADD COLUMN IF NOT EXISTS note text;
ALTER TABLE zones ADD COLUMN IF NOT EXISTS note text;
ALTER TABLE areas ADD COLUMN IF NOT EXISTS note text;

ALTER TABLE areas DROP CONSTRAINT IF EXISTS areas_tenant_id_pop_id_name_key;

CREATE UNIQUE INDEX IF NOT EXISTS pops_tenant_branch_lower_name_uidx
  ON pops (tenant_id, branch_id, LOWER(name));

CREATE UNIQUE INDEX IF NOT EXISTS zones_tenant_pop_lower_name_uidx
  ON zones (tenant_id, pop_id, LOWER(name));

CREATE UNIQUE INDEX IF NOT EXISTS areas_tenant_zone_lower_name_uidx
  ON areas (tenant_id, zone_id, LOWER(name))
  WHERE zone_id IS NOT NULL;

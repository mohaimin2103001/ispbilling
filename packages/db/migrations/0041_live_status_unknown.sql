-- A client on a MikroTik that cannot be reached is neither online nor offline: NULL means "no live data".
ALTER TABLE clients ALTER COLUMN is_online DROP NOT NULL;

-- The same for an ONU on an OLT that cannot be read.
ALTER TABLE olt_onus DROP CONSTRAINT IF EXISTS olt_onus_status_check;
ALTER TABLE olt_onus ADD CONSTRAINT olt_onus_status_check
  CHECK (status IN ('online', 'offline', 'los', 'dying_gasp', 'unknown'));

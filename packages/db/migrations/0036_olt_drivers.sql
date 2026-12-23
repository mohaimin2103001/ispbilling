-- Real ONU reading for VSOL (two firmware families), BDCOM, Corelink and C-DATA EPON OLTs.

ALTER TABLE olts
  ADD COLUMN IF NOT EXISTS driver text NOT NULL DEFAULT 'auto'
    CHECK (driver IN ('auto', 'vsol_epon_type1', 'vsol_epon_type2', 'bdcom_epon', 'corelink_epon', 'cdata_epon')),
  ADD COLUMN IF NOT EXISTS detected_driver text;

-- Customer devices seen behind an ONU (one ONU can feed several customers through a switch).
ALTER TABLE olt_onus
  ADD COLUMN IF NOT EXISTS cpe_macs text[] NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS olt_onus_cpe_macs_idx ON olt_onus USING gin (cpe_macs);
CREATE INDEX IF NOT EXISTS olt_alerts_recent_idx ON olt_alerts (onu_id, alert_type, created_at DESC);

-- 0017_olt_full_section.sql
-- OLT connection_method (auto/snmp/telnet), encrypted CLI credentials, auth failure guard, ONU vendor/VLAN/IP, and login_failed alert.

ALTER TABLE olts
  ADD COLUMN IF NOT EXISTS connection_method text NOT NULL DEFAULT 'auto'
    CHECK (connection_method IN ('auto', 'snmp', 'telnet')),
  ADD COLUMN IF NOT EXISTS username text,
  ADD COLUMN IF NOT EXISTS password_enc bytea,
  ADD COLUMN IF NOT EXISTS consecutive_auth_failures int NOT NULL DEFAULT 0;

ALTER TABLE olt_onus
  ADD COLUMN IF NOT EXISTS vendor text,
  ADD COLUMN IF NOT EXISTS vlan int,
  ADD COLUMN IF NOT EXISTS ip_address text;

ALTER TABLE olt_alerts DROP CONSTRAINT IF EXISTS olt_alerts_alert_type_check;
ALTER TABLE olt_alerts ADD CONSTRAINT olt_alerts_alert_type_check
  CHECK (alert_type IN ('weak_signal', 'power_drop_3db', 'below_minus_25', 'fiber_cut', 'olt_down', 'login_failed'));

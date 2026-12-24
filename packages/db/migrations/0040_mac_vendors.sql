-- Who made a device, looked up from its MAC address. migrate() fills the table from data/mac-vendors.tsv.
CREATE TABLE mac_vendors (
  prefix text PRIMARY KEY CHECK (prefix ~ '^([0-9A-F]{6}|[0-9A-F]{7}|[0-9A-F]{9})$'),
  name text NOT NULL
);
GRANT SELECT ON mac_vendors TO isp_app;

-- The longest block wins: a small maker's 28 or 36 bit block sits inside a bigger one.
CREATE FUNCTION mac_vendor(mac text) RETURNS text LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT v.name
  FROM (SELECT upper(regexp_replace(COALESCE(mac, ''), '[^0-9A-Fa-f]', '', 'g')) AS hex) m
  JOIN mac_vendors v ON v.prefix IN (left(m.hex, 9), left(m.hex, 7), left(m.hex, 6))
  WHERE length(m.hex) = 12
  ORDER BY length(v.prefix) DESC
  LIMIT 1
$$;

-- What the MikroTik itself says about the last session ("peer-request", "hung-up", ...).
ALTER TABLE clients ADD COLUMN IF NOT EXISTS last_disconnect_reason text;

-- Older syncs stored the ONU's own address here when no router had been seen behind it.
UPDATE olt_onus SET router_mac = NULL WHERE upper(router_mac) = upper(mac_address);

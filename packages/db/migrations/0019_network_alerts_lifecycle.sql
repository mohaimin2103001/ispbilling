-- 0019_network_alerts_lifecycle.sql
-- Unified Network Alert lifecycle (Active -> Acknowledged -> Resolved; never deleted),
-- per-problem deduplication index, and ONU degradation watchlist flag.

ALTER TABLE olt_onus
  ADD COLUMN IF NOT EXISTS watchlist boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS network_alerts (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  category text NOT NULL CHECK (category IN ('mikrotik', 'olt')),
  alert_type text NOT NULL CHECK (alert_type IN (
    'router_test_failed',
    'router_sync_failed',
    'router_unreachable',
    'auto_heal_restore',
    'olt_down',
    'login_failed',
    'weak_signal',
    'power_drop_3db',
    'below_minus_25',
    'fiber_cut',
    'power_off'
  )),
  severity text NOT NULL CHECK (severity IN ('critical', 'warning', 'info')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'acknowledged', 'resolved')),
  dedup_key text,
  router_id uuid REFERENCES routers(id) ON DELETE SET NULL,
  olt_id uuid REFERENCES olts(id) ON DELETE SET NULL,
  onu_id uuid REFERENCES olt_onus(id) ON DELETE SET NULL,
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  device_name text NOT NULL,
  device_ip text,
  pon_port text,
  onu_label text,
  reason_key text NOT NULL,
  reason_text text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  acknowledged_by uuid REFERENCES users(id) ON DELETE SET NULL,
  acknowledged_by_name text,
  acknowledged_at timestamptz,
  resolved_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_network_alerts_open_dedup
  ON network_alerts (tenant_id, dedup_key)
  WHERE dedup_key IS NOT NULL AND state IN ('active', 'acknowledged');

CREATE INDEX IF NOT EXISTS idx_network_alerts_state_time
  ON network_alerts (tenant_id, state, category, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_network_alerts_resolved_time
  ON network_alerts (tenant_id, resolved_at DESC)
  WHERE state = 'resolved';

ALTER TABLE network_alerts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON network_alerts
  USING (tenant_id = app_tenant())
  WITH CHECK (tenant_id = app_tenant());

-- Alerts are NEVER deleted: no DELETE privilege is granted to the app role.
GRANT SELECT, INSERT, UPDATE ON network_alerts TO isp_app;

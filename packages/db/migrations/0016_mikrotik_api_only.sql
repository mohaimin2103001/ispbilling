/* Enforce RouterOS API-only architecture (remove RADIUS), add sync_interval_minutes, normalize router status, and add router_alerts for Auto-Heal */

DROP TABLE IF EXISTS radius_nas CASCADE;
ALTER TABLE routers DROP COLUMN IF EXISTS mode;

ALTER TABLE routers
  ADD COLUMN IF NOT EXISTS sync_interval_minutes int NOT NULL DEFAULT 5
  CHECK (sync_interval_minutes IN (1, 5, 10, 30));

UPDATE routers SET status = 'connected' WHERE status = 'online';
UPDATE routers SET status = 'failed' WHERE status = 'offline';

ALTER TABLE routers DROP CONSTRAINT IF EXISTS routers_status_check;
ALTER TABLE routers ADD CONSTRAINT routers_status_check
  CHECK (status IN ('connected', 'failed', 'unknown'));

CREATE TABLE IF NOT EXISTS router_alerts (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  router_id uuid NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  alert_type text NOT NULL CHECK (alert_type IN ('auto_heal_restore', 'router_unreachable', 'sync_failed')),
  message text NOT NULL,
  acknowledged boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_router_alerts_tenant ON router_alerts (tenant_id, acknowledged, created_at DESC);
ALTER TABLE router_alerts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON router_alerts USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON router_alerts TO isp_app;

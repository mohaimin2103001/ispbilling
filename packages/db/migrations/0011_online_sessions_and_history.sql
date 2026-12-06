-- 0011_online_sessions_and_history.sql
-- Live PPPoE open sessions, router reachability tracking, and session history metrics.

CREATE TABLE IF NOT EXISTS open_sessions (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  router_id uuid NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  pppoe_username citext NOT NULL,
  assigned_ip inet NOT NULL,
  mac_address text,
  router_session_id text,
  started_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  upload_bytes bigint NOT NULL DEFAULT 0,
  download_bytes bigint NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS open_sessions_router_user_ip_uidx
  ON open_sessions (router_id, pppoe_username, assigned_ip);
CREATE INDEX IF NOT EXISTS open_sessions_tenant_idx
  ON open_sessions (tenant_id, pppoe_username);
CREATE INDEX IF NOT EXISTS open_sessions_client_idx
  ON open_sessions (tenant_id, client_id);

ALTER TABLE ip_sessions
  ADD COLUMN IF NOT EXISTS last_seen_at timestamptz,
  ADD COLUMN IF NOT EXISTS upload_bytes bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS download_bytes bigint NOT NULL DEFAULT 0;

ALTER TABLE ip_sessions_archive
  ADD COLUMN IF NOT EXISTS last_seen_at timestamptz,
  ADD COLUMN IF NOT EXISTS upload_bytes bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS download_bytes bigint NOT NULL DEFAULT 0;

ALTER TABLE routers
  ADD COLUMN IF NOT EXISTS poll_reachable boolean,
  ADD COLUMN IF NOT EXISTS last_polled_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_poll_error text;

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;

ALTER TABLE open_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON open_sessions;
CREATE POLICY tenant_isolation ON open_sessions
  USING (tenant_id = app_tenant())
  WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON open_sessions TO isp_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO isp_app;

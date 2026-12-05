/* MikroTik Live API & Built-in RADIUS (Path B) */

ALTER TABLE routers
  ADD COLUMN IF NOT EXISTS identity text,
  ADD COLUMN IF NOT EXISTS board_model text,
  ADD COLUMN IF NOT EXISTS routeros_version text,
  ADD COLUMN IF NOT EXISTS uptime text,
  ADD COLUMN IF NOT EXISTS use_tls boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_test_reason text;

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS static_ip inet;

CREATE TABLE IF NOT EXISTS radius_nas (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  branch_id uuid REFERENCES branches(id),
  pop_id uuid REFERENCES pops(id),
  name text NOT NULL,
  ip_address inet NOT NULL,
  secret_enc bytea NOT NULL,
  nas_type text NOT NULL DEFAULT 'mikrotik' CHECK (nas_type IN ('mikrotik', 'cisco', 'juniper', 'other')),
  nas_group text,
  coa_port int NOT NULL DEFAULT 3799,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, ip_address)
);

ALTER TABLE radius_nas ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON radius_nas USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON radius_nas TO isp_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO isp_app;

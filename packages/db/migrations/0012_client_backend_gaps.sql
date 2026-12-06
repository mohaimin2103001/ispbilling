-- 0012_client_backend_gaps.sql
-- Pending import approvals, Trade License doc, payment Received By snapshot, and bulk_jobs.

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS approval_status text NOT NULL DEFAULT 'approved'
    CHECK (approval_status IN ('pending', 'approved')),
  ADD COLUMN IF NOT EXISTS approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS approved_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS trade_license_doc_base64 text;

CREATE INDEX IF NOT EXISTS clients_approval_idx
  ON clients (tenant_id, approval_status) WHERE deleted_at IS NULL;

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS received_by_name text,
  ADD COLUMN IF NOT EXISTS received_by_role text,
  ADD COLUMN IF NOT EXISTS received_by_panel text;

CREATE TABLE IF NOT EXISTS bulk_jobs (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users(id),
  action text NOT NULL,
  total_count int NOT NULL,
  processed_count int NOT NULL DEFAULT 0,
  succeeded_count int NOT NULL DEFAULT 0,
  failed_count int NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'done' CHECK (status IN ('running', 'done', 'failed')),
  failures jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

ALTER TABLE bulk_jobs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON bulk_jobs;
CREATE POLICY tenant_isolation ON bulk_jobs
  USING (tenant_id = app_tenant())
  WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON bulk_jobs TO isp_app;

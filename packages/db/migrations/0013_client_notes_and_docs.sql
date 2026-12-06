-- 0013_client_notes_and_docs.sql
-- Client Notes with typed categories for Profile Notes list & add.

CREATE TABLE IF NOT EXISTS client_notes (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  note_type text NOT NULL CHECK (note_type IN ('payment_date', 'onu_recovery', 'complain', 'feedback', 'information', 'others')),
  body text NOT NULL,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS client_notes_client_idx ON client_notes (tenant_id, client_id, created_at DESC);

ALTER TABLE client_notes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON client_notes;
CREATE POLICY tenant_isolation ON client_notes
  USING (tenant_id = app_tenant())
  WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON client_notes TO isp_app;

/* Dashboard & Per-Employee Branch Access + User UI Preferences */

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS lang text NOT NULL DEFAULT 'bn' CHECK (lang IN ('bn', 'en')),
  ADD COLUMN IF NOT EXISTS theme text NOT NULL DEFAULT 'dark' CHECK (theme IN ('dark', 'light'));

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS current_branch_id uuid REFERENCES branches(id);

CREATE TABLE IF NOT EXISTS employee_branches (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, branch_id)
);

ALTER TABLE employee_branches ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_branches USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON employee_branches TO isp_app;

DROP FUNCTION IF EXISTS auth_session(text);
CREATE FUNCTION auth_session(p_hash text)
RETURNS TABLE (
  user_id uuid, tenant_id uuid, branch_id uuid, parent_user_id uuid,
  name text, role text, permissions text[]
)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id, u.tenant_id, COALESCE(s.current_branch_id, u.branch_id) AS branch_id,
         u.parent_user_id, u.name, u.role, u.permissions
  FROM sessions s JOIN users u ON u.id = s.user_id JOIN tenants t ON t.id = s.tenant_id
  WHERE s.token_hash = p_hash AND s.expires_at > now() AND u.active AND t.status <> 'suspended';
$$;

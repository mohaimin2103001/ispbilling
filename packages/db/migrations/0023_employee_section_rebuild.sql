/* 0023_employee_section_rebuild.sql — Custom roles, employee profile fields, per-employee overrides, payroll/accounts linkage */

/* ───────── 1. Custom & System Roles per Tenant ───────── */
CREATE TABLE IF NOT EXISTS employee_roles (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  permissions text[] NOT NULL DEFAULT '{}',
  is_system boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, slug),
  UNIQUE (tenant_id, name)
);

ALTER TABLE employee_roles ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_roles
  USING (tenant_id = app_tenant())
  WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON employee_roles TO isp_app;

/* ───────── 2. Users: Employee ID, Username Login, Personal Details, Salary, Role FK, Revoked Permissions ───────── */
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS employee_code text,
  ADD COLUMN IF NOT EXISTS username citext,
  ADD COLUMN IF NOT EXISTS phone text,
  ADD COLUMN IF NOT EXISTS present_address text,
  ADD COLUMN IF NOT EXISTS nid_number text,
  ADD COLUMN IF NOT EXISTS photo_data_url text,
  ADD COLUMN IF NOT EXISTS joining_date date,
  ADD COLUMN IF NOT EXISTS salary_paisa bigint NOT NULL DEFAULT 0 CHECK (salary_paisa >= 0),
  ADD COLUMN IF NOT EXISTS role_id uuid REFERENCES employee_roles(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS revoked_permissions text[] NOT NULL DEFAULT '{}';

CREATE UNIQUE INDEX IF NOT EXISTS users_username_uniq
  ON users (username)
  WHERE username IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS users_tenant_emp_code_uniq
  ON users (tenant_id, employee_code)
  WHERE employee_code IS NOT NULL;

/* Backfill employee_code & username safely for existing non-reseller users */
WITH ranked AS (
  SELECT id, tenant_id, email,
         ROW_NUMBER() OVER (PARTITION BY tenant_id ORDER BY created_at, id) AS rn
  FROM users
  WHERE role NOT IN ('merchant', 'reseller', 'sub_reseller', 'retailer')
    AND employee_code IS NULL
)
UPDATE users u
SET employee_code = 'EMP-' || LPAD(r.rn::text, 3, '0')
FROM ranked r
WHERE u.id = r.id;

UPDATE users
SET username = email
WHERE username IS NULL AND role NOT IN ('reseller', 'sub_reseller', 'retailer');

/* ───────── 3. Payroll + Accounts Expense Linkage ───────── */
ALTER TABLE employee_payroll
  ADD COLUMN IF NOT EXISTS paid_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS paid_account_type text CHECK (paid_account_type IN ('cash', 'bank')),
  ADD COLUMN IF NOT EXISTS paid_bank_account_id uuid REFERENCES bank_accounts(id);

ALTER TABLE expenses
  ADD COLUMN IF NOT EXISTS branch_id uuid REFERENCES branches(id),
  ADD COLUMN IF NOT EXISTS bank_account_id uuid REFERENCES bank_accounts(id),
  ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT 'cash' CHECK (account_type IN ('cash', 'bank')),
  ADD COLUMN IF NOT EXISTS payroll_id uuid REFERENCES employee_payroll(id);

/* ───────── 4. Auth Functions: Email OR Username login + Role & Revoked Permissions ───────── */
DROP FUNCTION IF EXISTS auth_find_user(citext);
CREATE FUNCTION auth_find_user(p_email citext)
RETURNS TABLE (
  id uuid,
  tenant_id uuid,
  branch_id uuid,
  parent_user_id uuid,
  name text,
  role text,
  permissions text[],
  revoked_permissions text[],
  role_permissions text[],
  password_hash text
)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id, u.tenant_id, u.branch_id, u.parent_user_id, u.name, u.role,
         u.permissions, u.revoked_permissions, er.permissions AS role_permissions, u.password_hash
  FROM users u
  JOIN tenants t ON t.id = u.tenant_id
  LEFT JOIN employee_roles er
    ON er.id = u.role_id OR (u.role_id IS NULL AND er.tenant_id = u.tenant_id AND er.slug = u.role)
  WHERE (u.email = p_email OR u.username = p_email)
    AND u.active
    AND t.status <> 'suspended'
  LIMIT 1;
$$;

DROP FUNCTION IF EXISTS auth_session(text);
CREATE FUNCTION auth_session(p_hash text)
RETURNS TABLE (
  user_id uuid,
  tenant_id uuid,
  branch_id uuid,
  parent_user_id uuid,
  name text,
  role text,
  permissions text[],
  revoked_permissions text[],
  role_permissions text[]
)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id, u.tenant_id, COALESCE(s.current_branch_id, u.branch_id) AS branch_id,
         u.parent_user_id, u.name, u.role, u.permissions, u.revoked_permissions,
         er.permissions AS role_permissions
  FROM sessions s
  JOIN users u ON u.id = s.user_id
  JOIN tenants t ON t.id = s.tenant_id
  LEFT JOIN employee_roles er
    ON er.id = u.role_id OR (u.role_id IS NULL AND er.tenant_id = u.tenant_id AND er.slug = u.role)
  WHERE s.token_hash = p_hash
    AND s.expires_at > now()
    AND u.active
    AND t.status <> 'suspended';
$$;

GRANT EXECUTE ON FUNCTION auth_find_user(citext), auth_session(text) TO isp_app;

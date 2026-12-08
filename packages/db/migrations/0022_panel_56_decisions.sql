/* 0022_panel_56_decisions.sql — Schema extensions for the 56 finalized product decisions */

/* ───────── 1. Tenants: partial due cap, max branches & gateway access ───────── */
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS partial_due_cap_paisa bigint NOT NULL DEFAULT 20000 CHECK (partial_due_cap_paisa >= 0),
  ADD COLUMN IF NOT EXISTS max_branches int CHECK (max_branches IS NULL OR max_branches >= 1),
  ADD COLUMN IF NOT EXISTS gateway_access_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS pay_system_access_enabled boolean NOT NULL DEFAULT true;

ALTER TABLE merchant_profiles
  ADD COLUMN IF NOT EXISTS symbol_position text NOT NULL DEFAULT 'before' CHECK (symbol_position IN ('before', 'after')),
  ADD COLUMN IF NOT EXISTS decimal_places smallint NOT NULL DEFAULT 0 CHECK (decimal_places IN (0, 2)),
  ADD COLUMN IF NOT EXISTS default_lang text NOT NULL DEFAULT 'bn' CHECK (default_lang IN ('bn', 'en')),
  ADD COLUMN IF NOT EXISTS country text NOT NULL DEFAULT 'Bangladesh',
  ADD COLUMN IF NOT EXISTS monthly_price_paisa bigint NOT NULL DEFAULT 150000;

INSERT INTO extra_services_catalog (code, name, description, price_paisa, billing_cycle, stackable)
VALUES ('extra_branch', 'Extra Branch', 'Add additional isolated branches to your organization', 0, 'one_time', true)
ON CONFLICT (code) DO NOTHING;

GRANT SELECT, UPDATE (due_mode, retailer_enabled, partial_due_cap_paisa, max_branches, gateway_access_enabled, pay_system_access_enabled) ON tenants TO isp_app;

/* ───────── 2. Branches: address (NO phone) ───────── */
ALTER TABLE branches
  ADD COLUMN IF NOT EXISTS address text;

/* ───────── 3. Users: Expire extension max 3 days, Home Branch, Managed Branch, Specific Client Scope ───────── */
UPDATE users SET max_extend_days = 3 WHERE max_extend_days > 3;

DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'users'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%max_extend_days%'
  LOOP
    EXECUTE format('ALTER TABLE users DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE users ADD CONSTRAINT users_max_extend_days_check CHECK (max_extend_days BETWEEN 0 AND 3);

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS home_branch_id uuid REFERENCES branches(id),
  ADD COLUMN IF NOT EXISTS managed_branch_id uuid REFERENCES branches(id),
  ADD COLUMN IF NOT EXISTS specific_clients_only boolean NOT NULL DEFAULT false;

/* FIX 5: Default theme is Light for all new users (saved per-user on toggle) */
ALTER TABLE users ALTER COLUMN theme SET DEFAULT 'light';
UPDATE users SET theme = 'light' WHERE theme = 'dark';

/* Backfill home_branch_id for existing non-reseller users if NULL */
UPDATE users SET home_branch_id = branch_id WHERE home_branch_id IS NULL AND branch_id IS NOT NULL;

/* ───────── 4. Employee Specific Client Assignment, Payroll, Deposit Notifications ───────── */
CREATE TABLE IF NOT EXISTS employee_clients (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, client_id)
);

CREATE TABLE IF NOT EXISTS employee_payroll (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  month text NOT NULL CHECK (month ~ '^\d{4}-\d{2}$'),
  salary_paisa bigint NOT NULL DEFAULT 0 CHECK (salary_paisa >= 0),
  advance_paisa bigint NOT NULL DEFAULT 0 CHECK (advance_paisa >= 0),
  paid_paisa bigint NOT NULL DEFAULT 0 CHECK (paid_paisa >= 0),
  status text NOT NULL DEFAULT 'due' CHECK (status IN ('due', 'partial', 'paid')),
  note text,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, month)
);

CREATE TABLE IF NOT EXISTS employee_notifications (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES users(id),
  kind text NOT NULL DEFAULT 'deposit_reminder',
  amount_paisa bigint NOT NULL DEFAULT 0,
  message text NOT NULL,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

/* ───────── 5. Accounts: Bank Accounts, Ledger Transactions (Fund Transfer / Income / Expense) ───────── */
CREATE TABLE IF NOT EXISTS bank_accounts (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid REFERENCES branches(id),
  account_name text NOT NULL,
  account_no text NOT NULL,
  bank_name text NOT NULL,
  branch_name text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  opening_balance_paisa bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, bank_name, account_no)
);

CREATE TABLE IF NOT EXISTS bank_transactions (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  bank_account_id uuid NOT NULL REFERENCES bank_accounts(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('deposit', 'withdraw', 'income', 'expense', 'transfer_in', 'transfer_out')),
  amount_paisa bigint NOT NULL CHECK (amount_paisa > 0),
  counter_account_id uuid REFERENCES bank_accounts(id),
  reference text,
  note text,
  actor_id uuid REFERENCES users(id),
  occurred_on date NOT NULL DEFAULT CURRENT_DATE,
  created_at timestamptz NOT NULL DEFAULT now()
);

/* ───────── 6. Coupons & Payment Metadata ───────── */
CREATE TABLE IF NOT EXISTS coupons (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code citext NOT NULL,
  discount_paisa bigint NOT NULL CHECK (discount_paisa >= 0),
  min_bill_paisa bigint NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  expires_at date,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS coupon_code text,
  ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS billing_month text;

/* ───────── 7. Support Tickets: Cable Team Work, Pending status, Soft delete ───────── */
ALTER TABLE tickets ALTER COLUMN client_id DROP NOT NULL;

DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'tickets'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE tickets DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE tickets ADD CONSTRAINT tickets_status_check
  CHECK (status IN ('open', 'pending', 'in_progress', 'resolved', 'closed'));

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS ticket_type text NOT NULL DEFAULT 'client_problem' CHECK (ticket_type IN ('client_problem', 'cable_team_work')),
  ADD COLUMN IF NOT EXISTS area_location text,
  ADD COLUMN IF NOT EXISTS work_description text,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_by uuid REFERENCES users(id);

/* ───────── 8. Portal Offers (Price & Image) ───────── */
ALTER TABLE portal_offers
  ADD COLUMN IF NOT EXISTS price_paisa bigint,
  ADD COLUMN IF NOT EXISTS image_url text,
  ADD COLUMN IF NOT EXISTS package_id uuid REFERENCES packages(id);

/* ───────── 9. Reseller Profiles (Documents, Permissions, Router/Package/OLT Permits) ───────── */
CREATE TABLE IF NOT EXISTS reseller_profiles (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  phone text,
  address text,
  nid_number text,
  doc_nid boolean NOT NULL DEFAULT false,
  doc_trade_license boolean NOT NULL DEFAULT false,
  doc_photo boolean NOT NULL DEFAULT false,
  perm_edit boolean NOT NULL DEFAULT true,
  perm_profile boolean NOT NULL DEFAULT true,
  perm_billing_reports boolean NOT NULL DEFAULT true,
  perm_clients boolean NOT NULL DEFAULT true,
  perm_client_transfer boolean NOT NULL DEFAULT false,
  perm_login_as boolean NOT NULL DEFAULT true,
  perm_can_add_olt boolean NOT NULL DEFAULT true,
  use_own_gateway boolean NOT NULL DEFAULT false,
  has_own_mikrotik boolean NOT NULL DEFAULT false,
  perm_mikrotik_add boolean NOT NULL DEFAULT false,
  allowed_router_id uuid REFERENCES routers(id) ON DELETE SET NULL,
  allowed_package_ids uuid[] NOT NULL DEFAULT '{}',
  allowed_olt_ids uuid[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);

/* ───────── 10. Public Branding Lookup for Login Page (SECURITY DEFINER) ───────── */
CREATE OR REPLACE FUNCTION auth_tenant_branding(p_slug citext DEFAULT NULL)
RETURNS TABLE (slug text, company_name text, logo_data_url text, support_phone text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT t.slug::text, COALESCE(NULLIF(mp.company_name, ''), t.name) AS company_name,
         mp.logo_data_url, mp.support_phone
  FROM tenants t
  LEFT JOIN merchant_profiles mp ON mp.tenant_id = t.id
  WHERE t.status <> 'suspended'
    AND (p_slug IS NULL OR t.slug = p_slug)
  ORDER BY t.created_at ASC
  LIMIT 1;
$$;

/* ───────── 11. RLS & Permissions for new tables ───────── */
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'employee_clients','employee_payroll','employee_notifications',
    'bank_accounts','bank_transactions','coupons','reseller_profiles'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

/* Remaining Modules: Reseller, Accounts Cash/Deposits, Bulk Actions, Backup, Bandwidth, Customer Portal */

/* 1. Employee Cash Balance & Deposit Requests (Accounts) */
CREATE TABLE IF NOT EXISTS employee_cash_ledger (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('give_cash', 'collection', 'expense', 'deposit')),
  amount_paisa bigint NOT NULL CHECK (amount_paisa > 0),
  direction smallint NOT NULL CHECK (direction IN (1, -1)),
  note text,
  actor_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS employee_deposits (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES users(id),
  amount_paisa bigint NOT NULL CHECK (amount_paisa > 0),
  method text NOT NULL DEFAULT 'cash',
  note text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by uuid REFERENCES users(id),
  rejection_reason text,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

/* 2. Reseller Billing, Invoices & Ledger */
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS billing_model text NOT NULL DEFAULT 'prepaid_invoice' CHECK (billing_model IN ('prepaid_invoice', 'commission')),
  ADD COLUMN IF NOT EXISTS commission_percent numeric(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS free_line_limit int NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS panel_status text NOT NULL DEFAULT 'on' CHECK (panel_status IN ('on', 'off'));

CREATE TABLE IF NOT EXISTS reseller_package_access (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  reseller_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  package_id uuid NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
  custom_price_paisa bigint,
  PRIMARY KEY (reseller_id, package_id)
);

CREATE TABLE IF NOT EXISTS reseller_invoices (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  reseller_id uuid NOT NULL REFERENCES users(id),
  period date NOT NULL,
  total_paisa bigint NOT NULL DEFAULT 0,
  paid_paisa bigint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'partial', 'paid')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reseller_ledger (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  reseller_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('invoice', 'payment', 'adjustment')),
  amount_paisa bigint NOT NULL,
  reason text NOT NULL,
  actor_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

/* 3. Payment Replace & Reference Edit */
ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS is_reversed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS replaced_from_payment_id uuid REFERENCES payments(id),
  ADD COLUMN IF NOT EXISTS replace_reason text,
  ADD COLUMN IF NOT EXISTS reference text;

/* 4. Backup & Restore */
CREATE TABLE IF NOT EXISTS backups (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('auto', 'manual', 'pre_restore_safety')),
  status text NOT NULL DEFAULT 'success' CHECK (status IN ('success', 'incomplete', 'failed')),
  size_bytes bigint NOT NULL DEFAULT 0,
  checksum text,
  offsite_confirmed boolean NOT NULL DEFAULT true,
  keep_forever boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

/* 5. Bandwidth Monitor */
CREATE TABLE IF NOT EXISTS bandwidth_daily_aggregates (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  day date NOT NULL,
  upload_bytes bigint NOT NULL DEFAULT 0,
  download_bytes bigint NOT NULL DEFAULT 0,
  session_count int NOT NULL DEFAULT 0,
  PRIMARY KEY (client_id, day)
);

/* 6. Customer App & Portal */
CREATE TABLE IF NOT EXISTS portal_feature_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  allow_online_payment boolean NOT NULL DEFAULT true,
  allow_tickets boolean NOT NULL DEFAULT true,
  allow_package_change boolean NOT NULL DEFAULT true,
  allow_invoices boolean NOT NULL DEFAULT true,
  allow_bandwidth boolean NOT NULL DEFAULT true,
  allow_offers boolean NOT NULL DEFAULT true,
  allow_bulletin boolean NOT NULL DEFAULT true,
  allow_movie_server boolean NOT NULL DEFAULT false,
  movie_server_url text
);

CREATE TABLE IF NOT EXISTS portal_offers (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS portal_bulletins (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title text NOT NULL,
  body text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS package_change_requests (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  from_package_id uuid NOT NULL REFERENCES packages(id),
  to_package_id uuid NOT NULL REFERENCES packages(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'employee_cash_ledger','employee_deposits','reseller_package_access','reseller_invoices',
    'reseller_ledger','backups','bandwidth_daily_aggregates','portal_feature_settings',
    'portal_offers','portal_bulletins','package_change_requests'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

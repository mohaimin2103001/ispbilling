/* Merchant Profile, Payment Settings, 2FA, Extra Services & Total Collection */

CREATE TABLE IF NOT EXISTS merchant_profiles (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  personal_name text NOT NULL DEFAULT '',
  photo_data_url text,
  mobile text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  division text,
  district text,
  thana text,
  nid_enc bytea,
  nid_last4 text,
  nid_doc_enc bytea,
  company_name text NOT NULL DEFAULT '',
  logo_data_url text,
  trade_licence text,
  business_address text,
  support_phone text,
  support_whatsapp text,
  support_hours text,
  invoice_show_logo boolean NOT NULL DEFAULT true,
  invoice_show_address boolean NOT NULL DEFAULT true,
  invoice_show_mobile boolean NOT NULL DEFAULT true,
  invoice_footer_note text DEFAULT 'Thank you for your payment!',
  vat_percent numeric(5,2) NOT NULL DEFAULT 0 CHECK (vat_percent >= 0 AND vat_percent <= 100),
  currency text NOT NULL DEFAULT 'BDT',
  timezone text NOT NULL DEFAULT 'Asia/Dhaka',
  plan_name text NOT NULL DEFAULT 'Starter',
  client_limit int NOT NULL DEFAULT 500,
  next_payment_date date,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS otp_verifications (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type text NOT NULL CHECK (target_type IN ('mobile', 'email')),
  target_value text NOT NULL,
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_2fa (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  totp_secret_enc bytea NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  backup_codes_hash text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trusted_devices (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  device_label text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS ip_address text,
  ADD COLUMN IF NOT EXISTS user_agent text;

CREATE TABLE IF NOT EXISTS payment_gateways (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('bkash', 'sslcommerz', 'shurjopay')),
  enabled boolean NOT NULL DEFAULT false,
  sandbox boolean NOT NULL DEFAULT true,
  credentials_enc bytea,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider)
);

CREATE TABLE IF NOT EXISTS send_money_numbers (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('bkash', 'nagad', 'rocket')),
  phone_number text NOT NULL,
  label text NOT NULL DEFAULT '',
  pay_system_device_id uuid REFERENCES pay_system_devices(id) ON DELETE SET NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, phone_number)
);

CREATE TABLE IF NOT EXISTS extra_services_catalog (
  code text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL,
  price_paisa bigint NOT NULL DEFAULT 0,
  billing_cycle text NOT NULL CHECK (billing_cycle IN ('one_time', 'monthly', 'per_use')),
  stackable boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true
);

INSERT INTO extra_services_catalog (code, name, description, price_paisa, billing_cycle, stackable) VALUES
  ('expire_page_setup', 'Expire Page setup', 'Custom branded expire notification page for disconnected clients', 100000, 'one_time', false),
  ('voice_call', 'Voice Call service', 'Automated voice reminders; activation is free, calls billed from SMS/voice wallet', 0, 'per_use', false),
  ('user_limit_pack', 'User Limit Pack (+100)', '+100 clients above the plan limit (stackable)', 30000, 'monthly', true),
  ('sms_masking_setup', 'SMS Masking setup', 'Register your own ISP sender ID (masking) for SMS', 150000, 'one_time', false),
  ('assisted_migration', 'Assisted Migration', 'Vendor team migrates your data from previous billing software', 300000, 'one_time', false)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS merchant_extra_services (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  service_code text NOT NULL REFERENCES extra_services_catalog(code),
  active boolean NOT NULL DEFAULT true,
  quantity int NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  activated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, service_code)
);

CREATE TABLE IF NOT EXISTS platform_payments (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  amount_paisa bigint NOT NULL CHECK (amount_paisa > 0),
  description text NOT NULL,
  status text NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'pending', 'failed')),
  paid_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS receiving_number text;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'merchant_profiles','otp_verifications','user_2fa','trusted_devices',
    'payment_gateways','send_money_numbers','merchant_extra_services','platform_payments'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

GRANT SELECT ON extra_services_catalog TO isp_app;

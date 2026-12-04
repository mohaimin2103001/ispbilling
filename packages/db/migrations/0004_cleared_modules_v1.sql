/* Cleared Modules v1 — Schema & Migrations for Modules 1–10 */

/* ───────── 1. Tenant settings & Retailer toggle & Due mode ───────── */
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS due_mode smallint NOT NULL DEFAULT 1 CHECK (due_mode IN (1, 2)),
  ADD COLUMN IF NOT EXISTS retailer_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS free_client_bill_zero boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS vip_grace_days int NOT NULL DEFAULT 30;

/* ───────── 2. Hierarchy: Branch → POP → Zone → Area → Splitter Box ───────── */
CREATE TABLE IF NOT EXISTS zones (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  pop_id uuid NOT NULL REFERENCES pops(id),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, pop_id, name)
);

ALTER TABLE areas
  ADD COLUMN IF NOT EXISTS zone_id uuid REFERENCES zones(id);

CREATE TABLE IF NOT EXISTS splitter_boxes (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  pop_id uuid NOT NULL REFERENCES pops(id),
  area_id uuid REFERENCES areas(id),
  name text NOT NULL,
  capacity int NOT NULL DEFAULT 8,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, pop_id, name)
);

/* ───────── 3. Users: Reseller chain, branch scoping, caps ───────── */
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS parent_user_id uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS max_extend_days smallint NOT NULL DEFAULT 3 CHECK (max_extend_days BETWEEN 0 AND 10),
  ADD COLUMN IF NOT EXISTS max_discount_paisa bigint NOT NULL DEFAULT 0 CHECK (max_discount_paisa >= 0);

DROP FUNCTION IF EXISTS auth_find_user(citext);
CREATE FUNCTION auth_find_user(p_email citext)
RETURNS TABLE (
  id uuid, tenant_id uuid, branch_id uuid, parent_user_id uuid,
  name text, role text, permissions text[], password_hash text
)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id, u.tenant_id, u.branch_id, u.parent_user_id, u.name, u.role, u.permissions, u.password_hash
  FROM users u JOIN tenants t ON t.id = u.tenant_id
  WHERE u.email = p_email AND u.active AND t.status <> 'suspended';
$$;

DROP FUNCTION IF EXISTS auth_session(text);
CREATE FUNCTION auth_session(p_hash text)
RETURNS TABLE (
  user_id uuid, tenant_id uuid, branch_id uuid, parent_user_id uuid,
  name text, role text, permissions text[]
)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id, u.tenant_id, u.branch_id, u.parent_user_id, u.name, u.role, u.permissions
  FROM sessions s JOIN users u ON u.id = s.user_id JOIN tenants t ON t.id = s.tenant_id
  WHERE s.token_hash = p_hash AND s.expires_at > now() AND u.active AND t.status <> 'suspended';
$$;

/* ───────── 4. Packages (Module 2): BDIX, quota, FUP, schedules, burst ───────── */
ALTER TABLE packages
  ADD COLUMN IF NOT EXISTS bdix_speed_mbps int CHECK (bdix_speed_mbps IS NULL OR bdix_speed_mbps > 0),
  ADD COLUMN IF NOT EXISTS quota_type text NOT NULL DEFAULT 'none' CHECK (quota_type IN ('none', 'total', 'daily', 'weekly')),
  ADD COLUMN IF NOT EXISTS quota_mb bigint CHECK (quota_mb IS NULL OR quota_mb > 0),
  ADD COLUMN IF NOT EXISTS quota_action text NOT NULL DEFAULT 'disconnect' CHECK (quota_action IN ('disconnect', 'fup')),
  ADD COLUMN IF NOT EXISTS fup_speed_mbps int CHECK (fup_speed_mbps IS NULL OR fup_speed_mbps > 0),
  ADD COLUMN IF NOT EXISTS time_schedules jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS burst_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS burst_config jsonb;

/* ───────── 5. Clients (Module 3 & 8): types, billing systems, block/inactive, MAC, geo ───────── */
ALTER TABLE clients DROP CONSTRAINT IF EXISTS clients_status_check;
ALTER TABLE clients ADD CONSTRAINT clients_status_check
  CHECK (status IN ('active', 'expired', 'due', 'inactive', 'blocked', 'disabled', 'left'));

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS pop_id uuid REFERENCES pops(id),
  ADD COLUMN IF NOT EXISTS zone_id uuid REFERENCES zones(id),
  ADD COLUMN IF NOT EXISTS splitter_box_id uuid REFERENCES splitter_boxes(id),
  ADD COLUMN IF NOT EXISTS reseller_id uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS client_type text NOT NULL DEFAULT 'regular' CHECK (client_type IN ('regular', 'free', 'vip')),
  ADD COLUMN IF NOT EXISTS billing_system text NOT NULL DEFAULT 'fixed_date' CHECK (billing_system IN ('fixed_date', 'date_to_date')),
  ADD COLUMN IF NOT EXISTS creation_mode text NOT NULL DEFAULT 'full' CHECK (creation_mode IN ('full', 'less_info')),
  ADD COLUMN IF NOT EXISTS mac_address text,
  ADD COLUMN IF NOT EXISTS is_mac_user boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS no_expire boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS due_run_until date,
  ADD COLUMN IF NOT EXISTS is_blocked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS blocked_at timestamptz,
  ADD COLUMN IF NOT EXISTS blocked_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS is_inactive boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS inactive_at timestamptz,
  ADD COLUMN IF NOT EXISTS latitude double precision,
  ADD COLUMN IF NOT EXISTS longitude double precision,
  ADD COLUMN IF NOT EXISTS is_online boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_logout_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_terminate_cause text,
  ADD COLUMN IF NOT EXISTS router_id uuid REFERENCES routers(id);

CREATE INDEX IF NOT EXISTS clients_mac_idx ON clients (tenant_id, mac_address) WHERE mac_address IS NOT NULL;
CREATE INDEX IF NOT EXISTS clients_reseller_idx ON clients (tenant_id, reseller_id) WHERE reseller_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS clients_expires_on_idx ON clients (tenant_id, expires_on) WHERE deleted_at IS NULL;

/* ───────── 6. Discounts (Module 8.6): Permanent & This-Month, employee tracking ───────── */
CREATE TABLE IF NOT EXISTS client_discounts (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  client_id uuid NOT NULL REFERENCES clients(id),
  discount_type text NOT NULL CHECK (discount_type IN ('permanent', 'this_month')),
  amount_paisa bigint NOT NULL CHECK (amount_paisa >= 0),
  month_period date,
  given_by uuid REFERENCES users(id),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS client_discounts_idx ON client_discounts (tenant_id, client_id, created_at DESC);

/* ───────── 7. Payments (Module 8.5): 10 methods & Collector Deposit ───────── */
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_method_check;
ALTER TABLE payments ADD CONSTRAINT payments_method_check
  CHECK (method IN ('cash', 'bkash', 'nagad', 'rocket', 'upay', 'bank', 'sslcommerz', 'shurjopay', 'gateway', 'voucher', 'other'));

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS discount_paisa bigint NOT NULL DEFAULT 0 CHECK (discount_paisa >= 0),
  ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'manual' CHECK (channel IN ('manual', 'gateway', 'pay_system', 'webhook'));

/* ───────── 8. Routers & MikroTik Sync (Module 4) ───────── */
ALTER TABLE routers
  ADD COLUMN IF NOT EXISTS pop_id uuid REFERENCES pops(id),
  ADD COLUMN IF NOT EXISTS username text NOT NULL DEFAULT 'admin',
  ADD COLUMN IF NOT EXISTS password_enc bytea,
  ADD COLUMN IF NOT EXISTS last_sync_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_sync_status text NOT NULL DEFAULT 'idle' CHECK (last_sync_status IN ('idle', 'running', 'done', 'failed')),
  ADD COLUMN IF NOT EXISTS last_sync_error text,
  ADD COLUMN IF NOT EXISTS total_users int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS online_users int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS offline_users int NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS router_ppp_profiles (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  router_id uuid NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
  profile_name text NOT NULL,
  rate_limit text,
  local_address text,
  remote_address text,
  selected_for_sync boolean NOT NULL DEFAULT false,
  package_id uuid REFERENCES packages(id),
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (router_id, profile_name)
);

CREATE TABLE IF NOT EXISTS router_sync_runs (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  router_id uuid NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('packages', 'users', 'mac_users', 'auto_heal')),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  total_users int NOT NULL DEFAULT 0,
  online_users int NOT NULL DEFAULT 0,
  offline_users int NOT NULL DEFAULT 0,
  restored_count int NOT NULL DEFAULT 0,
  error_reason text,
  errors jsonb NOT NULL DEFAULT '[]'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE IF NOT EXISTS unauthorized_logins (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  router_id uuid NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
  pppoe_username citext NOT NULL,
  mac_address text,
  ip_address inet,
  detected_at timestamptz NOT NULL DEFAULT now(),
  resolved boolean NOT NULL DEFAULT false,
  UNIQUE (router_id, pppoe_username)
);

/* ───────── 9. OLT / ONU (Module 5) ───────── */
CREATE TABLE IF NOT EXISTS olts (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  branch_id uuid REFERENCES branches(id),
  pop_id uuid REFERENCES pops(id),
  name text NOT NULL,
  host text NOT NULL,
  snmp_port int NOT NULL DEFAULT 161,
  snmp_community_enc bytea,
  sys_object_id text,
  brand text NOT NULL DEFAULT 'generic',
  pon_type text NOT NULL DEFAULT 'epon' CHECK (pon_type IN ('epon', 'gpon', 'generic')),
  status text NOT NULL DEFAULT 'unknown' CHECK (status IN ('online', 'offline', 'unknown')),
  last_sync_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS olt_onus (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  olt_id uuid NOT NULL REFERENCES olts(id) ON DELETE CASCADE,
  pon_port text NOT NULL,
  onu_index int NOT NULL,
  mac_address text,
  serial_number text,
  status text NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'offline', 'los', 'dying_gasp')),
  rx_power_dbm double precision,
  tx_power_dbm double precision,
  weak_signal boolean NOT NULL DEFAULT false,
  distance_meters int,
  last_down_cause text,
  client_id uuid REFERENCES clients(id),
  last_seen_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (olt_id, pon_port, onu_index)
);

CREATE TABLE IF NOT EXISTS olt_optical_history (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  onu_id uuid NOT NULL REFERENCES olt_onus(id) ON DELETE CASCADE,
  granularity text NOT NULL DEFAULT 'raw' CHECK (granularity IN ('raw', 'hourly')),
  rx_power_dbm double precision,
  tx_power_dbm double precision,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS olt_optical_history_idx ON olt_optical_history (onu_id, granularity, recorded_at DESC);

CREATE TABLE IF NOT EXISTS olt_alerts (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  olt_id uuid NOT NULL REFERENCES olts(id) ON DELETE CASCADE,
  onu_id uuid REFERENCES olt_onus(id) ON DELETE CASCADE,
  alert_type text NOT NULL CHECK (alert_type IN ('weak_signal', 'power_drop_3db', 'below_minus_25', 'fiber_cut', 'olt_down')),
  message_key text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  acknowledged boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

/* ───────── 10. IP Log Server (Module 7) ───────── */
CREATE TABLE IF NOT EXISTS ip_sessions (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  router_id uuid REFERENCES routers(id),
  client_id uuid REFERENCES clients(id),
  pppoe_username citext NOT NULL,
  assigned_ip inet NOT NULL,
  mac_address text,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  terminate_cause text
);
CREATE INDEX IF NOT EXISTS ip_sessions_reverse_idx ON ip_sessions (tenant_id, assigned_ip, started_at, ended_at);
CREATE INDEX IF NOT EXISTS ip_sessions_client_idx ON ip_sessions (tenant_id, client_id, started_at DESC);

CREATE TABLE IF NOT EXISTS ip_sessions_archive (
  LIKE ip_sessions INCLUDING DEFAULTS
);

/* ───────── 11. Pay System & Balance Chain & Collection Accounts (Module 8.5) ───────── */
CREATE TABLE IF NOT EXISTS collection_accounts (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  provider text NOT NULL CHECK (provider IN ('bkash', 'nagad', 'rocket', 'upay', 'bank')),
  account_number text NOT NULL,
  sender_id text NOT NULL,
  last_balance_paisa bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, account_number)
);

CREATE TABLE IF NOT EXISTS pay_system_devices (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  device_uid text NOT NULL,
  device_name text NOT NULL,
  vendor_user_id text NOT NULL,
  sim1_number text,
  sim2_number text,
  status text NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'offline')),
  last_heartbeat_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, device_uid)
);

ALTER TABLE incoming_transfers DROP CONSTRAINT IF EXISTS incoming_transfers_status_check;
ALTER TABLE incoming_transfers ADD CONSTRAINT incoming_transfers_status_check
  CHECK (status IN ('matched', 'unmatched', 'assigned', 'suspicious', 'approved', 'rejected', 'duplicate'));

ALTER TABLE incoming_transfers
  ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'webhook' CHECK (channel IN ('pay_system', 'gateway', 'webhook')),
  ADD COLUMN IF NOT EXISTS balance_before_paisa bigint,
  ADD COLUMN IF NOT EXISTS balance_after_paisa bigint,
  ADD COLUMN IF NOT EXISTS sender_id text,
  ADD COLUMN IF NOT EXISTS hold_reason_key text,
  ADD COLUMN IF NOT EXISTS raw_payload jsonb;

/* ───────── 12. Staged Reminders (Module 10) ───────── */
CREATE TABLE IF NOT EXISTS staged_reminders (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  offset_days int NOT NULL, -- negative = before bill date, 0 = on bill date, positive = after bill date
  template_code text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, offset_days)
);

/* ───────── Enable RLS & Grant isp_app on all new tenant tables ───────── */
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'zones','splitter_boxes','client_discounts','router_ppp_profiles','router_sync_runs',
    'unauthorized_logins','olts','olt_onus','olt_optical_history','olt_alerts',
    'ip_sessions','ip_sessions_archive','collection_accounts','pay_system_devices','staged_reminders'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO isp_app;

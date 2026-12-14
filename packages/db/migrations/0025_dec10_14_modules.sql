-- 0025_dec10_14_modules.sql
-- Complete schema additions for the 10–14 December 2026 AutoNovaQ ISP Billing brief:
-- 1. Router MAC (caller-id), Last Online, MAC Binding, Package Change date, Reseller CSV reject reason
-- 2. OLT 30-min sync, Extra Users, full ONU metrics, RX colors (-12/-24/-27)
-- 3. Area Down Telegram alert, Telegram settings, Reseller Telegram config, Abnormal Bandwidth alert
-- 4. Router CPU/RAM/WAN Ping telemetry & 24h samples, CGNAT Outbound Tunnel, Command Queue retry
-- 5. GIS coordinates across hierarchy & devices (no fiber route lines)
-- 6. VAT ledger & invoice/payment columns, Payment Refunds
-- 7. Field Schedule, Asset Management (Feature 38), White-Label Branding (Feature 39)
-- 8. Offer Vouchers, Printed Vouchers, 3-wrong-code Client Locks, Referral Links, AI KB

/* ───────── 1. Clients: Last Online, Router MAC, MAC Binding, CSV Pending & Audit ───────── */
ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS last_seen_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_caller_id_mac text,
  ADD COLUMN IF NOT EXISTS router_mac_vendor text,
  ADD COLUMN IF NOT EXISTS mac_bound boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS mac_bind_mode text NOT NULL DEFAULT 'warn' CHECK (mac_bind_mode IN ('off', 'warn', 'block')),
  ADD COLUMN IF NOT EXISTS rejection_reason text,
  ADD COLUMN IF NOT EXISTS imported_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS package_changed_at date;

ALTER TABLE clients DROP CONSTRAINT IF EXISTS clients_approval_status_check;
ALTER TABLE clients ADD CONSTRAINT clients_approval_status_check
  CHECK (approval_status IN ('pending', 'approved', 'rejected'));

/* ───────── 2. OLTs & OLT Users (ONUs) ───────── */
ALTER TABLE olts
  ADD COLUMN IF NOT EXISTS sync_interval_min integer NOT NULL DEFAULT 30 CHECK (sync_interval_min BETWEEN 5 AND 1440),
  ADD COLUMN IF NOT EXISTS last_successful_sync_at timestamptz,
  ADD COLUMN IF NOT EXISTS pon_port_count integer,
  ADD COLUMN IF NOT EXISTS write_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS latitude double precision,
  ADD COLUMN IF NOT EXISTS longitude double precision;

UPDATE olts SET sync_interval_min = 30 WHERE sync_interval_min <> 30;

ALTER TABLE olt_onus
  ADD COLUMN IF NOT EXISTS distance_m integer,
  ADD COLUMN IF NOT EXISTS voltage_v numeric(6,2),
  ADD COLUMN IF NOT EXISTS temperature_c numeric(6,2),
  ADD COLUMN IF NOT EXISTS onu_model text,
  ADD COLUMN IF NOT EXISTS router_mac text,
  ADD COLUMN IF NOT EXISTS router_vendor text,
  ADD COLUMN IF NOT EXISTS match_source text,
  ADD COLUMN IF NOT EXISTS offline_reason text,
  ADD COLUMN IF NOT EXISTS is_extra_user boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS disabled_on_olt boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_synced_at timestamptz;

/* ───────── 3. Routers: CPU/RAM, WAN Ping, CGNAT Tunnel, GIS Coordinates ───────── */
ALTER TABLE routers
  ADD COLUMN IF NOT EXISTS connection_mode text NOT NULL DEFAULT 'direct' CHECK (connection_mode IN ('direct', 'tunnel')),
  ADD COLUMN IF NOT EXISTS tunnel_account text,
  ADD COLUMN IF NOT EXISTS tunnel_ip inet,
  ADD COLUMN IF NOT EXISTS tunnel_secret_enc bytea,
  ADD COLUMN IF NOT EXISTS tunnel_status text NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS tunnel_last_seen_at timestamptz,
  ADD COLUMN IF NOT EXISTS tunnel_last_disconnect_reason text,
  ADD COLUMN IF NOT EXISTS cpu_load integer,
  ADD COLUMN IF NOT EXISTS memory_used_bytes bigint,
  ADD COLUMN IF NOT EXISTS memory_total_bytes bigint,
  ADD COLUMN IF NOT EXISTS wan_latency_ms numeric(10,2),
  ADD COLUMN IF NOT EXISTS wan_loss_percent numeric(6,2),
  ADD COLUMN IF NOT EXISTS wan_jitter_ms numeric(10,2),
  ADD COLUMN IF NOT EXISTS wan_ping_target text NOT NULL DEFAULT '8.8.8.8',
  ADD COLUMN IF NOT EXISTS resource_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS latitude double precision,
  ADD COLUMN IF NOT EXISTS longitude double precision;

CREATE TABLE IF NOT EXISTS router_health_samples (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  router_id uuid NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
  cpu_load integer,
  memory_used_bytes bigint,
  memory_total_bytes bigint,
  latency_ms numeric(10,2),
  packet_loss_pct numeric(6,2),
  jitter_ms numeric(10,2),
  sampled_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_router_health_router_time ON router_health_samples (tenant_id, router_id, sampled_at DESC);
ALTER TABLE router_health_samples ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON router_health_samples USING (tenant_id = app_tenant());

/* ───────── 4. Outbox Command Queue + Retry ───────── */
ALTER TABLE outbox
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'confirmed', 'failed')),
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_attempts integer NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS next_retry_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_error text;

CREATE INDEX IF NOT EXISTS idx_outbox_pending_retry ON outbox (status, next_retry_at) WHERE status IN ('pending', 'sent');

/* ───────── 5. Geography GIS Coordinates & Flexible Box Hierarchy ───────── */
ALTER TABLE pops ADD COLUMN IF NOT EXISTS latitude double precision, ADD COLUMN IF NOT EXISTS longitude double precision;
ALTER TABLE zones ADD COLUMN IF NOT EXISTS latitude double precision, ADD COLUMN IF NOT EXISTS longitude double precision;
ALTER TABLE areas ADD COLUMN IF NOT EXISTS latitude double precision, ADD COLUMN IF NOT EXISTS longitude double precision;
ALTER TABLE splitter_boxes
  ADD COLUMN IF NOT EXISTS parent_box_id uuid REFERENCES splitter_boxes(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS latitude double precision,
  ADD COLUMN IF NOT EXISTS longitude double precision;

/* ───────── 6. VAT Ledger & Payment Refunds ───────── */
ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS subtotal_paisa bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS vat_percent numeric(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS vat_paisa bigint NOT NULL DEFAULT 0;

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS vat_paisa bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS vat_percent numeric(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS refunded_paisa bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS vat_ledger (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  payment_id uuid REFERENCES payments(id) ON DELETE SET NULL,
  invoice_id uuid REFERENCES invoices(id) ON DELETE SET NULL,
  bill_paisa bigint NOT NULL DEFAULT 0,
  discount_paisa bigint NOT NULL DEFAULT 0,
  vat_percent numeric(5,2) NOT NULL DEFAULT 0,
  vat_paisa bigint NOT NULL DEFAULT 0,
  billing_month text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_vat_ledger_month ON vat_ledger (tenant_id, billing_month, created_at DESC);
ALTER TABLE vat_ledger ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON vat_ledger USING (tenant_id = app_tenant());

CREATE TABLE IF NOT EXISTS payment_refunds (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  payment_id uuid NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  collector_id uuid REFERENCES users(id) ON DELETE SET NULL,
  amount_paisa bigint NOT NULL CHECK (amount_paisa > 0),
  method text NOT NULL CHECK (method IN ('cash', 'bkash', 'nagad', 'bank', 'gateway')),
  reason text NOT NULL,
  rolled_back_validity boolean NOT NULL DEFAULT false,
  previous_expires_on date,
  closed_month boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payment_refunds_time ON payment_refunds (tenant_id, created_at DESC);
ALTER TABLE payment_refunds ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payment_refunds USING (tenant_id = app_tenant());

/* ───────── 7. Telegram Settings, White-Label & Area Down Incidents & Alert Expansion ───────── */
ALTER TABLE merchant_profiles
  ADD COLUMN IF NOT EXISTS vat_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS telegram_bot_token_enc bytea,
  ADD COLUMN IF NOT EXISTS telegram_recipients jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS telegram_notify_incident boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS telegram_notify_update boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS telegram_notify_recovery boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS telegram_notify_abnormal_bw boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS alert_thresholds jsonb NOT NULL DEFAULT '{"pon_min_down":3,"pon_pct":50,"box_min_down":5,"box_pct":50,"area_min_down":10,"area_pct":30,"zone_min_down":10,"zone_pct":30,"pop_min_down":20,"pop_pct":30,"cpu_pct":85,"ram_pct":90,"wan_loss_pct":20,"wan_latency_mult":3,"abnormal_bw_mult":3}'::jsonb,
  ADD COLUMN IF NOT EXISTS brand_color text NOT NULL DEFAULT '#0f9d58',
  ADD COLUMN IF NOT EXISTS custom_domain text,
  ADD COLUMN IF NOT EXISTS subdomain_slug text;

ALTER TABLE reseller_profiles
  ADD COLUMN IF NOT EXISTS telegram_chat_id text,
  ADD COLUMN IF NOT EXISTS telegram_bot_token_enc bytea;

ALTER TABLE network_alerts DROP CONSTRAINT IF EXISTS network_alerts_category_check;
ALTER TABLE network_alerts ADD CONSTRAINT network_alerts_category_check
  CHECK (category IN ('mikrotik', 'olt', 'area_down', 'bandwidth', 'security', 'command'));

ALTER TABLE network_alerts DROP CONSTRAINT IF EXISTS network_alerts_alert_type_check;
ALTER TABLE network_alerts ADD CONSTRAINT network_alerts_alert_type_check
  CHECK (alert_type IN (
    'router_test_failed', 'router_sync_failed', 'router_unreachable', 'auto_heal_restore',
    'olt_down', 'login_failed', 'weak_signal', 'too_strong_signal', 'power_drop_3db',
    'below_minus_25', 'fiber_cut', 'power_off',
    'area_down', 'abnormal_bandwidth', 'router_cpu_high', 'router_ram_high',
    'wan_packet_loss', 'wan_latency_high', 'tunnel_down', 'mac_mismatch', 'command_failed'
  ));

CREATE TABLE IF NOT EXISTS area_down_incidents (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  owner_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  scope_type text NOT NULL CHECK (scope_type IN ('pon', 'box', 'area', 'zone', 'pop')),
  scope_id text NOT NULL,
  scope_name text NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'acknowledged', 'recovered')),
  total_count int NOT NULL DEFAULT 0,
  down_count int NOT NULL DEFAULT 0,
  last_reported_down_count int NOT NULL DEFAULT 0,
  probable_cause text NOT NULL DEFAULT 'unknown',
  cut_location text,
  box_breakdown jsonb NOT NULL DEFAULT '[]'::jsonb,
  ack_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ack_at timestamptz,
  recovered_below_since timestamptz,
  recovered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_area_down_open ON area_down_incidents (tenant_id, scope_type, scope_id, state);
ALTER TABLE area_down_incidents ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON area_down_incidents USING (tenant_id = app_tenant());

CREATE TABLE IF NOT EXISTS abnormal_bandwidth_alerts (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  alert_date date NOT NULL,
  today_bytes bigint NOT NULL,
  baseline_bytes bigint NOT NULL,
  multiple numeric(6,2) NOT NULL,
  acknowledged boolean NOT NULL DEFAULT false,
  acknowledged_by uuid REFERENCES users(id) ON DELETE SET NULL,
  acknowledged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, client_id, alert_date)
);
ALTER TABLE abnormal_bandwidth_alerts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON abnormal_bandwidth_alerts USING (tenant_id = app_tenant());

/* ───────── 8. Field Schedule ───────── */
CREATE TABLE IF NOT EXISTS field_schedules (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  technician_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  ticket_id uuid REFERENCES tickets(id) ON DELETE SET NULL,
  area_id uuid REFERENCES areas(id) ON DELETE SET NULL,
  scheduled_date date NOT NULL,
  slot_start time NOT NULL,
  slot_end time NOT NULL,
  title text NOT NULL,
  notes text,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'in_progress', 'completed', 'cancelled')),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_field_schedules_date ON field_schedules (tenant_id, scheduled_date, technician_id);
ALTER TABLE field_schedules ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON field_schedules USING (tenant_id = app_tenant());

/* ───────── 9. Feature 38: Asset Management ───────── */
CREATE TABLE IF NOT EXISTS asset_categories (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL,
  useful_life_years numeric(5,2) NOT NULL DEFAULT 5 CHECK (useful_life_years > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);
ALTER TABLE asset_categories ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON asset_categories USING (tenant_id = app_tenant());

CREATE TABLE IF NOT EXISTS assets (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_tag text NOT NULL,
  name text NOT NULL,
  category_id uuid REFERENCES asset_categories(id) ON DELETE SET NULL,
  category_name text NOT NULL DEFAULT 'Network',
  brand_model text,
  serial_number text,
  mac_address text,
  photo_data_url text,
  purchase_date date,
  purchase_price_paisa bigint NOT NULL DEFAULT 0,
  useful_life_years numeric(5,2) NOT NULL DEFAULT 5,
  supplier text,
  warranty_end_date date,
  branch_id uuid REFERENCES branches(id) ON DELETE SET NULL,
  pop_id uuid REFERENCES pops(id) ON DELETE SET NULL,
  location_label text,
  custodian_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  condition text NOT NULL DEFAULT 'good' CHECK (condition IN ('new', 'good', 'damaged', 'under_repair', 'disposed')),
  router_id uuid REFERENCES routers(id) ON DELETE SET NULL,
  olt_id uuid REFERENCES olts(id) ON DELETE SET NULL,
  disposed_at date,
  disposal_reason text,
  disposal_sale_paisa bigint,
  disposal_buyer text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, asset_tag)
);
ALTER TABLE assets ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON assets USING (tenant_id = app_tenant());

CREATE TABLE IF NOT EXISTS asset_movements (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  from_location text,
  to_location text,
  from_custodian_id uuid REFERENCES users(id) ON DELETE SET NULL,
  to_custodian_id uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  note text,
  moved_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE asset_movements ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON asset_movements USING (tenant_id = app_tenant());

CREATE TABLE IF NOT EXISTS asset_maintenance (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  service_date date NOT NULL,
  work_done text NOT NULL,
  cost_paisa bigint NOT NULL DEFAULT 0,
  vendor_or_tech text,
  next_service_date date,
  expense_id uuid REFERENCES expenses(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE asset_maintenance ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON asset_maintenance USING (tenant_id = app_tenant());

/* ───────── 10. Extra Services White-Label SKU & Hosted Expire Page ───────── */
INSERT INTO extra_services_catalog (code, name, description, price_paisa, billing_cycle, stackable) VALUES
  ('white_label', 'White-Label Branding', 'Configure custom brand colors, ISP domain CNAME with auto SSL & branded portal', 500000, 'one_time', false),
  ('expire_page_setup', 'Expire Page setup', 'Custom branded expire notification page for disconnected clients', 100000, 'one_time', false)
ON CONFLICT (code) DO UPDATE SET price_paisa = EXCLUDED.price_paisa;

/* ───────── 11. Offer Vouchers, Printed Bearer Vouchers, Client Locks, Referrals, AI KB ───────── */
CREATE TABLE IF NOT EXISTS voucher_batches (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('auto', 'printed', 'pppoe_offer')),
  title text NOT NULL,
  offer_text text,
  discount_type text NOT NULL CHECK (discount_type IN ('fixed', 'percent')),
  discount_value bigint NOT NULL CHECK (discount_value > 0),
  validity_days integer NOT NULL DEFAULT 15,
  quantity integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE voucher_batches ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON voucher_batches USING (tenant_id = app_tenant());

CREATE TABLE IF NOT EXISTS offer_vouchers (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  batch_id uuid REFERENCES voucher_batches(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('auto', 'printed', 'pppoe_offer')),
  code_hash text NOT NULL,
  code_last2 text NOT NULL,
  client_id uuid REFERENCES clients(id) ON DELETE CASCADE,
  is_bearer boolean NOT NULL DEFAULT false,
  offer_text text,
  discount_type text NOT NULL CHECK (discount_type IN ('fixed', 'percent')),
  discount_value bigint NOT NULL CHECK (discount_value > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'redeemed', 'expired')),
  sent_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  redeemed_at timestamptz,
  redeemed_by_client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  redeemed_door text CHECK (redeemed_door IN ('client_app', 'portal', 'website', 'office')),
  redeemed_payment_id uuid REFERENCES payments(id) ON DELETE SET NULL,
  UNIQUE (tenant_id, code_hash)
);
CREATE INDEX IF NOT EXISTS idx_offer_vouchers_client ON offer_vouchers (tenant_id, client_id, sent_at DESC);
ALTER TABLE offer_vouchers ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON offer_vouchers USING (tenant_id = app_tenant());

CREATE TABLE IF NOT EXISTS client_voucher_locks (
  client_id uuid PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  failed_attempts integer NOT NULL DEFAULT 0,
  locked boolean NOT NULL DEFAULT false,
  locked_at timestamptz,
  unlocked_by uuid REFERENCES users(id) ON DELETE SET NULL,
  unlocked_at timestamptz
);
ALTER TABLE client_voucher_locks ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON client_voucher_locks USING (tenant_id = app_tenant());

CREATE TABLE IF NOT EXISTS referral_links (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  referrer_client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  referred_client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  requested_bonus_paisa bigint NOT NULL CHECK (requested_bonus_paisa >= 0),
  awarded_bonus_paisa bigint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'credited', 'expired_window')),
  created_at timestamptz NOT NULL DEFAULT now(),
  credited_at timestamptz,
  UNIQUE (tenant_id, referred_client_id)
);
ALTER TABLE referral_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON referral_links USING (tenant_id = app_tenant());

CREATE TABLE IF NOT EXISTS ai_kb_entries (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  topic text NOT NULL,
  keywords text[] NOT NULL DEFAULT '{}',
  answer_en text NOT NULL,
  answer_bn text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE ai_kb_entries ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_kb_entries USING (tenant_id = app_tenant());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'router_health_samples',
    'vat_ledger',
    'payment_refunds',
    'area_down_incidents',
    'abnormal_bandwidth_alerts',
    'field_schedules',
    'asset_categories',
    'assets',
    'asset_movements',
    'asset_maintenance',
    'voucher_batches',
    'offer_vouchers',
    'client_voucher_locks',
    'referral_links',
    'ai_kb_entries'
  ] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public_expire_lookup(p_pppoe text, p_slug text DEFAULT NULL)
RETURNS TABLE (
  "clientName" text,
  status text,
  "duePaisa" text,
  "monthlyBillPaisa" text,
  "expiresOn" text,
  "companyName" text,
  "supportPhone" text,
  "brandColor" text
)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT c.name, c.status, c.due_paisa::text,
         GREATEST(0, p.price_paisa - c.discount_paisa)::text,
         to_char(c.expires_on, 'YYYY-MM-DD'),
         COALESCE(NULLIF(mp.company_name, ''), t.name),
         mp.support_phone,
         COALESCE(mp.brand_color, '#0f9d58')
  FROM clients c
  JOIN tenants t ON t.id = c.tenant_id
  JOIN packages p ON p.id = c.package_id
  LEFT JOIN merchant_profiles mp ON mp.tenant_id = t.id
  WHERE c.deleted_at IS NULL
    AND t.status <> 'suspended'
    AND lower(c.pppoe_username::text) = lower(p_pppoe)
    AND (NULLIF(p_slug, '') IS NULL OR t.slug::text = p_slug OR mp.subdomain_slug = p_slug)
  ORDER BY t.created_at ASC
  LIMIT 1;
$$;
GRANT EXECUTE ON FUNCTION public_expire_lookup(text, text) TO isp_app;

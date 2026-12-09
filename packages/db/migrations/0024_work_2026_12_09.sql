/* 0024_work_2026_12_09.sql — Client ID Series, Promise Days (0–5), 26-col Bulk CSV, Tickets/Fiber, 15 Customer App Switches, Blacklist, Gateway Fee, CTI/PBX Call Center */

/* ───────── 1. Tenants: Client ID Series & Promise Days (0–5) ───────── */
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS client_id_start text NOT NULL DEFAULT '100',
  ADD COLUMN IF NOT EXISTS client_id_mode text NOT NULL DEFAULT 'series' CHECK (client_id_mode IN ('series', 'pppoe')),
  ADD COLUMN IF NOT EXISTS client_id_pppoe_allowed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS promise_days_cap int NOT NULL DEFAULT 5 CHECK (promise_days_cap BETWEEN 0 AND 5),
  ADD COLUMN IF NOT EXISTS merchant_promise_days int NOT NULL DEFAULT 0 CHECK (merchant_promise_days BETWEEN 0 AND 5);

GRANT SELECT, UPDATE (
  client_id_start,
  client_id_mode,
  client_id_pppoe_allowed,
  promise_days_cap,
  merchant_promise_days
) ON tenants TO isp_app;

/* ───────── 2. Users & Reseller Profiles: Promise Days (0–5), Client ID Prefix & MAC Partner ───────── */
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

ALTER TABLE users ADD CONSTRAINT users_max_extend_days_check CHECK (max_extend_days BETWEEN 0 AND 5);
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS promise_days int NOT NULL DEFAULT 0 CHECK (promise_days BETWEEN 0 AND 5);

ALTER TABLE reseller_profiles
  ADD COLUMN IF NOT EXISTS perm_custom_client_id boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS client_id_custom_name text,
  ADD COLUMN IF NOT EXISTS client_id_start text,
  ADD COLUMN IF NOT EXISTS client_id_prefix text,
  ADD COLUMN IF NOT EXISTS is_mac_partner boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS reseller_profiles_tenant_prefix_uniq
  ON reseller_profiles (tenant_id, upper(client_id_prefix))
  WHERE client_id_prefix IS NOT NULL AND client_id_prefix <> '';

/* ───────── 3. Clients: Optional Name/Mobile in Bulk, Sub-Reseller, Geo, Connection Fee, Home Router, Maps Link ───────── */
ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS sub_reseller_id uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS division text,
  ADD COLUMN IF NOT EXISTS district text,
  ADD COLUMN IF NOT EXISTS thana text,
  ADD COLUMN IF NOT EXISTS connection_date date,
  ADD COLUMN IF NOT EXISTS connection_fee_paisa bigint NOT NULL DEFAULT 0 CHECK (connection_fee_paisa >= 0),
  ADD COLUMN IF NOT EXISTS home_router_vendor text,
  ADD COLUMN IF NOT EXISTS home_router_remote_ip text,
  ADD COLUMN IF NOT EXISTS google_maps_link text;

/* ───────── 4. Payment Gateways: Gateway Fee Borne by Merchant ───────── */
ALTER TABLE payment_gateways
  ADD COLUMN IF NOT EXISTS fee_percent numeric(5,2) NOT NULL DEFAULT 0 CHECK (fee_percent >= 0 AND fee_percent <= 100),
  ADD COLUMN IF NOT EXISTS fee_borne_by text NOT NULL DEFAULT 'merchant' CHECK (fee_borne_by IN ('merchant'));

/* ───────── 5. MikroTik Select Clients Blacklist ───────── */
CREATE TABLE IF NOT EXISTS router_user_blacklist (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  router_id uuid NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
  pppoe_username citext NOT NULL,
  reason text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, router_id, pppoe_username)
);

ALTER TABLE router_user_blacklist ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON router_user_blacklist
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON router_user_blacklist TO isp_app;

/* ───────── 6. Ticket Problem Types, Checklists, New Connection Fiber, ONU MAC, Router Vendor, Solving ───────── */
ALTER TABLE ticket_topics
  ADD COLUMN IF NOT EXISTS checklist_steps jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS is_new_connection boolean NOT NULL DEFAULT false;

/* Ensure default problem types (Fiber, Home, Bill, Online Support, New Connection) exist cleanly for active tenants */
INSERT INTO ticket_topics (tenant_id, name, team, sla_hours, checklist_steps, is_new_connection)
SELECT t.id, v.name, v.team, v.sla_hours, v.steps::jsonb, v.is_new_conn
FROM tenants t
CROSS JOIN (
  VALUES
    ('Fiber', 'technician', 4, '["Inspect drop fiber continuity","Check ONU optical RX power","Splice / re-terminate connector","Verify link & speed"]', false),
    ('Home', 'technician', 8, '["Check ONT / router power & WAN LED","Verify PPPoE credentials","Test Wi-Fi / LAN throughput"]', false),
    ('Bill', 'support', 12, '["Verify invoice & payment history","Check discounts / advance allocation","Confirm updated status with client"]', false),
    ('Online Support', 'support', 4, '["Ping / session check in MikroTik","Clear stale PPPoE session if needed","Verify browsing with subscriber"]', false),
    ('New Connection', 'technician', 24, '["Survey drop path & pole route","Lay drop fiber & record meters","Splice ONU & configure router","Mark Google Map location"]', true)
) AS v(name, team, sla_hours, steps, is_new_conn)
WHERE NOT EXISTS (
  SELECT 1 FROM ticket_topics tt WHERE tt.tenant_id = t.id AND lower(tt.name) = lower(v.name)
);

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS ticket_source text NOT NULL DEFAULT 'staff' CHECK (ticket_source IN ('staff', 'portal', 'phone_call', 'new_connection')),
  ADD COLUMN IF NOT EXISTS opened_by_label text,
  ADD COLUMN IF NOT EXISTS updated_by_id uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS updated_by_name text,
  ADD COLUMN IF NOT EXISTS backup_assignee_id uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS companion_assignee_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS checklist_progress jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS fiber_meters numeric(10,2) CHECK (fiber_meters IS NULL OR fiber_meters >= 0),
  ADD COLUMN IF NOT EXISTS install_map_link text,
  ADD COLUMN IF NOT EXISTS onu_mac text,
  ADD COLUMN IF NOT EXISTS home_router_vendor text,
  ADD COLUMN IF NOT EXISTS resolution_note text;

/* ───────── 7. Customer App: Complete 15 Feature Switches ───────── */
ALTER TABLE portal_feature_settings
  ADD COLUMN IF NOT EXISTS allow_password_change boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS allow_payment_history boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS allow_advance_payment boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS allow_package_price_list boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS allow_profile_edit boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS allow_support_phone boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS allow_quick_pay boolean NOT NULL DEFAULT true;

/* ───────── 8. CTI & PBX Call Center Module ───────── */
CREATE TABLE IF NOT EXISTS pbx_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'asterisk_ami' CHECK (provider IN ('asterisk_ami', 'asterisk_ari', 'freepbx', 'generic')),
  host text NOT NULL DEFAULT '',
  port int NOT NULL DEFAULT 5038 CHECK (port BETWEEN 1 AND 65535),
  username text NOT NULL DEFAULT '',
  secret_enc bytea,
  default_trunk text NOT NULL DEFAULT 'SIP/trunk',
  enabled boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'disconnected' CHECK (status IN ('connected', 'disconnected', 'error')),
  last_heartbeat_at timestamptz,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_extensions (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  extension_number text NOT NULL,
  status text NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'offline', 'busy')),
  last_registered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, extension_number),
  UNIQUE (tenant_id, user_id)
);

CREATE TABLE IF NOT EXISTS call_logs (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  caller_number text NOT NULL,
  receiver_number text NOT NULL DEFAULT '',
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  agent_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  extension_number text,
  status text NOT NULL CHECK (status IN ('ringing', 'answered', 'busy', 'no_answer', 'missed', 'completed', 'failed')),
  started_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  ended_at timestamptz,
  duration_seconds int NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  recording_url text,
  follow_up_status text NOT NULL DEFAULT 'none' CHECK (follow_up_status IN ('none', 'pending', 'done')),
  follow_up_note text,
  call_notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, call_id)
);

CREATE INDEX IF NOT EXISTS call_logs_tenant_started ON call_logs (tenant_id, started_at DESC);
CREATE INDEX IF NOT EXISTS call_logs_missed_followup ON call_logs (tenant_id, follow_up_status) WHERE status = 'missed';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pbx_settings', 'agent_extensions', 'call_logs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

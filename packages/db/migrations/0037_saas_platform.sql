-- SaaS platform: plans and limits, public sign-up, super admin console.
--
-- Two database roles stay strictly apart:
--   isp_app       one merchant at a time (row level security), used by the merchant API and worker
--   isp_platform  the super admin console: reads across merchants, but never passwords, keys,
--                 tokens or national ID numbers, and writes only to the few tables listed below.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'isp_platform') THEN
    CREATE ROLE isp_platform LOGIN NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO isp_platform;

/* ───────── 1. Plans ───────── */
CREATE TABLE plans (
  code text PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_]{1,30}$'),
  name text NOT NULL,
  pricing text NOT NULL CHECK (pricing IN ('free', 'flat', 'sliding', 'custom')),
  -- flat: the monthly price. sliding: the lowest monthly price.
  price_paisa bigint NOT NULL DEFAULT 0 CHECK (price_paisa >= 0),
  -- NULL means no limit
  client_limit int CHECK (client_limit > 0),
  staff_limit int CHECK (staff_limit >= 0),
  branch_limit int CHECK (branch_limit > 0),
  router_limit int CHECK (router_limit >= 0),
  reseller_limit int CHECK (reseller_limit >= 0),
  features text[] NOT NULL DEFAULT '{}',
  is_public boolean NOT NULL DEFAULT true,
  sort int NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO plans (code, name, pricing, price_paisa, client_limit, staff_limit, branch_limit, router_limit, reseller_limit, features, sort) VALUES
  ('free', 'Free', 'free', 0, 50, 2, 1, 1, 0,
   '{sms,accounts,inventory}', 1),
  ('growth', 'Growth', 'flat', 150000, 500, 10, 3, 5, 20,
   '{sms,accounts,inventory,resellers,olt,bandwidth,ip_log,payroll,vouchers,field_schedule,customer_app,backup,assets}', 2),
  ('business', 'Business', 'sliding', 250000, 1000, NULL, NULL, NULL, NULL,
   '{sms,accounts,inventory,resellers,olt,bandwidth,ip_log,payroll,vouchers,field_schedule,customer_app,backup,assets,gis_map,network_diagram,call_center,ai_assistant,remote_router,white_label}', 3),
  ('enterprise', 'Enterprise', 'custom', 0, NULL, NULL, NULL, NULL, NULL,
   '{sms,accounts,inventory,resellers,olt,bandwidth,ip_log,payroll,vouchers,field_schedule,customer_app,backup,assets,gis_map,network_diagram,call_center,ai_assistant,remote_router,white_label}', 4);

/* ───────── 2. Subscription state on the merchant ───────── */
ALTER TABLE tenants
  ADD COLUMN plan_code text NOT NULL DEFAULT 'business' REFERENCES plans(code),
  ADD COLUMN plan_expires_at timestamptz,
  ADD COLUMN plan_capacity int DEFAULT 500 CHECK (plan_capacity > 0),
  ADD COLUMN billing_cycle text NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('monthly', 'yearly')),
  ADD COLUMN client_limit_override int CHECK (client_limit_override > 0),
  ADD COLUMN feature_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN suspended_reason text,
  ADD COLUMN suspended_at timestamptz,
  ADD COLUMN contact_name text,
  ADD COLUMN contact_phone text,
  ADD COLUMN contact_email citext,
  ADD COLUMN district text,
  ADD COLUMN signup_source text NOT NULL DEFAULT 'manual' CHECK (signup_source IN ('manual', 'signup', 'super_admin')),
  ADD COLUMN internal_note text;

-- Merchants who are already here keep everything they have: every feature, their client limit, no expiry.
UPDATE tenants t
SET plan_capacity = GREATEST(COALESCE((SELECT client_limit FROM merchant_profiles mp WHERE mp.tenant_id = t.id), 500), 1),
    status = CASE WHEN t.status = 'trial' THEN 'active' ELSE t.status END,
    contact_phone = (SELECT NULLIF(mp.mobile, '') FROM merchant_profiles mp WHERE mp.tenant_id = t.id);

/** The plan in force now. An ended trial, or a paid plan 7 days past its date, works as Free; no data is removed. */
CREATE FUNCTION tenant_entitlements(p_tenant uuid)
RETURNS TABLE (
  plan_code text, plan_name text, chosen_plan_code text, state text, ends_at timestamptz,
  features text[], client_limit int, staff_limit int, branch_limit int, router_limit int, reseller_limit int
) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH base AS (
    SELECT t.*,
      CASE
        WHEN t.status = 'suspended' THEN 'suspended'
        WHEN t.plan_code = 'free' THEN 'free'
        WHEN t.status = 'trial' THEN CASE WHEN t.trial_ends_at IS NULL OR t.trial_ends_at > now() THEN 'trial' ELSE 'trial_ended' END
        WHEN t.plan_expires_at IS NULL OR t.plan_expires_at > now() THEN 'active'
        WHEN t.plan_expires_at + interval '7 days' > now() THEN 'grace'
        ELSE 'expired'
      END AS state
    FROM tenants t WHERE t.id = p_tenant
  )
  SELECT p.code, p.name, b.plan_code, b.state,
    CASE WHEN b.status = 'trial' THEN b.trial_ends_at ELSE b.plan_expires_at END,
    ARRAY(
      SELECT f FROM (SELECT unnest(p.features) f UNION SELECT key FROM jsonb_each(b.feature_overrides) WHERE value = 'true'::jsonb) x
      WHERE COALESCE(b.feature_overrides -> f, 'true'::jsonb) <> 'false'::jsonb
      ORDER BY f),
    CASE
      WHEN b.client_limit_override IS NOT NULL THEN b.client_limit_override
      WHEN p.client_limit IS NULL THEN NULL
      WHEN p.code <> b.plan_code OR p.pricing = 'free' THEN p.client_limit
      ELSE COALESCE(CASE WHEN p.pricing = 'sliding' THEN b.plan_capacity END, p.client_limit)
        + 100 * COALESCE((SELECT SUM(s.quantity)::int FROM merchant_extra_services s
                          WHERE s.tenant_id = b.id AND s.service_code = 'user_limit_pack' AND s.active), 0)
    END,
    p.staff_limit, p.branch_limit, p.router_limit, p.reseller_limit
  FROM base b
  JOIN plans p ON p.code = CASE WHEN b.state IN ('trial_ended', 'expired') THEN 'free' ELSE b.plan_code END;
$$;

/**
 * Plan limits live in the database, so no screen, import or background job can go around them.
 * It runs after the insert: an import that only updates existing rows is never refused.
 */
CREATE FUNCTION enforce_plan_limit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  kind text := TG_ARGV[0];
  e record;
  lim int;
  used int;
BEGIN
  IF kind = 'clients' THEN
    IF NEW.deleted_at IS NOT NULL OR (TG_OP = 'UPDATE' AND OLD.deleted_at IS NULL) THEN RETURN NULL; END IF;
  ELSIF kind = 'users' THEN
    IF NEW.role = 'merchant' OR NOT NEW.active OR (TG_OP = 'UPDATE' AND OLD.active) THEN RETURN NULL; END IF;
    kind := CASE WHEN NEW.role IN ('reseller', 'sub_reseller', 'retailer') THEN 'resellers' ELSE 'staff' END;
  END IF;

  SELECT * INTO e FROM tenant_entitlements(NEW.tenant_id);
  lim := CASE kind WHEN 'clients' THEN e.client_limit WHEN 'staff' THEN e.staff_limit WHEN 'resellers' THEN e.reseller_limit
                   WHEN 'branches' THEN e.branch_limit WHEN 'routers' THEN e.router_limit END;
  IF lim IS NULL THEN RETURN NULL; END IF;

  -- Two people adding at the same moment must not both take the last place.
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text || kind, 7));
  IF kind = 'clients' THEN
    SELECT count(*) INTO used FROM clients WHERE tenant_id = NEW.tenant_id AND deleted_at IS NULL;
  ELSIF kind = 'staff' THEN
    SELECT count(*) INTO used FROM users WHERE tenant_id = NEW.tenant_id AND active AND role NOT IN ('merchant', 'reseller', 'sub_reseller', 'retailer');
  ELSIF kind = 'resellers' THEN
    SELECT count(*) INTO used FROM users WHERE tenant_id = NEW.tenant_id AND active AND role IN ('reseller', 'sub_reseller', 'retailer');
  ELSIF kind = 'branches' THEN
    SELECT count(*) INTO used FROM branches WHERE tenant_id = NEW.tenant_id;
  ELSE
    SELECT count(*) INTO used FROM routers WHERE tenant_id = NEW.tenant_id;
  END IF;
  IF used > lim THEN
    RAISE EXCEPTION USING ERRCODE = 'PT402', MESSAGE = 'plan_limit:' || kind || ':' || lim;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER plan_limit_clients AFTER INSERT OR UPDATE OF deleted_at ON clients FOR EACH ROW EXECUTE FUNCTION enforce_plan_limit('clients');
CREATE TRIGGER plan_limit_users AFTER INSERT OR UPDATE OF active ON users FOR EACH ROW EXECUTE FUNCTION enforce_plan_limit('users');
CREATE TRIGGER plan_limit_branches AFTER INSERT ON branches FOR EACH ROW EXECUTE FUNCTION enforce_plan_limit('branches');
CREATE TRIGGER plan_limit_routers AFTER INSERT ON routers FOR EACH ROW EXECUTE FUNCTION enforce_plan_limit('routers');

/** How many more clients fit; NULL means no limit. Imports use it to stop politely. */
CREATE FUNCTION client_slots_left(p_tenant uuid) RETURNS int LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT GREATEST(e.client_limit - (SELECT count(*)::int FROM clients WHERE tenant_id = p_tenant AND deleted_at IS NULL), 0)
  FROM tenant_entitlements(p_tenant) e;
$$;

/* ───────── 3. Sign-in: suspended message, support sign-in ───────── */
ALTER TABLE sessions
  ADD COLUMN support_admin_id uuid,
  ADD COLUMN read_only boolean NOT NULL DEFAULT false;

DROP FUNCTION auth_find_user(citext);
CREATE FUNCTION auth_find_user(p_email citext)
RETURNS TABLE (id uuid, tenant_id uuid, branch_id uuid, parent_user_id uuid, name text, role text, permissions text[],
               revoked_permissions text[], role_permissions text[], password_hash text, tenant_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id, u.tenant_id, u.branch_id, u.parent_user_id, u.name, u.role,
         u.permissions, u.revoked_permissions, er.permissions, u.password_hash, t.status
  FROM users u
  JOIN tenants t ON t.id = u.tenant_id
  LEFT JOIN employee_roles er
    ON er.id = u.role_id OR (u.role_id IS NULL AND er.tenant_id = u.tenant_id AND er.slug = u.role)
  WHERE (u.email = p_email OR u.username = p_email) AND u.active
  LIMIT 1;
$$;

DROP FUNCTION auth_session(text);
CREATE FUNCTION auth_session(p_hash text)
RETURNS TABLE (user_id uuid, tenant_id uuid, branch_id uuid, parent_user_id uuid, name text, role text, permissions text[],
               revoked_permissions text[], role_permissions text[], support_admin_id uuid, read_only boolean,
               plan_code text, plan_name text, features text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id, u.tenant_id, COALESCE(s.current_branch_id, u.branch_id), u.parent_user_id, u.name, u.role,
         u.permissions, u.revoked_permissions, er.permissions, s.support_admin_id, s.read_only,
         e.plan_code, e.plan_name, e.features
  FROM sessions s
  JOIN users u ON u.id = s.user_id
  JOIN tenants t ON t.id = s.tenant_id
  CROSS JOIN LATERAL tenant_entitlements(t.id) e
  LEFT JOIN employee_roles er
    ON er.id = u.role_id OR (u.role_id IS NULL AND er.tenant_id = u.tenant_id AND er.slug = u.role)
  WHERE s.token_hash = p_hash AND s.expires_at > now() AND u.active AND t.status <> 'suspended';
$$;

-- A support visit must not use up one of the owner's own devices.
CREATE OR REPLACE FUNCTION auth_check_merchant_device_limit(p_user_id uuid, p_device_key text, p_limit integer DEFAULT 5)
RETURNS TABLE (allowed boolean, active_devices integer)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  WITH active AS (
    SELECT DISTINCT COALESCE(device_key, ip_address::text || '|' || COALESCE(user_agent, '')) AS dk
    FROM sessions
    WHERE user_id = p_user_id AND expires_at > now() AND support_admin_id IS NULL
  )
  SELECT
    (EXISTS (SELECT 1 FROM active WHERE dk = p_device_key) OR (SELECT COUNT(*)::int FROM active) < p_limit) AS allowed,
    (SELECT COUNT(*)::int FROM active) AS active_devices;
$$;

-- Without a merchant code the sign-in page shows the product's own name, not some merchant's.
CREATE OR REPLACE FUNCTION auth_tenant_branding(p_slug citext DEFAULT NULL)
RETURNS TABLE (slug text, company_name text, logo_data_url text, support_phone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.slug::text, COALESCE(NULLIF(mp.company_name, ''), t.name), mp.logo_data_url, mp.support_phone
  FROM tenants t LEFT JOIN merchant_profiles mp ON mp.tenant_id = t.id
  WHERE t.status <> 'suspended' AND t.slug = p_slug;
$$;

/* ───────── 4. Merchant → vendor payments ───────── */
ALTER TABLE platform_payments DROP CONSTRAINT platform_payments_status_check;
ALTER TABLE platform_payments
  ADD CONSTRAINT platform_payments_status_check CHECK (status IN ('pending', 'paid', 'failed', 'rejected')),
  ALTER COLUMN status SET DEFAULT 'pending',
  ALTER COLUMN paid_at DROP NOT NULL,
  ALTER COLUMN paid_at DROP DEFAULT,
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN kind text NOT NULL DEFAULT 'service' CHECK (kind IN ('plan', 'service', 'sms')),
  ADD COLUMN plan_code text REFERENCES plans(code),
  ADD COLUMN capacity int CHECK (capacity > 0),
  ADD COLUMN billing_cycle text CHECK (billing_cycle IN ('monthly', 'yearly')),
  ADD COLUMN service_code text REFERENCES extra_services_catalog(code),
  ADD COLUMN quantity int CHECK (quantity > 0),
  ADD COLUMN method text CHECK (method IN ('bkash', 'nagad', 'bank', 'cash', 'other')),
  ADD COLUMN trx_id text,
  ADD COLUMN sender_number text,
  ADD COLUMN requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN reviewed_by uuid,
  ADD COLUMN reviewed_at timestamptz,
  ADD COLUMN review_note text,
  ADD COLUMN period_end timestamptz;
UPDATE platform_payments SET created_at = paid_at WHERE paid_at IS NOT NULL;
CREATE UNIQUE INDEX platform_payments_trx_uniq ON platform_payments (method, upper(trx_id)) WHERE trx_id IS NOT NULL AND status <> 'rejected';
CREATE INDEX platform_payments_pending_idx ON platform_payments (created_at) WHERE status = 'pending';
-- A merchant can ask; only the platform can say "paid".
REVOKE UPDATE, DELETE ON platform_payments FROM isp_app;
CREATE POLICY merchant_requests_only ON platform_payments AS RESTRICTIVE FOR INSERT TO isp_app WITH CHECK (status = 'pending');

/* ───────── 5. Platform tables ───────── */
CREATE TABLE platform_admins (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  email citext NOT NULL UNIQUE,
  name text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'billing', 'support')),
  password_hash text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  must_change_password boolean NOT NULL DEFAULT false,
  failed_count int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE platform_sessions (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  admin_id uuid NOT NULL REFERENCES platform_admins(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE TABLE platform_audit_log (
  id bigserial PRIMARY KEY,
  admin_id uuid REFERENCES platform_admins(id),
  action text NOT NULL,
  tenant_id uuid REFERENCES tenants(id),
  target text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX platform_audit_tenant_idx ON platform_audit_log (tenant_id, id DESC);

CREATE TABLE platform_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  signup_open boolean NOT NULL DEFAULT true,
  trial_days int NOT NULL DEFAULT 30 CHECK (trial_days BETWEEN 1 AND 180),
  trial_capacity int NOT NULL DEFAULT 500 CHECK (trial_capacity > 0),
  bkash_number text,
  nagad_number text,
  bank_details text,
  support_phone text,
  support_whatsapp text,
  support_email text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO platform_settings DEFAULT VALUES;

CREATE TABLE announcements (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  title_en text NOT NULL, title_bn text NOT NULL,
  body_en text NOT NULL DEFAULT '', body_bn text NOT NULL DEFAULT '',
  level text NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'warning', 'critical')),
  plan_codes text[],
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,
  created_by uuid REFERENCES platform_admins(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at > starts_at)
);

CREATE TABLE platform_tickets (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subject text NOT NULL,
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'urgent')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'closed')),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX platform_tickets_status_idx ON platform_tickets (status, updated_at DESC);
CREATE TABLE platform_ticket_messages (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ticket_id uuid NOT NULL REFERENCES platform_tickets(id) ON DELETE CASCADE,
  from_platform boolean NOT NULL DEFAULT false,
  author_name text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX platform_ticket_messages_idx ON platform_ticket_messages (ticket_id, id);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['platform_tickets', 'platform_ticket_messages'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
  END LOOP;
END $$;
CREATE POLICY merchant_author_only ON platform_ticket_messages AS RESTRICTIVE FOR INSERT TO isp_app WITH CHECK (NOT from_platform);
GRANT SELECT, INSERT, UPDATE ON platform_tickets TO isp_app;
GRANT SELECT, INSERT ON platform_ticket_messages TO isp_app;

CREATE TABLE password_reset_tokens (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by_admin uuid REFERENCES platform_admins(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

/** Last sign of life from background jobs, so a stopped worker shows up on the console. */
CREATE TABLE platform_heartbeats (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), detail jsonb NOT NULL DEFAULT '{}'::jsonb);

GRANT SELECT ON plans, announcements TO isp_app;
GRANT SELECT ON platform_settings TO isp_app;
GRANT SELECT, INSERT, UPDATE ON platform_heartbeats TO isp_app;

/* ───────── 6. What the super admin role may touch ───────── */
CREATE FUNCTION grant_platform_access() RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  r record;
  cols text;
  hidden text[] := ARRAY['client_secrets', 'tenant_keys', 'webhook_secrets', 'user_2fa', 'trusted_devices', 'otp_verifications', 'remote_router_sessions'];
BEGIN
  FOR r IN
    SELECT c.relname FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relrowsecurity AND NOT c.relname = ANY (hidden)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = r.relname AND policyname = 'platform_read') THEN
      EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO isp_platform USING (true)', r.relname);
    END IF;
    SELECT string_agg(quote_ident(column_name), ', ') INTO cols FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = r.relname AND udt_name <> 'bytea'
      AND (r.relname = 'activity_log' OR column_name !~ '(password|token|secret|_enc$|hash|nid)');
    EXECUTE format('GRANT SELECT (%s) ON %I TO isp_platform', cols, r.relname);
  END LOOP;
END $$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['tenants', 'users', 'sessions', 'branches', 'ticket_topics', 'merchant_profiles', 'platform_payments',
                           'merchant_extra_services', 'activity_log', 'counters', 'sms_wallets', 'sms_wallet_txns',
                           'platform_tickets', 'platform_ticket_messages'] LOOP
    EXECUTE format('CREATE POLICY platform_write ON %I TO isp_platform USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;
GRANT INSERT, UPDATE ON tenants, merchant_profiles, merchant_extra_services, counters, sms_wallets, platform_tickets TO isp_platform;
GRANT INSERT ON users, branches, ticket_topics, activity_log, sms_wallet_txns, platform_ticket_messages, sessions TO isp_platform;
GRANT UPDATE (password_hash, active, failed_login_count, locked_until, hard_locked, lock_reason) ON users TO isp_platform;
GRANT DELETE ON sessions TO isp_platform;
GRANT INSERT, UPDATE ON platform_payments TO isp_platform;
GRANT SELECT, INSERT, UPDATE ON plans, announcements, platform_admins, platform_settings, password_reset_tokens TO isp_platform;
GRANT DELETE ON announcements TO isp_platform;
GRANT SELECT, INSERT, DELETE ON platform_sessions TO isp_platform;
-- The audit log can be added to and read, never changed.
GRANT SELECT, INSERT ON platform_audit_log TO isp_platform;
GRANT SELECT ON platform_heartbeats, extra_services_catalog, login_attempts, schema_migrations TO isp_platform;
GRANT SELECT, UPDATE (read_at), INSERT ON super_admin_notifications TO isp_platform;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO isp_platform;

-- isp_app must never reach these.
REVOKE ALL ON platform_admins, platform_sessions, platform_audit_log, password_reset_tokens FROM isp_app;
REVOKE ALL ON super_admin_notifications FROM isp_app;
REVOKE ALL ON FUNCTION grant_platform_access() FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_find_user(citext), auth_session(text), tenant_entitlements(uuid), client_slots_left(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_find_user(citext), auth_session(text) TO isp_app;
GRANT EXECUTE ON FUNCTION tenant_entitlements(uuid), client_slots_left(uuid) TO isp_app, isp_platform;
GRANT EXECUTE ON FUNCTION app_uuid_v7(), app_tenant() TO isp_platform;

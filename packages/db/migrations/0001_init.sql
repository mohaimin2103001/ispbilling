-- ISP Billing — core schema. Shared schema + Row-Level Security.
-- Money: bigint paisa. Time: timestamptz. Business dates: date (Asia/Dhaka).

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- UUIDv7 (time-ordered). Works on PG 13+; replace with native uuidv7() on PG 18.
CREATE OR REPLACE FUNCTION app_uuid_v7() RETURNS uuid AS $$
  SELECT encode(
    set_bit(set_bit(
      overlay(uuid_send(gen_random_uuid())
        placing substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
        FROM 1 FOR 6),
      52, 1), 53, 1), 'hex')::uuid;
$$ LANGUAGE sql VOLATILE;

-- Application role: NOT the table owner, no BYPASSRLS, so RLS always applies.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'isp_app') THEN
    CREATE ROLE isp_app LOGIN NOBYPASSRLS;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION app_tenant() RETURNS uuid AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid;
$$ LANGUAGE sql STABLE;

/* ───────── Platform / vendor ───────── */
CREATE TABLE tenants (
  id            uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  slug          citext NOT NULL UNIQUE,
  name          text NOT NULL,
  status        text NOT NULL DEFAULT 'trial' CHECK (status IN ('trial','active','suspended')),
  trial_ends_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tenant_keys (
  tenant_id   uuid PRIMARY KEY REFERENCES tenants(id),
  wrapped_dek bytea NOT NULL,
  key_version int NOT NULL DEFAULT 1
);

/* ───────── Org structure: Branch → POP → Area → Sub-area ───────── */
CREATE TABLE branches (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);
CREATE TABLE pops (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  branch_id uuid NOT NULL REFERENCES branches(id),
  name text NOT NULL,
  UNIQUE (tenant_id, branch_id, name)
);
CREATE TABLE areas (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  pop_id uuid NOT NULL REFERENCES pops(id),
  name text NOT NULL,
  UNIQUE (tenant_id, pop_id, name)
);
CREATE TABLE sub_areas (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  area_id uuid NOT NULL REFERENCES areas(id),
  name text NOT NULL,
  UNIQUE (tenant_id, area_id, name)
);

/* ───────── Identity ───────── */
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  branch_id uuid REFERENCES branches(id),
  email citext NOT NULL,
  name text NOT NULL,
  role text NOT NULL,
  permissions text[] NOT NULL DEFAULT '{}',
  password_hash text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (email)
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE login_attempts (
  id bigserial PRIMARY KEY,
  email citext,
  ip inet,
  ok boolean NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);

/* Auth runs before a tenant is known, so these two lookups are SECURITY DEFINER (owner bypasses RLS). */
CREATE OR REPLACE FUNCTION auth_find_user(p_email citext)
RETURNS TABLE (id uuid, tenant_id uuid, name text, role text, permissions text[], password_hash text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id, u.tenant_id, u.name, u.role, u.permissions, u.password_hash
  FROM users u JOIN tenants t ON t.id = u.tenant_id
  WHERE u.email = p_email AND u.active AND t.status <> 'suspended';
$$;

CREATE OR REPLACE FUNCTION auth_session(p_hash text)
RETURNS TABLE (user_id uuid, tenant_id uuid, name text, role text, permissions text[])
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id, u.tenant_id, u.name, u.role, u.permissions
  FROM sessions s JOIN users u ON u.id = s.user_id JOIN tenants t ON t.id = s.tenant_id
  WHERE s.token_hash = p_hash AND s.expires_at > now() AND u.active AND t.status <> 'suspended';
$$;

/* ───────── Catalog ───────── */
CREATE TABLE packages (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  price_paisa bigint NOT NULL CHECK (price_paisa >= 0),
  validity_days int NOT NULL DEFAULT 30,
  real_speed_mbps int NOT NULL CHECK (real_speed_mbps > 0),
  display_speed_mbps int NOT NULL CHECK (display_speed_mbps > 0), -- shown to clients; may differ from real
  mikrotik_profile text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, name)
);

/* ───────── Subscribers ───────── */
CREATE TABLE clients (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  branch_id uuid REFERENCES branches(id),
  area_id uuid REFERENCES areas(id),
  code text NOT NULL,
  name text NOT NULL,
  phone text NOT NULL,                       -- E.164
  address text,
  pppoe_username citext NOT NULL,            -- migration key
  package_id uuid NOT NULL REFERENCES packages(id),
  bill_day smallint NOT NULL CHECK (bill_day BETWEEN 1 AND 31),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','disabled','left')),
  due_paisa bigint NOT NULL DEFAULT 0 CHECK (due_paisa >= 0),
  advance_paisa bigint NOT NULL DEFAULT 0 CHECK (advance_paisa >= 0),
  discount_paisa bigint NOT NULL DEFAULT 0 CHECK (discount_paisa >= 0),
  grace_days int NOT NULL DEFAULT 0,
  expires_on date,
  version int NOT NULL DEFAULT 1,
  deleted_at timestamptz,                    -- Trash
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, pppoe_username),
  UNIQUE (tenant_id, code)
);
CREATE INDEX clients_name_trgm ON clients USING gin (name gin_trgm_ops);
CREATE INDEX clients_pppoe_trgm ON clients USING gin ((pppoe_username::text) gin_trgm_ops);
CREATE INDEX clients_phone_trgm ON clients USING gin (phone gin_trgm_ops);
CREATE INDEX clients_tenant_status ON clients (tenant_id, status) WHERE deleted_at IS NULL;

CREATE TABLE client_secrets (
  client_id uuid PRIMARY KEY REFERENCES clients(id),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  pppoe_password_enc bytea NOT NULL,         -- AES-256-GCM, never plain text
  key_version int NOT NULL DEFAULT 1
);

CREATE TABLE counters (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  value bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, name)
);

/* ───────── Billing & ledger ───────── */
CREATE TABLE invoices (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  client_id uuid NOT NULL REFERENCES clients(id),
  invoice_no text NOT NULL,
  period date NOT NULL,
  total_paisa bigint NOT NULL CHECK (total_paisa >= 0),
  due_paisa bigint NOT NULL CHECK (due_paisa >= 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','partial','paid','void')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, period),                -- billing run is idempotent
  UNIQUE (tenant_id, invoice_no)
);

CREATE TABLE ledger_accounts (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('asset','liability','revenue','expense')),
  UNIQUE (tenant_id, code)
);

CREATE TABLE journal_entries (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  memo text,
  ref_type text,
  ref_id uuid,
  reverses uuid REFERENCES journal_entries(id)
);

CREATE TABLE journal_lines (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  entry_id uuid NOT NULL REFERENCES journal_entries(id),
  account_id uuid NOT NULL REFERENCES ledger_accounts(id),
  client_id uuid REFERENCES clients(id),
  debit bigint NOT NULL DEFAULT 0,
  credit bigint NOT NULL DEFAULT 0,
  CHECK (debit >= 0 AND credit >= 0 AND (debit = 0 OR credit = 0))
);
CREATE INDEX journal_lines_entry ON journal_lines (entry_id);
CREATE INDEX journal_lines_client ON journal_lines (tenant_id, client_id);

-- The database refuses to commit an entry whose debits and credits differ.
CREATE OR REPLACE FUNCTION journal_check_balanced() RETURNS trigger AS $$
DECLARE d bigint; c bigint;
BEGIN
  SELECT COALESCE(SUM(debit),0), COALESCE(SUM(credit),0) INTO d, c
  FROM journal_lines WHERE entry_id = NEW.entry_id;
  IF d <> c THEN
    RAISE EXCEPTION 'journal entry % is unbalanced (debit %, credit %)', NEW.entry_id, d, c;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER journal_balanced
  AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_check_balanced();

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  client_id uuid NOT NULL REFERENCES clients(id),
  amount_paisa bigint NOT NULL CHECK (amount_paisa > 0),
  method text NOT NULL CHECK (method IN ('cash','bkash','nagad','gateway','voucher')),
  trx_id text,
  collector_id uuid REFERENCES users(id),
  device_id text,
  local_seq bigint,
  received_at timestamptz NOT NULL DEFAULT now(),   -- original collection time (offline sync keeps it)
  journal_entry_id uuid REFERENCES journal_entries(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Physically impossible to post the same gateway transaction or offline entry twice.
CREATE UNIQUE INDEX payments_trx_unique ON payments (tenant_id, method, trx_id) WHERE trx_id IS NOT NULL;
CREATE UNIQUE INDEX payments_offline_unique ON payments (tenant_id, device_id, local_seq) WHERE device_id IS NOT NULL;

CREATE TABLE idempotency_keys (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  key text NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

/* ───────── Network ───────── */
CREATE TABLE routers (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  branch_id uuid REFERENCES branches(id),
  name text NOT NULL,
  host text NOT NULL,                        -- tunnel address
  api_port int NOT NULL DEFAULT 8728,
  mode text NOT NULL DEFAULT 'api' CHECK (mode IN ('api','radius','hybrid')),
  auto_heal boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'unknown' CHECK (status IN ('online','offline','unknown')),
  last_seen timestamptz,
  UNIQUE (tenant_id, name)
);

/* ───────── Audit + transactional outbox ───────── */
CREATE TABLE activity_log (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  seq bigint NOT NULL,
  actor_id uuid,
  action text NOT NULL,
  entity text,
  entity_id text,
  diff jsonb,
  prev_hash text NOT NULL,
  hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, seq)
);

-- Jobs commit atomically with the data change that caused them (interim until pg-boss is wired in).
CREATE TABLE outbox (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  topic text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX outbox_pending ON outbox (id) WHERE processed_at IS NULL;

/* ───────── Row-Level Security on every tenant table ───────── */
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'branches','pops','areas','sub_areas','users','sessions','packages','clients','client_secrets',
    'counters','invoices','ledger_accounts','journal_entries','journal_lines','payments',
    'idempotency_keys','routers','activity_log','outbox','tenant_keys'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

-- tenants: a tenant may read only itself.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants USING (id = app_tenant());
GRANT SELECT ON tenants TO isp_app;

-- Ledger and audit are append-only for the application.
REVOKE UPDATE, DELETE ON journal_entries, journal_lines, activity_log FROM isp_app;

GRANT INSERT ON login_attempts TO isp_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO isp_app;
GRANT EXECUTE ON FUNCTION auth_find_user(citext), auth_session(text), app_uuid_v7(), app_tenant() TO isp_app;

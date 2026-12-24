-- Hotspot: packages, prepaid vouchers, monthly clients and the money taken for them.
-- What a row should look like on the MikroTik is kept here; push_rev goes up on every change, and a row whose
-- push_state is 'pending' is sent again until the router confirms that same push_rev.

CREATE TABLE hotspot_packages (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('voucher', 'monthly')),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  price_paisa bigint NOT NULL CHECK (price_paisa >= 0),
  validity_minutes int NOT NULL CHECK (validity_minutes > 0),       -- from first use; monthly packages run by calendar month
  data_limit_mb int CHECK (data_limit_mb > 0),                      -- NULL = no limit
  down_mbps numeric(8, 2) NOT NULL CHECK (down_mbps > 0),
  up_mbps numeric(8, 2) NOT NULL CHECK (up_mbps > 0),
  shared_users int NOT NULL DEFAULT 1 CHECK (shared_users BETWEEN 1 AND 100),
  profile_name text NOT NULL,                                       -- user profile name on every MikroTik
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, profile_name)
);
CREATE UNIQUE INDEX hotspot_packages_name ON hotspot_packages (tenant_id, lower(name));

/** Which MikroTik carries which package profile, and whether it is up to date there. */
CREATE TABLE hotspot_profile_pushes (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  package_id uuid NOT NULL REFERENCES hotspot_packages(id) ON DELETE CASCADE,
  router_id uuid NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
  push_state text NOT NULL DEFAULT 'pending' CHECK (push_state IN ('pending', 'pushed')),
  push_error text,
  push_rev int NOT NULL DEFAULT 1,
  pushed_at timestamptz,
  PRIMARY KEY (package_id, router_id)
);
CREATE INDEX hotspot_profile_pushes_pending ON hotspot_profile_pushes (tenant_id, router_id) WHERE push_state = 'pending';

CREATE TABLE hotspot_voucher_batches (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  batch_no int NOT NULL,
  package_id uuid NOT NULL REFERENCES hotspot_packages(id),
  router_id uuid REFERENCES routers(id) ON DELETE SET NULL,
  quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 500),
  note text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, batch_no)
);

CREATE TABLE hotspot_clients (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code text NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  phone text,
  username text NOT NULL,
  password_enc bytea NOT NULL,
  package_id uuid NOT NULL REFERENCES hotspot_packages(id),
  router_id uuid REFERENCES routers(id) ON DELETE SET NULL,
  mac text,
  expires_on date NOT NULL,                                         -- the last day the line works
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'disabled')),
  used_bytes bigint,
  usage_at timestamptz,
  reset_usage boolean NOT NULL DEFAULT false,                       -- a renewal starts the data limit again
  push_state text NOT NULL DEFAULT 'pending' CHECK (push_state IN ('pending', 'pushed')),
  push_error text,
  push_rev int NOT NULL DEFAULT 1,
  pushed_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (tenant_id, code)
);
CREATE UNIQUE INDEX hotspot_clients_username ON hotspot_clients (tenant_id, lower(username)) WHERE deleted_at IS NULL;
CREATE INDEX hotspot_clients_pending ON hotspot_clients (tenant_id, router_id) WHERE push_state = 'pending';
CREATE INDEX hotspot_clients_expiry ON hotspot_clients (tenant_id, expires_on) WHERE deleted_at IS NULL AND status = 'active';

/** Money taken for hotspot: vouchers sold over the counter, or a monthly client's payment. */
CREATE TABLE hotspot_sales (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('voucher', 'monthly')),
  hotspot_client_id uuid REFERENCES hotspot_clients(id),
  batch_id uuid REFERENCES hotspot_voucher_batches(id),
  quantity int NOT NULL DEFAULT 1 CHECK (quantity > 0),             -- vouchers sold, or months paid
  amount_paisa bigint NOT NULL CHECK (amount_paisa >= 0),
  method text NOT NULL CHECK (method IN ('cash', 'bkash', 'nagad', 'bank')),
  received_by uuid REFERENCES users(id) ON DELETE SET NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  note text,
  request_key text,
  journal_entry_id uuid REFERENCES journal_entries(id),
  CHECK ((kind = 'monthly') = (hotspot_client_id IS NOT NULL)),
  UNIQUE (tenant_id, request_key)
);
CREATE INDEX hotspot_sales_time ON hotspot_sales (tenant_id, received_at DESC);
CREATE INDEX hotspot_sales_client ON hotspot_sales (hotspot_client_id) WHERE hotspot_client_id IS NOT NULL;

/** A voucher keeps its own price and limits, so editing a package never changes a card already printed. */
CREATE TABLE hotspot_vouchers (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  batch_id uuid NOT NULL REFERENCES hotspot_voucher_batches(id) ON DELETE CASCADE,
  serial int NOT NULL,
  code_enc bytea NOT NULL,
  code_hash text NOT NULL,
  code_tail text NOT NULL,
  package_id uuid NOT NULL REFERENCES hotspot_packages(id),
  router_id uuid REFERENCES routers(id) ON DELETE SET NULL,
  price_paisa bigint NOT NULL CHECK (price_paisa >= 0),
  validity_minutes int NOT NULL CHECK (validity_minutes > 0),
  data_limit_mb int,
  status text NOT NULL DEFAULT 'unused' CHECK (status IN ('unused', 'active', 'expired', 'disabled')),
  sale_id uuid REFERENCES hotspot_sales(id),
  sold_at timestamptz,
  sold_by uuid REFERENCES users(id) ON DELETE SET NULL,
  first_used_at timestamptz,
  expires_at timestamptz,
  used_seconds int,
  used_bytes bigint,
  usage_at timestamptz,
  push_state text NOT NULL DEFAULT 'pending' CHECK (push_state IN ('pending', 'pushed')),
  push_error text,
  push_rev int NOT NULL DEFAULT 1,
  pushed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code_hash),
  UNIQUE (batch_id, serial)
);
CREATE INDEX hotspot_vouchers_status ON hotspot_vouchers (tenant_id, status);
CREATE INDEX hotspot_vouchers_pending ON hotspot_vouchers (tenant_id, router_id) WHERE push_state = 'pending';
CREATE INDEX hotspot_vouchers_expiry ON hotspot_vouchers (tenant_id, expires_at) WHERE status = 'active';

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['hotspot_packages', 'hotspot_profile_pushes', 'hotspot_voucher_batches', 'hotspot_clients', 'hotspot_sales', 'hotspot_vouchers'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO isp_app', t);
  END LOOP;
END $$;
GRANT DELETE ON hotspot_packages, hotspot_profile_pushes TO isp_app;

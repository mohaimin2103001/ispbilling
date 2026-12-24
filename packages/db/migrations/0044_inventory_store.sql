-- Inventory: ready ISP list, sales with a report, the fiber used per client. Assets: more conditions.
-- Store: what the customer app sells and the orders customers place.

/* ───────── Assets ───────── */
ALTER TABLE assets DROP CONSTRAINT IF EXISTS assets_condition_check;
ALTER TABLE assets ADD CONSTRAINT assets_condition_check
  CHECK (condition IN ('new', 'good', 'needs_repair', 'under_repair', 'damaged', 'lost', 'disposed'));
-- An asset keeps its category by id, so a renamed category stays the same category.
UPDATE assets a SET category_id = c.id
FROM asset_categories c WHERE a.category_id IS NULL AND c.tenant_id = a.tenant_id AND c.name = a.category_name;

/* ───────── Inventory items ───────── */
ALTER TABLE item_types DROP CONSTRAINT IF EXISTS item_types_unit_check;
ALTER TABLE item_types ADD CONSTRAINT item_types_unit_check
  CHECK (unit IN ('pcs', 'meter', 'packet', 'box', 'roll', 'set', 'bottle', 'litre', 'kg'));
ALTER TABLE item_types
  ADD COLUMN catalog_key text,                                       -- which line of the ready ISP list this came from
  ADD COLUMN sell_price_paisa bigint CHECK (sell_price_paisa >= 0),  -- filled in on the sale form, can be changed there
  ADD COLUMN archived_at timestamptz;                                -- hidden from the lists; the history stays
CREATE UNIQUE INDEX item_types_catalog_key ON item_types (tenant_id, catalog_key) WHERE catalog_key IS NOT NULL;

-- Which cable the client's metres came from.
ALTER TABLE clients ADD COLUMN fiber_item_type_id uuid REFERENCES item_types(id) ON DELETE SET NULL;

/* ───────── Store of the customer app ───────── */
ALTER TABLE portal_feature_settings ADD COLUMN IF NOT EXISTS allow_store boolean NOT NULL DEFAULT false;

CREATE TABLE store_products (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  description text,
  price_paisa bigint NOT NULL CHECK (price_paisa >= 0),
  photo_url text,
  item_type_id uuid REFERENCES item_types(id),                       -- NULL = sold without touching stock
  visible boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX store_products_name ON store_products (tenant_id, lower(name));

CREATE TABLE store_orders (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_no int NOT NULL,
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  customer_name text NOT NULL,
  customer_phone text,
  address text,
  note text,                                                         -- what the customer wrote
  staff_note text,
  amount_paisa bigint NOT NULL CHECK (amount_paisa >= 0),
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'confirmed', 'delivered', 'cancelled')),
  cancel_reason text,
  cancelled_by_customer boolean NOT NULL DEFAULT false,
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (tenant_id, order_no)
);
CREATE INDEX store_orders_status ON store_orders (tenant_id, status, created_at DESC);
CREATE INDEX store_orders_client ON store_orders (tenant_id, client_id, created_at DESC);
CREATE UNIQUE INDEX store_orders_once ON store_orders (tenant_id, client_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE store_order_lines (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES store_orders(id) ON DELETE CASCADE,
  product_id uuid REFERENCES store_products(id) ON DELETE SET NULL,
  item_type_id uuid REFERENCES item_types(id),
  name text NOT NULL,                                                -- name and price as they were when ordered
  qty int NOT NULL CHECK (qty > 0),
  unit_price_paisa bigint NOT NULL CHECK (unit_price_paisa >= 0)
);
CREATE INDEX store_order_lines_order ON store_order_lines (order_id);

/* ───────── Sales: one row is one sale, from the counter or from a delivered store order ───────── */
CREATE TABLE inventory_sales (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sale_no int NOT NULL,
  source text NOT NULL DEFAULT 'counter' CHECK (source IN ('counter', 'store')),
  order_line_id uuid UNIQUE REFERENCES store_order_lines(id),        -- one line can be sold only once
  item_type_id uuid REFERENCES item_types(id),
  item_name text NOT NULL,
  unit text,
  qty numeric(14, 3) NOT NULL CHECK (qty > 0),
  unit_price_paisa bigint NOT NULL CHECK (unit_price_paisa >= 0),
  amount_paisa bigint NOT NULL CHECK (amount_paisa >= 0),            -- money received for this sale
  method text NOT NULL CHECK (method IN ('cash', 'bkash', 'nagad', 'rocket', 'bank', 'card', 'other')),
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  buyer_name text,
  buyer_phone text,
  note text,
  sold_by uuid REFERENCES users(id) ON DELETE SET NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,                                          -- set = the money was given back, do not count it
  cancelled_by uuid REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason text,
  idempotency_key text,
  UNIQUE (tenant_id, sale_no)
);
CREATE INDEX inventory_sales_time ON inventory_sales (tenant_id, received_at);
CREATE INDEX inventory_sales_client ON inventory_sales (tenant_id, client_id) WHERE client_id IS NOT NULL;
CREATE UNIQUE INDEX inventory_sales_once ON inventory_sales (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

ALTER TABLE stock_ledger ADD COLUMN sale_id uuid REFERENCES inventory_sales(id);
-- A sale takes stock once and gives it back once, whatever happens above the database.
CREATE UNIQUE INDEX stock_ledger_sale_once ON stock_ledger (sale_id, reason) WHERE sale_id IS NOT NULL;
CREATE INDEX stock_ledger_client ON stock_ledger (tenant_id, client_id) WHERE client_id IS NOT NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['store_products', 'store_orders', 'store_order_lines', 'inventory_sales'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;
-- Sales and orders are money records: they are cancelled, never erased.
REVOKE DELETE ON inventory_sales, store_orders, store_order_lines FROM isp_app;

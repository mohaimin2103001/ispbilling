-- Inventory ledger, expenses, SMS templates + prepaid wallet.

/* ───────── Inventory: Type → Sub-type (max 2 levels), +/- ledger ───────── */
CREATE TABLE item_types (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  parent_id uuid REFERENCES item_types(id),
  name text NOT NULL,
  unit text NOT NULL CHECK (unit IN ('pcs','meter','packet','box')),
  low_stock_at numeric(14,3) NOT NULL DEFAULT 0 CHECK (low_stock_at >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (tenant_id, parent_id, name)
);

-- At most two levels: a sub-type's parent must itself be a top-level type.
CREATE OR REPLACE FUNCTION item_types_max_two_levels() RETURNS trigger AS $$
BEGIN
  IF NEW.parent_id IS NOT NULL AND EXISTS (SELECT 1 FROM item_types WHERE id = NEW.parent_id AND parent_id IS NOT NULL) THEN
    RAISE EXCEPTION 'item types allow at most 2 levels (type -> sub-type)';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER item_types_levels BEFORE INSERT OR UPDATE ON item_types FOR EACH ROW EXECUTE FUNCTION item_types_max_two_levels();

CREATE TABLE stock_ledger (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  item_type_id uuid NOT NULL REFERENCES item_types(id),
  qty numeric(14,3) NOT NULL CHECK (qty <> 0),            -- signed: purchase/return +, issue/sell -
  reason text NOT NULL CHECK (reason IN ('purchase','issue','sell','return','adjust')),
  unit_cost_paisa bigint CHECK (unit_cost_paisa >= 0),
  sell_price_paisa bigint CHECK (sell_price_paisa >= 0),
  client_id uuid REFERENCES clients(id),
  note text,                                              -- e.g. ONU MAC, supplier
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((reason IN ('purchase','return') AND qty > 0) OR (reason IN ('issue','sell') AND qty < 0) OR reason = 'adjust')
);
CREATE INDEX stock_ledger_item ON stock_ledger (tenant_id, item_type_id, created_at);

/* ───────── Accounts & expenditure ───────── */
CREATE TABLE expense_categories (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  UNIQUE (tenant_id, name)
);
CREATE TABLE expenses (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  category_id uuid NOT NULL REFERENCES expense_categories(id),
  amount_paisa bigint NOT NULL CHECK (amount_paisa > 0),
  spent_on date NOT NULL,
  note text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX expenses_month ON expenses (tenant_id, spent_on);

/* ───────── SMS ───────── */
CREATE TABLE sms_templates (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  key text NOT NULL,
  body text NOT NULL CHECK (length(btrim(body)) > 0),
  UNIQUE (tenant_id, key)
);

CREATE TABLE sms_wallets (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  balance_paisa bigint NOT NULL DEFAULT 0 CHECK (balance_paisa >= 0),   -- can never go negative
  rate_paisa int NOT NULL DEFAULT 40 CHECK (rate_paisa >= 0),            -- per segment
  low_balance_paisa bigint NOT NULL DEFAULT 10000
);
CREATE TABLE sms_wallet_txns (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  delta_paisa bigint NOT NULL,
  reason text NOT NULL,
  ref_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sms_messages (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  client_id uuid REFERENCES clients(id),
  to_phone text NOT NULL,
  body text NOT NULL,
  encoding text NOT NULL CHECK (encoding IN ('GSM-7','UCS-2')),
  segments int NOT NULL CHECK (segments > 0),
  cost_paisa bigint NOT NULL CHECK (cost_paisa >= 0),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sms_messages_tenant ON sms_messages (tenant_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['item_types','stock_ledger','expense_categories','expenses','sms_templates','sms_wallets','sms_wallet_txns','sms_messages'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

-- Stock and wallet history are append-only for the app.
REVOKE UPDATE, DELETE ON stock_ledger, sms_wallet_txns FROM isp_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO isp_app;

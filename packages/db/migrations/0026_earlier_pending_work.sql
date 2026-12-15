-- Migration 0026: Remaining Partial Work from 10-14 Dec Brief (Items 4, 5, 7, 8)

/* ───────── 1. Item 4: Reseller pro-rata join/invoice cycle + Login-as-Reseller impersonation ───────── */
ALTER TABLE reseller_profiles
  ADD COLUMN IF NOT EXISTS join_date date NOT NULL DEFAULT (now() AT TIME ZONE 'Asia/Dhaka')::date,
  ADD COLUMN IF NOT EXISTS next_invoice_date date,
  ADD COLUMN IF NOT EXISTS extended_until date,
  ADD COLUMN IF NOT EXISTS monthly_fee_paisa bigint NOT NULL DEFAULT 0;

UPDATE reseller_profiles
SET next_invoice_date = COALESCE(next_invoice_date, (join_date + interval '1 month')::date)
WHERE next_invoice_date IS NULL;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS impersonator_user_id uuid REFERENCES users(id);

/* ───────── 2. Item 5: Hosted Expire Page lookup + Quick Pay resolver ───────── */
DROP FUNCTION IF EXISTS public_expire_lookup(text, text);
CREATE FUNCTION public_expire_lookup(p_pppoe text, p_slug text DEFAULT NULL)
RETURNS TABLE (
  "clientId" uuid,
  "tenantId" uuid,
  "clientName" text,
  status text,
  "duePaisa" text,
  "monthlyBillPaisa" text,
  "expiresOn" text,
  "companyName" text,
  "supportPhone" text,
  "brandColor" text,
  "defaultLang" text
)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT c.id, c.tenant_id, c.name, c.status, c.due_paisa::text,
         GREATEST(0, p.price_paisa - c.discount_paisa)::text,
         to_char(c.expires_on, 'YYYY-MM-DD'),
         COALESCE(NULLIF(mp.company_name, ''), t.name),
         mp.support_phone,
         COALESCE(mp.brand_color, '#0f9d58'),
         COALESCE(NULLIF(mp.default_lang, ''), 'bn')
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

/* ───────── 3. Item 7: Inventory December Logic (TJ Box, Splitters, Serial/MAC, Damaged ONU) ───────── */
ALTER TABLE item_types
  ADD COLUMN IF NOT EXISTS category_kind text NOT NULL DEFAULT 'general'
    CHECK (category_kind IN ('general', 'fiber', 'tj_box', 'splitter', 'onu', 'router')),
  ADD COLUMN IF NOT EXISTS tj_ports int
    CHECK (tj_ports IS NULL OR tj_ports IN (2, 4, 8, 10, 12)),
  ADD COLUMN IF NOT EXISTS splitter_ratio text
    CHECK (splitter_ratio IS NULL OR splitter_ratio IN ('1:2', '1:4', '1:8', '1:16'));

ALTER TABLE stock_ledger
  ADD COLUMN IF NOT EXISTS location_label text,
  ADD COLUMN IF NOT EXISTS technician_id uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS ticket_id uuid REFERENCES tickets(id),
  ADD COLUMN IF NOT EXISTS expense_id uuid REFERENCES expenses(id);

CREATE TABLE IF NOT EXISTS inventory_tj_boxes (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  box_code text NOT NULL,
  name text NOT NULL,
  tj_ports int NOT NULL CHECK (tj_ports IN (2, 4, 8, 10, 12)),
  location_label text,
  pop_id uuid REFERENCES pops(id),
  area_id uuid REFERENCES areas(id),
  custodian_user_id uuid REFERENCES users(id),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, box_code)
);
ALTER TABLE inventory_tj_boxes ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS inventory_tj_splitters (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  tj_box_id uuid NOT NULL REFERENCES inventory_tj_boxes(id) ON DELETE CASCADE,
  splitter_ratio text NOT NULL CHECK (splitter_ratio IN ('1:2', '1:4', '1:8', '1:16')),
  label text NOT NULL,
  used_ports int NOT NULL DEFAULT 0 CHECK (used_ports >= 0),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE inventory_tj_splitters ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS inventory_devices (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  device_kind text NOT NULL CHECK (device_kind IN ('onu', 'router', 'fiber_drum', 'splitter', 'tj_box', 'other')),
  item_type_id uuid REFERENCES item_types(id),
  serial_number text,
  mac_address text,
  vendor_model text,
  custodian_user_id uuid REFERENCES users(id),
  client_id uuid REFERENCES clients(id),
  location_label text,
  condition text NOT NULL DEFAULT 'good' CHECK (condition IN ('new', 'good', 'issued', 'damaged', 'scrapped')),
  damaged_reason text,
  damaged_at timestamptz,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE inventory_devices ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['inventory_tj_boxes', 'inventory_tj_splitters', 'inventory_devices'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

/* ───────── 4. Item 8: MikroTik CGNAT tunnel verified boolean ───────── */
ALTER TABLE routers
  ADD COLUMN IF NOT EXISTS tunnel_verified boolean NOT NULL DEFAULT false;

/* ───────── 5. Auth login history lookup (SECURITY DEFINER for isp_app) ───────── */
DROP FUNCTION IF EXISTS auth_login_history(text);
CREATE FUNCTION auth_login_history(p_email text)
RETURNS TABLE (id bigint, ip text, ok boolean, at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT id, ip::text, ok, at
  FROM login_attempts
  WHERE email = p_email
  ORDER BY at DESC
  LIMIT 30;
$$;
GRANT EXECUTE ON FUNCTION auth_login_history(text) TO isp_app;

-- 0040_customer_app.sql
-- Subscriber mobile app: app login, sessions, password reset. The app never sees staff tables.

-- Until a subscriber sets an app password, they sign in with their connection password.
CREATE TABLE customer_app_accounts (
  client_id uuid PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  password_hash text,
  failed_attempts int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One session can cover several connections of the same subscriber.
CREATE TABLE customer_app_sessions (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_ids uuid[] NOT NULL CHECK (cardinality(client_ids) > 0),
  token_hash text NOT NULL UNIQUE,
  device_label text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customer_app_sessions_clients ON customer_app_sessions USING gin (client_ids);

CREATE TABLE customer_app_otps (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customer_app_otps_client ON customer_app_otps (client_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['customer_app_accounts','customer_app_sessions','customer_app_otps'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

-- Runs before a tenant context exists. The ISP slug is mandatory, so two ISPs that both have a
-- subscriber called "rahim" can never be mixed up.
CREATE FUNCTION customer_app_tenant(p_slug text)
RETURNS TABLE (tenant_id uuid, company_name text, support_phone text, support_whatsapp text, support_hours text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, COALESCE(NULLIF(mp.company_name, ''), t.name), mp.support_phone, mp.support_whatsapp, mp.support_hours
  FROM tenants t LEFT JOIN merchant_profiles mp ON mp.tenant_id = t.id
  WHERE t.status <> 'suspended' AND (t.slug::text = lower(p_slug) OR mp.subdomain_slug = lower(p_slug))
  ORDER BY (t.slug::text = lower(p_slug)) DESC
  LIMIT 1;
$$;

CREATE FUNCTION customer_app_session(p_hash text)
RETURNS TABLE (session_id uuid, tenant_id uuid, client_ids uuid[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT s.id, s.tenant_id, s.client_ids
  FROM customer_app_sessions s JOIN tenants t ON t.id = s.tenant_id
  WHERE s.token_hash = p_hash AND s.expires_at > now() AND t.status <> 'suspended';
$$;

REVOKE ALL ON FUNCTION customer_app_tenant(text), customer_app_session(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_app_tenant(text), customer_app_session(text) TO isp_app;

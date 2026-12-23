-- 0033_remote_router_tunnel.sql
-- Consent-based Remote Router Tunnel sessions & immutable audit trail (no DELETE grant on isp_app).

CREATE TABLE IF NOT EXISTS remote_router_sessions (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  requested_by uuid NOT NULL REFERENCES users(id),
  requested_by_name text NOT NULL,
  requested_by_role text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'allowed', 'denied', 'active', 'ended', 'expired')),
  session_token text NOT NULL UNIQUE,
  agent_token text NOT NULL UNIQUE,
  gateway_ip text,
  router_brand text,
  wifi_ssid text,
  reason text,
  ttl_minutes int NOT NULL DEFAULT 15 CHECK (ttl_minutes >= 1 AND ttl_minutes <= 60),
  expires_at timestamptz NOT NULL,
  allowed_at timestamptz,
  started_at timestamptz,
  ended_at timestamptz,
  ended_by text CHECK (ended_by IN ('staff', 'customer', 'expired', 'system')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_remote_router_sessions_client
  ON remote_router_sessions (tenant_id, client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_remote_router_sessions_status_exp
  ON remote_router_sessions (status, expires_at);

ALTER TABLE remote_router_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON remote_router_sessions;
CREATE POLICY tenant_isolation ON remote_router_sessions
  USING (tenant_id = app_tenant());

-- Immutable log: grant SELECT, INSERT, UPDATE only (no DELETE).
GRANT SELECT, INSERT, UPDATE ON remote_router_sessions TO isp_app;

-- Public helper for Customer App / Portal consent screen (by PPPoE or session token)
CREATE OR REPLACE FUNCTION public_tunnel_pending_by_pppoe(p_pppoe text, p_slug text DEFAULT NULL)
RETURNS TABLE (
  session_id uuid,
  tenant_id uuid,
  client_id uuid,
  client_name text,
  company_name text,
  requested_by_name text,
  requested_by_role text,
  reason text,
  status text,
  agent_token text,
  gateway_ip text,
  expires_at timestamptz,
  created_at timestamptz
)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT
    s.id AS session_id,
    s.tenant_id,
    s.client_id,
    cl.name AS client_name,
    COALESCE(NULLIF(mp.company_name, ''), t.name) AS company_name,
    s.requested_by_name,
    s.requested_by_role,
    s.reason,
    s.status,
    s.agent_token,
    s.gateway_ip,
    s.expires_at,
    s.created_at
  FROM remote_router_sessions s
  JOIN clients cl ON cl.id = s.client_id
  JOIN tenants t ON t.id = s.tenant_id
  LEFT JOIN merchant_profiles mp ON mp.tenant_id = t.id
  WHERE cl.deleted_at IS NULL
    AND (lower(cl.pppoe_username) = lower(p_pppoe) OR lower(cl.code) = lower(p_pppoe))
    AND (NULLIF(p_slug, '') IS NULL OR t.slug::text = p_slug OR mp.subdomain_slug = p_slug)
    AND s.status IN ('pending', 'allowed', 'active')
    AND s.expires_at > now()
  ORDER BY s.created_at DESC
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public_tunnel_by_agent_token(p_agent_token text)
RETURNS TABLE (
  session_id uuid,
  tenant_id uuid,
  client_id uuid,
  status text,
  gateway_ip text,
  expires_at timestamptz
)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT s.id, s.tenant_id, s.client_id, s.status, s.gateway_ip, s.expires_at
  FROM remote_router_sessions s
  WHERE s.agent_token = p_agent_token
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public_tunnel_by_session_token(p_session_token text)
RETURNS TABLE (
  session_id uuid,
  tenant_id uuid,
  client_id uuid,
  status text,
  gateway_ip text,
  expires_at timestamptz
)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT s.id, s.tenant_id, s.client_id, s.status, s.gateway_ip, s.expires_at
  FROM remote_router_sessions s
  WHERE s.session_token = p_session_token
  LIMIT 1;
$$;

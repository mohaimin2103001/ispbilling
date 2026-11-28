-- Tickets + SLA, send-money transfers, webhook secrets, cron helpers, bootstrap support.

/* ───────── Support tickets ───────── */
CREATE TABLE ticket_topics (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  team text NOT NULL DEFAULT 'support',
  sla_hours int NOT NULL CHECK (sla_hours > 0),     -- mandatory, never blank
  UNIQUE (tenant_id, name)
);

CREATE TABLE tickets (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  ticket_no text NOT NULL,
  client_id uuid NOT NULL REFERENCES clients(id),
  topic_id uuid NOT NULL REFERENCES ticket_topics(id),
  subject text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved','closed')),
  assignee_id uuid REFERENCES users(id),
  created_by uuid REFERENCES users(id),
  sla_due_at timestamptz NOT NULL,
  reminder_sent_at timestamptz,
  escalated_at timestamptz,
  resolved_at timestamptz,
  closed_at timestamptz,
  close_comment text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, ticket_no),
  CHECK (status <> 'closed' OR (close_comment IS NOT NULL AND length(btrim(close_comment)) > 0))
);
CREATE INDEX tickets_open_sla ON tickets (tenant_id, sla_due_at) WHERE status IN ('open','in_progress');
CREATE INDEX tickets_client ON tickets (tenant_id, client_id, created_at DESC);

CREATE TABLE ticket_messages (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  ticket_id uuid NOT NULL REFERENCES tickets(id),
  author_id uuid REFERENCES users(id),
  kind text NOT NULL DEFAULT 'reply' CHECK (kind IN ('reply','internal')),
  body text NOT NULL CHECK (length(btrim(body)) > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ticket_messages_ticket ON ticket_messages (ticket_id, created_at);

/* ───────── Send-money transfers (webhook payment system) ───────── */
CREATE TABLE incoming_transfers (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  provider text NOT NULL CHECK (provider IN ('bkash','nagad')),
  trx_id text NOT NULL,
  sender_msisdn text,
  reference text,
  amount_paisa bigint NOT NULL CHECK (amount_paisa > 0),
  status text NOT NULL CHECK (status IN ('matched','unmatched','assigned')),
  matched_by text CHECK (matched_by IN ('username','mobile','amount','manual')),
  client_id uuid REFERENCES clients(id),
  payment_id uuid REFERENCES payments(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, trx_id)              -- replayed webhooks are no-ops
);
CREATE INDEX incoming_unmatched ON incoming_transfers (tenant_id, created_at DESC) WHERE status = 'unmatched';

CREATE TABLE webhook_secrets (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  secret_enc bytea NOT NULL,
  key_version int NOT NULL DEFAULT 1,
  rotated_at timestamptz NOT NULL DEFAULT now()
);

/* ───────── Clients: promise date support ───────── */
ALTER TABLE clients ADD COLUMN promise_until date;

/* ───────── Cron / webhook helpers (run before a tenant context exists) ───────── */
CREATE OR REPLACE FUNCTION list_active_tenants() RETURNS TABLE (id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM tenants WHERE status IN ('trial','active');
$$;

CREATE OR REPLACE FUNCTION tenant_id_by_slug(p_slug citext) RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM tenants WHERE slug = p_slug AND status <> 'suspended';
$$;

/* ───────── RLS + grants for the new tenant tables ───────── */
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ticket_topics','tickets','ticket_messages','incoming_transfers','webhook_secrets'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION list_active_tenants(), tenant_id_by_slug(citext) TO isp_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO isp_app;

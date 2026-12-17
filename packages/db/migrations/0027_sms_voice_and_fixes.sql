-- Migration 0027: Voice SMS config & call logs (Item 3)

CREATE TABLE IF NOT EXISTS sms_voice_configs (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  voice_enabled boolean NOT NULL DEFAULT false,
  voice_rate_paisa int NOT NULL DEFAULT 60 CHECK (voice_rate_paisa >= 0),
  audio_mode text NOT NULL DEFAULT 'system_default' CHECK (audio_mode IN ('system_default', 'uploaded')),
  audio_filename text,
  audio_mime text,
  audio_data_url text,
  remind_before_expiry boolean NOT NULL DEFAULT true,
  before_days int NOT NULL DEFAULT 3 CHECK (before_days BETWEEN 1 AND 7),
  remind_after_expiry boolean NOT NULL DEFAULT false,
  after_days int NOT NULL DEFAULT 2 CHECK (after_days BETWEEN 1 AND 7),
  due_voice_enabled boolean NOT NULL DEFAULT false,
  reseller_voice_enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE sms_voice_configs ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS sms_voice_logs (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_id uuid REFERENCES clients(id),
  reseller_id uuid REFERENCES users(id),
  to_phone text NOT NULL,
  recipient_name text,
  trigger_type text NOT NULL CHECK (trigger_type IN ('manual', 'before_expiry', 'after_expiry', 'due_voice', 'reseller_voice')),
  audio_source text NOT NULL DEFAULT 'system_default',
  duration_sec int NOT NULL DEFAULT 18 CHECK (duration_sec >= 0),
  cost_paisa bigint NOT NULL CHECK (cost_paisa >= 0),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'ringing', 'answered', 'no_answer', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE sms_voice_logs ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS sms_voice_logs_tenant_idx ON sms_voice_logs (tenant_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sms_voice_configs', 'sms_voice_logs'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

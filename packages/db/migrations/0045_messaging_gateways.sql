-- SMS and voice gateways (ours and the merchant's own), real delivery, PBX companies, and payment methods.

/* ───────── 1. The gateway and prices the super admin sets for everyone ───────── */
CREATE TABLE platform_message_gateways (
  channel text PRIMARY KEY CHECK (channel IN ('sms', 'voice')),
  name text NOT NULL,
  preset text NOT NULL DEFAULT 'custom',
  host text NOT NULL DEFAULT '',
  config_enc bytea NOT NULL,                       -- sealed with the master key
  enabled boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE platform_message_prices (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  sms_rate_paisa int NOT NULL DEFAULT 40 CHECK (sms_rate_paisa BETWEEN 0 AND 10000),       -- per part
  voice_rate_paisa int NOT NULL DEFAULT 60 CHECK (voice_rate_paisa BETWEEN 0 AND 10000),   -- per pulse
  voice_pulse_sec int NOT NULL DEFAULT 60 CHECK (voice_pulse_sec BETWEEN 1 AND 300),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO platform_message_prices DEFAULT VALUES;
GRANT SELECT ON platform_message_gateways, platform_message_prices TO isp_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON platform_message_gateways TO isp_platform;
GRANT SELECT, UPDATE ON platform_message_prices TO isp_platform;

/* ───────── 2. The merchant's own gateways, and which one is used ───────── */
CREATE TABLE message_gateways (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('sms', 'voice')),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  preset text NOT NULL DEFAULT 'custom',
  host text NOT NULL DEFAULT '',
  config_enc bytea NOT NULL,
  last_test_at timestamptz,
  last_test_ok boolean,
  last_test_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, channel, name)
);
CREATE TABLE message_routes (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('sms', 'voice')),
  gateway_id uuid REFERENCES message_gateways(id),   -- NULL = our gateway; one in use cannot be deleted
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, channel)
);

/* ───────── 3. Messages remember how they went out ───────── */
-- Rows written before this migration keep gateway_source NULL: they were never handed to a gateway and never will be.
ALTER TABLE sms_messages
  ADD COLUMN gateway_source text CHECK (gateway_source IN ('platform', 'own')),
  ADD COLUMN gateway_id uuid,
  ADD COLUMN batch_id uuid,
  ADD COLUMN created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN attempts int NOT NULL DEFAULT 0,
  ADD COLUMN next_try_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN sent_at timestamptz,
  ADD COLUMN fail_reason text,
  DROP CONSTRAINT sms_messages_status_check,
  ADD CONSTRAINT sms_messages_status_check CHECK (status IN ('queued', 'sending', 'sent', 'failed'));
CREATE INDEX sms_messages_waiting ON sms_messages (tenant_id, next_try_at) WHERE status IN ('queued', 'sending') AND gateway_source IS NOT NULL;
CREATE UNIQUE INDEX sms_messages_batch_client ON sms_messages (batch_id, client_id) WHERE batch_id IS NOT NULL;

ALTER TABLE sms_voice_logs
  ADD COLUMN gateway_source text CHECK (gateway_source IN ('platform', 'own')),
  ADD COLUMN gateway_id uuid,
  ADD COLUMN audio_url text,
  ADD COLUMN pulses int NOT NULL DEFAULT 0,
  ADD COLUMN attempts int NOT NULL DEFAULT 0,
  ADD COLUMN next_try_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN sent_at timestamptz,
  ADD COLUMN fail_reason text,
  DROP CONSTRAINT sms_voice_logs_status_check,
  ADD CONSTRAINT sms_voice_logs_status_check CHECK (status IN ('queued', 'sending', 'sent', 'ringing', 'answered', 'no_answer', 'failed'));
CREATE INDEX sms_voice_logs_waiting ON sms_voice_logs (tenant_id, next_try_at) WHERE status IN ('queued', 'sending') AND gateway_source IS NOT NULL;

ALTER TABLE sms_templates ADD COLUMN title text CHECK (length(title) <= 60);

/* ───────── 4. The recording a voice gateway plays ───────── */
ALTER TABLE sms_voice_configs
  ADD COLUMN audio_duration_sec int CHECK (audio_duration_sec > 0),
  ADD COLUMN audio_token text UNIQUE,              -- the unguessable part of the recording's address
  ADD COLUMN audio_base text,                      -- where our API is reached from outside
  ADD COLUMN audio_ref text,                       -- a link or recording id at the merchant's own provider
  DROP CONSTRAINT sms_voice_configs_audio_mode_check,
  ADD CONSTRAINT sms_voice_configs_audio_mode_check CHECK (audio_mode IN ('system_default', 'uploaded', 'link'));
CREATE FUNCTION public_voice_audio(p_token text) RETURNS TABLE (mime text, data_url text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT audio_mime, audio_data_url FROM sms_voice_configs WHERE audio_token = p_token AND audio_mode = 'uploaded' $$;
REVOKE ALL ON FUNCTION public_voice_audio(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_voice_audio(text) TO isp_app;

/* ───────── 5. PBX: any company ───────── */
ALTER TABLE pbx_settings
  ADD COLUMN id uuid NOT NULL DEFAULT app_uuid_v7() UNIQUE,
  ADD COLUMN company text NOT NULL DEFAULT '',
  ADD COLUMN dial_context text NOT NULL DEFAULT 'from-internal',
  ADD COLUMN call_api_host text NOT NULL DEFAULT '',
  ADD COLUMN call_api_enc bytea,                   -- the company's click-to-call request
  ADD COLUMN hook_token_enc bytea,
  ADD COLUMN hook_token_hash text UNIQUE,
  ADD COLUMN field_map jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN status_map jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN last_event_at timestamptz,
  ADD COLUMN last_event_fields jsonb,              -- names and values of the last call notice, to help with the mapping
  ADD COLUMN last_event_ok boolean,
  DROP CONSTRAINT pbx_settings_provider_check,
  ADD CONSTRAINT pbx_settings_provider_check CHECK (provider IN ('asterisk_ami', 'asterisk_ari', 'freepbx', 'generic', 'http_api'));
CREATE FUNCTION public_pbx_by_hook(p_hash text) RETURNS TABLE (tenant_id uuid, field_map jsonb, status_map jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT s.tenant_id, s.field_map, s.status_map FROM pbx_settings s JOIN tenants t ON t.id = s.tenant_id
   WHERE s.hook_token_hash = p_hash AND s.enabled AND t.status <> 'suspended' $$;
REVOKE ALL ON FUNCTION public_pbx_by_hook(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_pbx_by_hook(text) TO isp_app;

/* ───────── 6. Payment methods ───────── */
ALTER TABLE payment_gateways
  ADD COLUMN account_name text,
  ADD COLUMN account_number text,
  ADD COLUMN instructions text,
  ADD COLUMN qr_data_url text,
  DROP CONSTRAINT payment_gateways_provider_check,
  ADD CONSTRAINT payment_gateways_provider_check CHECK (provider IN ('bkash', 'nagad', 'rocket', 'upay', 'sslcommerz', 'shurjopay', 'aamarpay', 'bangla_qr'));

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['message_gateways', 'message_routes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;

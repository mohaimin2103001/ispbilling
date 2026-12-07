-- 0021_ip_log_public_ip_and_olt_snapshot.sql
-- Adds router WAN NAT public IP, point-in-time Public IP (Direct/NAT) and OLT+PON snapshots
-- across open_sessions, ip_sessions, and ip_sessions_archive, plus reverse-search indexes.

ALTER TABLE routers
  ADD COLUMN IF NOT EXISTS nat_public_ip inet;

ALTER TABLE open_sessions
  ADD COLUMN IF NOT EXISTS public_ip inet,
  ADD COLUMN IF NOT EXISTS public_ip_mode text CHECK (public_ip_mode IN ('direct', 'nat')),
  ADD COLUMN IF NOT EXISTS router_name text,
  ADD COLUMN IF NOT EXISTS olt_id uuid REFERENCES olts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS olt_name text,
  ADD COLUMN IF NOT EXISTS pon_port text;

ALTER TABLE ip_sessions
  ADD COLUMN IF NOT EXISTS public_ip inet,
  ADD COLUMN IF NOT EXISTS public_ip_mode text CHECK (public_ip_mode IN ('direct', 'nat')),
  ADD COLUMN IF NOT EXISTS router_name text,
  ADD COLUMN IF NOT EXISTS olt_id uuid REFERENCES olts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS olt_name text,
  ADD COLUMN IF NOT EXISTS pon_port text;

ALTER TABLE ip_sessions_archive
  ADD COLUMN IF NOT EXISTS public_ip inet,
  ADD COLUMN IF NOT EXISTS public_ip_mode text CHECK (public_ip_mode IN ('direct', 'nat')),
  ADD COLUMN IF NOT EXISTS router_name text,
  ADD COLUMN IF NOT EXISTS olt_id uuid REFERENCES olts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS olt_name text,
  ADD COLUMN IF NOT EXISTS pon_port text;

CREATE INDEX IF NOT EXISTS open_sessions_public_reverse_idx
  ON open_sessions (tenant_id, public_ip, started_at);

CREATE INDEX IF NOT EXISTS ip_sessions_public_reverse_idx
  ON ip_sessions (tenant_id, public_ip, started_at, ended_at);

CREATE INDEX IF NOT EXISTS ip_sessions_archive_assigned_reverse_idx
  ON ip_sessions_archive (tenant_id, assigned_ip, started_at, ended_at);

CREATE INDEX IF NOT EXISTS ip_sessions_archive_public_reverse_idx
  ON ip_sessions_archive (tenant_id, public_ip, started_at, ended_at);

-- Archived IP logs are preserved forever for BTRC / legal compliance.
REVOKE DELETE ON ip_sessions_archive FROM isp_app;

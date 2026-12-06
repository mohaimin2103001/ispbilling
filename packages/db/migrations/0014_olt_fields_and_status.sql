-- 0014_olt_fields_and_status.sql
-- OLT router link, sysDescr, PON port count, sync status, and 'failed' status support.

ALTER TABLE olts DROP CONSTRAINT IF EXISTS olts_status_check;
ALTER TABLE olts ADD CONSTRAINT olts_status_check
  CHECK (status IN ('online', 'offline', 'unknown', 'failed'));

ALTER TABLE olts
  ADD COLUMN IF NOT EXISTS router_id uuid REFERENCES routers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS sys_descr text,
  ADD COLUMN IF NOT EXISTS pon_ports_count int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_sync_status text NOT NULL DEFAULT 'never'
    CHECK (last_sync_status IN ('never', 'done', 'failed')),
  ADD COLUMN IF NOT EXISTS last_sync_error text;

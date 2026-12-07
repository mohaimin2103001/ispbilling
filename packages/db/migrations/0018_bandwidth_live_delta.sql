-- 0018_bandwidth_live_delta.sql
-- Track incremental flushed bandwidth deltas and live rate (bps) on open_sessions so daily aggregates stay live & accurate without double counting.

ALTER TABLE open_sessions
  ADD COLUMN IF NOT EXISTS synced_upload_bytes bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS synced_download_bytes bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rx_bps bigint,
  ADD COLUMN IF NOT EXISTS tx_bps bigint;

/* Allow 'connected' and 'failed' status values on routers */
ALTER TABLE routers DROP CONSTRAINT IF EXISTS routers_status_check;
ALTER TABLE routers ADD CONSTRAINT routers_status_check
  CHECK (status IN ('online', 'offline', 'unknown', 'connected', 'failed'));

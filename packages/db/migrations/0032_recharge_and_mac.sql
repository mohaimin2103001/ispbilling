-- Part 1: Recharge metadata (payment date, sender number, manual discount reason, note, multi-month, receipt number)
ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS sender_number text,
  ADD COLUMN IF NOT EXISTS manual_discount_reason text,
  ADD COLUMN IF NOT EXISTS note text,
  ADD COLUMN IF NOT EXISTS payment_date date,
  ADD COLUMN IF NOT EXISTS months_count int NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS receipt_no text;

UPDATE payments
SET payment_date = COALESCE(payment_date, (received_at AT TIME ZONE 'Asia/Dhaka')::date),
    receipt_no = COALESCE(receipt_no, 'RCP-' || to_char(received_at AT TIME ZONE 'Asia/Dhaka', 'YYYYMMDD') || '-' || upper(substr(replace(id::text, '-', ''), 1, 6)))
WHERE payment_date IS NULL OR receipt_no IS NULL;

-- Part 2: MAC clients do not require pppoe_username; MAC must be unique per MikroTik router.
ALTER TABLE clients ALTER COLUMN pppoe_username DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS clients_mac_per_router_uniq
  ON clients (tenant_id, router_id, lower(mac_address))
  WHERE is_mac_user = true AND mac_address IS NOT NULL AND router_id IS NOT NULL AND deleted_at IS NULL;

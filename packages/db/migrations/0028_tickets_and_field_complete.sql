-- Migration 0028: Complete Ticket & Separate Field Section workflows (Items 4 & 5)

/* ───────── 1. Item 4: Ticket Topic Defaults & Ticket Complete Fields ───────── */
INSERT INTO ticket_topics (tenant_id, name, team, sla_hours, checklist_steps, is_new_connection)
SELECT t.id, v.name, v.team, v.sla_hours, v.steps::jsonb, v.is_new_conn
FROM tenants t
CROSS JOIN (
  VALUES
    ('Fiber', 'field', 4, '["Inspect drop fiber continuity","Check ONU optical RX power","Verify splice and speed"]', false),
    ('Line', 'support', 8, '["Inspect drop line","Check switch/ONU link LED","Verify PPPoE reachability"]', false),
    ('ONU Power', 'support', 12, '["Confirm adapter power","Verify PON light status","Reboot ONU"]', false),
    ('Slow', 'support', 24, '["Check bandwidth utilization","Check RX power level","Test router throughput"]', false),
    ('Billing', 'billing', 48, '["Check invoice and payment history","Verify discount/advance","Confirm ledger with client"]', false),
    ('New Connection', 'field', 72, '["Site survey","Pull fiber cable","Mount ONU & configure router","Create PPPoE secret"]', true)
) AS v(name, team, sla_hours, steps, is_new_conn)
ON CONFLICT (tenant_id, name) DO NOTHING;

DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'tickets'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%priority%'
  LOOP
    EXECUTE format('ALTER TABLE tickets DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'medium',
  ADD COLUMN IF NOT EXISTS customer_kind text NOT NULL DEFAULT 'home' CHECK (customer_kind IN ('home', 'corporate', 'reseller')),
  ADD COLUMN IF NOT EXISTS team text,
  ADD COLUMN IF NOT EXISTS applicant_name text,
  ADD COLUMN IF NOT EXISTS applicant_phone text,
  ADD COLUMN IF NOT EXISTS applicant_address text,
  ADD COLUMN IF NOT EXISTS requested_package_id uuid REFERENCES packages(id),
  ADD COLUMN IF NOT EXISTS attachment_name text,
  ADD COLUMN IF NOT EXISTS attachment_data_url text,
  ADD COLUMN IF NOT EXISTS is_fiber_cut boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sms_client boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS sms_assignee boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS closed_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS handoff_schedule_id uuid;

ALTER TABLE tickets
  ADD CONSTRAINT tickets_priority_check
  CHECK (priority IN ('low', 'medium', 'high', 'very_high', 'normal', 'urgent'));

/* ───────── 2. Item 5: Separate Field Schedules Lifecycle & Fiber Inventory ───────── */
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'field_schedules'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE field_schedules DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE field_schedules
  ADD COLUMN IF NOT EXISTS job_kind text NOT NULL DEFAULT 'fiber_maintenance'
    CHECK (job_kind IN ('new_connection', 'fiber_maintenance', 'fiber_cut', 'shifting', 'other')),
  ADD COLUMN IF NOT EXISTS fiber_meters_taken numeric(10,2) NOT NULL DEFAULT 0 CHECK (fiber_meters_taken >= 0),
  ADD COLUMN IF NOT EXISTS fiber_meters_returned numeric(10,2) NOT NULL DEFAULT 0 CHECK (fiber_meters_returned >= 0),
  ADD COLUMN IF NOT EXISTS address text,
  ADD COLUMN IF NOT EXISTS phone text,
  ADD COLUMN IF NOT EXISTS map_link text,
  ADD COLUMN IF NOT EXISTS photo_name text,
  ADD COLUMN IF NOT EXISTS photo_data_url text,
  ADD COLUMN IF NOT EXISTS worker_finished_at timestamptz,
  ADD COLUMN IF NOT EXISTS worker_finished_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS completed_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS reschedule_reason text;

ALTER TABLE field_schedules
  ADD CONSTRAINT field_schedules_status_check
  CHECK (status IN ('scheduled', 'in_progress', 'worker_finished', 'completed', 'rescheduled', 'cancelled'));

/* ───────── 3. Public Customer Portal Tickets Helper (never exposes internal notes) ───────── */
DROP FUNCTION IF EXISTS portal_client_tickets(text);
CREATE FUNCTION portal_client_tickets(p_pppoe text)
RETURNS TABLE (
  id uuid,
  "tenantId" uuid,
  "clientId" uuid,
  "allowTickets" boolean,
  "ticketNo" text,
  subject text,
  status text,
  topic text,
  team text,
  "createdAt" timestamptz
)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT tk.id, tk.tenant_id, c.id,
         COALESCE(pfs.allow_tickets, true),
         tk.ticket_no, tk.subject, tk.status, tp.name, COALESCE(tk.team, tp.team), tk.created_at
  FROM clients c
  LEFT JOIN portal_feature_settings pfs ON pfs.tenant_id = c.tenant_id
  LEFT JOIN tickets tk ON tk.client_id = c.id AND tk.deleted_at IS NULL
  LEFT JOIN ticket_topics tp ON tp.id = tk.topic_id
  WHERE c.deleted_at IS NULL AND lower(c.pppoe_username::text) = lower(p_pppoe)
  ORDER BY tk.created_at DESC NULLS LAST
  LIMIT 30;
$$;
GRANT EXECUTE ON FUNCTION portal_client_tickets(text) TO isp_app;

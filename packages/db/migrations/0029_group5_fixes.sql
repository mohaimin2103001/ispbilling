-- Migration 0029: Group 5 field workflow steps (on_the_way / arrived timestamps + est_duration_min)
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
  ADD COLUMN IF NOT EXISTS est_duration_min integer NOT NULL DEFAULT 60 CHECK (est_duration_min > 0),
  ADD COLUMN IF NOT EXISTS on_the_way_at timestamptz,
  ADD COLUMN IF NOT EXISTS arrived_at timestamptz;

ALTER TABLE field_schedules
  ADD CONSTRAINT field_schedules_status_check
  CHECK (status IN ('scheduled', 'on_the_way', 'arrived', 'in_progress', 'worker_finished', 'completed', 'rescheduled', 'cancelled'));

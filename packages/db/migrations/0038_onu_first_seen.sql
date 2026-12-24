-- When an ONU first appeared. Rows that already exist stay empty: their real date is not known.
ALTER TABLE olt_onus ADD COLUMN IF NOT EXISTS created_at timestamptz;
ALTER TABLE olt_onus ALTER COLUMN created_at SET DEFAULT now();

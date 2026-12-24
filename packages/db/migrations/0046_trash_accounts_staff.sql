-- 0046_trash_accounts_staff.sql
-- A trash for every section, simpler bank and cash records, and an employee ID card number.

ALTER TABLE users ADD COLUMN id_card_number text;

/* ───────── Trash of every section ───────── */
-- Clients and resellers keep their own trash. Everything else leaves a full copy here when it is deleted.
CREATE TABLE deleted_records (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  section text NOT NULL,
  kind text NOT NULL,
  record_id uuid NOT NULL,
  name text NOT NULL,
  -- [{table, row}] in the order they must come back, or [{table, id, reset}] for a row that was only hidden
  content jsonb NOT NULL,
  deleted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  deleted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deleted_records_section ON deleted_records (tenant_id, section, deleted_at DESC);

INSERT INTO deleted_records (tenant_id, section, kind, record_id, name, content, deleted_by, deleted_at)
SELECT tenant_id, 'tickets', 'tickets', id, COALESCE(NULLIF(btrim(subject), ''), 'Ticket'),
       jsonb_build_array(jsonb_build_object('table', 'tickets', 'id', id, 'reset', jsonb_build_object('deleted_at', NULL))),
       deleted_by, deleted_at
FROM tickets WHERE deleted_at IS NOT NULL;

/* ───────── Money outside the bills ───────── */
-- Cash that is not a customer payment: other income, money the owner puts in, money the owner takes out.
CREATE TABLE cash_entries (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('income', 'owner_in', 'owner_out')),
  amount_paisa bigint NOT NULL CHECK (amount_paisa > 0),
  source text,
  note text,
  occurred_on date NOT NULL,
  actor_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cash_entries_day ON cash_entries (tenant_id, occurred_on);

-- The bank is only a note of how much was put where, so an account number is not needed.
ALTER TABLE bank_accounts ALTER COLUMN account_no SET DEFAULT '';
ALTER TABLE expenses ADD COLUMN bank_transaction_id uuid REFERENCES bank_transactions(id) ON DELETE SET NULL;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['deleted_records', 'cash_entries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO isp_app', t);
  END LOOP;
END $$;
GRANT DELETE ON expenses, bank_transactions, expense_categories TO isp_app;

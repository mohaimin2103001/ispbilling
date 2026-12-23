-- 0035_portal_claims_and_lookup.sql
-- Subscriber portal payments need proof of money. A subscriber submits the TrxID of a real
-- send-money payment; the line is only recharged when that TrxID arrives from the payment
-- webhook / Pay System, or when staff confirm it.

CREATE TABLE portal_payment_claims (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  pay_mode text NOT NULL CHECK (pay_mode IN ('recharge', 'due')),
  provider text NOT NULL CHECK (provider IN ('bkash', 'nagad')),
  trx_id text NOT NULL,
  sender_number text,
  claimed_amount_paisa bigint NOT NULL CHECK (claimed_amount_paisa > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'matched', 'rejected')),
  payment_id uuid REFERENCES payments(id),
  reviewed_by uuid REFERENCES users(id),
  review_note text,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One live claim per TrxID. A rejected claim may be sent again with corrected details.
CREATE UNIQUE INDEX portal_claims_trx_live
  ON portal_payment_claims (tenant_id, provider, upper(trx_id)) WHERE status <> 'rejected';
CREATE INDEX portal_claims_pending ON portal_payment_claims (tenant_id, created_at DESC) WHERE status = 'pending';
CREATE INDEX portal_claims_client ON portal_payment_claims (client_id, created_at DESC);

ALTER TABLE portal_payment_claims ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON portal_payment_claims
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE ON portal_payment_claims TO isp_app;

-- A voucher or advance balance can cover the whole bill, so a recharge may take no money.
-- (Before this, every 100% voucher recharge failed on this check.)
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_amount_paisa_check;
ALTER TABLE payments ADD CONSTRAINT payments_amount_paisa_check CHECK (amount_paisa >= 0);

ALTER TABLE incoming_transfers DROP CONSTRAINT IF EXISTS incoming_transfers_matched_by_check;
ALTER TABLE incoming_transfers ADD CONSTRAINT incoming_transfers_matched_by_check
  CHECK (matched_by IN ('username', 'mobile', 'amount', 'manual', 'trx_id'));

-- Two ISPs may both have a subscriber called "rahim". Returns up to 2 rows so the API can refuse
-- to guess and ask for the ISP's own link instead of showing another company's subscriber.
CREATE FUNCTION public_find_client(p_pppoe text, p_slug text DEFAULT NULL)
RETURNS TABLE (client_id uuid, tenant_id uuid, slug text, client_name text, allow_tickets boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.id, c.tenant_id, t.slug::text, c.name, COALESCE(pfs.allow_tickets, true)
  FROM clients c
  JOIN tenants t ON t.id = c.tenant_id
  LEFT JOIN merchant_profiles mp ON mp.tenant_id = t.id
  LEFT JOIN portal_feature_settings pfs ON pfs.tenant_id = t.id
  WHERE c.deleted_at IS NULL
    AND t.status <> 'suspended'
    AND lower(c.pppoe_username::text) = lower(p_pppoe)
    AND (NULLIF(p_slug, '') IS NULL OR t.slug::text = lower(p_slug) OR mp.subdomain_slug = p_slug)
  ORDER BY t.created_at
  LIMIT 2;
$$;
REVOKE ALL ON FUNCTION public_find_client(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_find_client(text, text) TO isp_app;

CREATE INDEX IF NOT EXISTS clients_pppoe_lower ON clients (lower(pppoe_username::text)) WHERE deleted_at IS NULL;

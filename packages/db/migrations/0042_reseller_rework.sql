-- Resellers: fixed POP and zone, own MikroTik/OLT, several MikroTiks each with its own packages and rates,
-- the merchant's share of every payment, and a trash bin for reseller accounts.

/* ───────── 1. Place and rates of a reseller ───────── */
ALTER TABLE reseller_profiles
  ADD COLUMN pop_id uuid REFERENCES pops(id) ON DELETE SET NULL,
  ADD COLUMN zone_id uuid REFERENCES zones(id) ON DELETE SET NULL,   -- sub-resellers and retailers work in one zone
  -- What the level above keeps of a client's payment:
  --   none        nothing per payment (monthly fee or manual entries only)
  --   package     a fixed amount or a percent per package, from reseller_packages
  --   global      share_percent of the package price, for every package
  --   collection  share_percent of the money that is really collected
  ADD COLUMN share_mode text NOT NULL DEFAULT 'none' CHECK (share_mode IN ('none', 'package', 'global', 'collection')),
  ADD COLUMN share_percent numeric(5, 2) NOT NULL DEFAULT 0 CHECK (share_percent BETWEEN 0 AND 100);

/** Which packages of which MikroTik a reseller may sell. router_id is NULL for packages without a MikroTik. */
CREATE TABLE reseller_packages (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  reseller_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  router_id uuid REFERENCES routers(id) ON DELETE CASCADE,
  package_id uuid NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
  share_type text NOT NULL DEFAULT 'fixed' CHECK (share_type IN ('fixed', 'percent')),
  share_paisa bigint NOT NULL DEFAULT 0 CHECK (share_paisa >= 0),
  share_percent numeric(5, 2) NOT NULL DEFAULT 0 CHECK (share_percent BETWEEN 0 AND 100),
  UNIQUE NULLS NOT DISTINCT (reseller_id, router_id, package_id)
);
ALTER TABLE reseller_packages ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reseller_packages USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON reseller_packages TO isp_app;

INSERT INTO reseller_packages (tenant_id, reseller_id, router_id, package_id)
SELECT rp.tenant_id, rp.user_id, rp.allowed_router_id, p.id
FROM reseller_profiles rp JOIN packages p ON p.id = ANY(rp.allowed_package_ids) AND p.tenant_id = rp.tenant_id
ON CONFLICT DO NOTHING;

/* ───────── 2. What belongs to a reseller ───────── */
ALTER TABLE routers ADD COLUMN reseller_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE olts ADD COLUMN reseller_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE packages ADD COLUMN reseller_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE zones ADD COLUMN reseller_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE areas ADD COLUMN reseller_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN deleted_at timestamptz;
-- Until now a deleted reseller was only switched off, with its panel still marked "on".
UPDATE users SET deleted_at = now()
WHERE role IN ('reseller', 'sub_reseller', 'retailer') AND active = false AND panel_status = 'on';

/** The POP, zone and branch a reseller works in. A sub-reseller without its own POP has the one of the level above. */
CREATE FUNCTION reseller_place(p_owner uuid) RETURNS TABLE (pop_id uuid, zone_id uuid, branch_id uuid)
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE up AS (
    SELECT u.id, u.parent_user_id, 0 AS depth FROM users u WHERE u.id = p_owner
    UNION ALL
    SELECT u.id, u.parent_user_id, up.depth + 1 FROM users u JOIN up ON u.id = up.parent_user_id WHERE up.depth < 5
  ), pop AS (
    SELECT p.id, p.branch_id FROM up JOIN reseller_profiles rp ON rp.user_id = up.id JOIN pops p ON p.id = rp.pop_id
    ORDER BY up.depth LIMIT 1
  )
  SELECT pop.id,
         (SELECT z.id FROM up JOIN reseller_profiles rp ON rp.user_id = up.id JOIN zones z ON z.id = rp.zone_id AND z.pop_id = pop.id
          ORDER BY up.depth LIMIT 1),
         pop.branch_id
  FROM pop;
$$;

/** A reseller's client always gets the reseller's POP (and zone); users read from a reseller's own MikroTik are that reseller's. */
CREATE FUNCTION client_takes_reseller_place() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE place record; owner uuid; own record;  -- kept on every later change too, so nobody can move the client to another POP
BEGIN
  IF TG_OP = 'INSERT' AND NEW.reseller_id IS NULL AND NEW.sub_reseller_id IS NULL AND NEW.router_id IS NOT NULL THEN
    SELECT u.id, u.role, u.parent_user_id INTO own FROM routers r JOIN users u ON u.id = r.reseller_id WHERE r.id = NEW.router_id;
    IF FOUND THEN
      IF own.role = 'reseller' THEN NEW.reseller_id := own.id;
      ELSE NEW.sub_reseller_id := own.id; NEW.reseller_id := COALESCE(own.parent_user_id, own.id);
      END IF;
    END IF;
  END IF;
  owner := COALESCE(NEW.sub_reseller_id, NEW.reseller_id);
  IF owner IS NULL THEN RETURN NEW; END IF;

  SELECT * INTO place FROM reseller_place(owner);
  IF NOT FOUND THEN RETURN NEW; END IF;
  NEW.pop_id := place.pop_id;
  NEW.branch_id := place.branch_id;
  IF place.zone_id IS NOT NULL THEN
    NEW.zone_id := place.zone_id;
  ELSIF NEW.zone_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM zones z WHERE z.id = NEW.zone_id AND z.pop_id = place.pop_id) THEN
    NEW.zone_id := NULL;
  END IF;
  IF NEW.area_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM areas a WHERE a.id = NEW.area_id AND a.pop_id = place.pop_id AND (NEW.zone_id IS NULL OR a.zone_id = NEW.zone_id)
  ) THEN
    NEW.area_id := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER client_reseller_place BEFORE INSERT OR UPDATE OF reseller_id, sub_reseller_id, pop_id, zone_id, area_id ON clients
  FOR EACH ROW EXECUTE FUNCTION client_takes_reseller_place();

/* ───────── 3. The share of every payment ───────── */
ALTER TABLE reseller_ledger DROP CONSTRAINT IF EXISTS reseller_ledger_kind_check;
ALTER TABLE reseller_ledger ADD CONSTRAINT reseller_ledger_kind_check CHECK (kind IN ('invoice', 'payment', 'adjustment', 'share'));
ALTER TABLE reseller_ledger ADD COLUMN payment_id uuid REFERENCES payments(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX reseller_ledger_share_once ON reseller_ledger (payment_id, reseller_id) WHERE kind = 'share';
CREATE INDEX reseller_ledger_payment ON reseller_ledger (payment_id) WHERE payment_id IS NOT NULL;

-- Using up an advance moves no money: it was shared when the advance came in.
ALTER TABLE payments ADD COLUMN from_advance boolean NOT NULL DEFAULT false;

/**
 * For each level above the client (sub-reseller, reseller) the ledger says who owes whom:
 *   the reseller side took the money       + share            the reseller owes it
 *   the level above, or a gateway, took it - (paid - share)   the reseller has it coming
 * Refunds and reversals bring the entries of that payment down in the same proportion.
 */
CREATE FUNCTION reseller_share_of_payment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cl record; lvl record; takers uuid[]; base numeric; monthly numeric; whole numeric; share bigint; kept numeric;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.is_reversed = OLD.is_reversed AND NEW.refunded_paisa = OLD.refunded_paisa THEN RETURN NULL; END IF;
    kept := CASE WHEN NEW.is_reversed OR NEW.amount_paisa = 0 THEN 0
                 ELSE GREATEST(NEW.amount_paisa - NEW.refunded_paisa, 0)::numeric / NEW.amount_paisa END;
    INSERT INTO reseller_ledger (tenant_id, reseller_id, kind, amount_paisa, reason, payment_id)
    SELECT NEW.tenant_id, s.reseller_id, 'adjustment', round(s.orig * kept) - s.total, 'Payment refunded or reversed', NEW.id
    FROM (
      SELECT reseller_id, sum(amount_paisa) FILTER (WHERE kind = 'share') AS orig, sum(amount_paisa) AS total
      FROM reseller_ledger WHERE payment_id = NEW.id GROUP BY reseller_id
    ) s
    WHERE s.orig IS NOT NULL AND round(s.orig * kept) <> s.total;
    RETURN NULL;
  END IF;

  IF NEW.from_advance OR NEW.is_test OR NEW.is_reversed OR NEW.amount_paisa <= 0 THEN RETURN NULL; END IF;
  SELECT c.code, c.package_id, c.router_id, COALESCE(c.sub_reseller_id, c.reseller_id) AS owner,
         p.name AS package_name, p.price_paisa, GREATEST(p.price_paisa - c.discount_paisa, 0) AS monthly
    INTO cl FROM clients c JOIN packages p ON p.id = c.package_id WHERE c.id = NEW.client_id;
  IF NOT FOUND OR cl.owner IS NULL THEN RETURN NULL; END IF;

  -- Everybody above the person who took the money.
  WITH RECURSIVE up AS (
    SELECT u.id, u.parent_user_id, 0 AS depth FROM users u WHERE u.id = NEW.collector_id
    UNION ALL
    SELECT u.id, u.parent_user_id, up.depth + 1 FROM users u JOIN up ON u.id = up.parent_user_id WHERE up.depth < 5
  ) SELECT array_agg(id) INTO takers FROM up;

  base := GREATEST(NEW.amount_paisa - NEW.vat_paisa, 0);
  monthly := cl.monthly;
  FOR lvl IN
    WITH RECURSIVE up AS (
      SELECT u.id, u.parent_user_id, 0 AS depth FROM users u WHERE u.id = cl.owner
      UNION ALL
      SELECT u.id, u.parent_user_id, up.depth + 1 FROM users u JOIN up ON u.id = up.parent_user_id WHERE up.depth < 5
    )
    SELECT up.id, rp.share_mode, rp.share_percent FROM up JOIN reseller_profiles rp ON rp.user_id = up.id
    WHERE rp.share_mode <> 'none' ORDER BY up.depth
  LOOP
    IF lvl.share_mode = 'collection' THEN
      share := round(base * lvl.share_percent / 100);
    ELSE
      IF lvl.share_mode = 'global' THEN
        whole := cl.price_paisa * lvl.share_percent / 100;
      ELSE
        SELECT CASE WHEN k.share_type = 'fixed' THEN k.share_paisa ELSE cl.price_paisa * k.share_percent / 100 END INTO whole
        FROM reseller_packages k WHERE k.reseller_id = lvl.id AND k.package_id = cl.package_id
        ORDER BY (k.router_id IS NOT DISTINCT FROM cl.router_id) DESC LIMIT 1;
      END IF;
      -- One month's bill carries the whole share; part of a bill, or several months, carries that part of it.
      -- A discount the reseller gave does not make the share smaller.
      share := CASE WHEN monthly > 0 THEN round((base + NEW.discount_paisa) * COALESCE(whole, 0) / monthly) ELSE 0 END;
    END IF;
    INSERT INTO reseller_ledger (tenant_id, reseller_id, kind, amount_paisa, reason, actor_id, payment_id)
    VALUES (NEW.tenant_id, lvl.id, 'share',
            CASE WHEN lvl.id = ANY(COALESCE(takers, '{}')) THEN share ELSE share - base END,
            cl.code || ' · ' || cl.package_name, NEW.collector_id, NEW.id)
    ON CONFLICT DO NOTHING;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER payment_reseller_share AFTER INSERT OR UPDATE OF is_reversed, refunded_paisa ON payments
  FOR EACH ROW EXECUTE FUNCTION reseller_share_of_payment();

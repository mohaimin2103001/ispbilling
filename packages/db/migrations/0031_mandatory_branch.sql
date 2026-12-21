-- Enforce mandatory branch_id on every router and client record.
-- 1. Backfill any existing routers with NULL branch_id.
UPDATE routers r
SET branch_id = COALESCE(
  (SELECT p.branch_id FROM pops p WHERE p.id = r.pop_id AND p.branch_id IS NOT NULL),
  (SELECT b.id FROM branches b
   WHERE b.tenant_id = r.tenant_id
   ORDER BY (SELECT COUNT(*) FROM clients cl WHERE cl.branch_id = b.id AND cl.deleted_at IS NULL) DESC,
            b.created_at ASC
   LIMIT 1)
)
WHERE r.branch_id IS NULL;

-- 2. Backfill any existing clients with NULL branch_id (prefer POP branch -> router branch -> primary tenant branch).
UPDATE clients c
SET branch_id = COALESCE(
  (SELECT p.branch_id FROM pops p WHERE p.id = c.pop_id AND p.branch_id IS NOT NULL),
  (SELECT r.branch_id FROM routers r WHERE r.id = c.router_id AND r.branch_id IS NOT NULL),
  (SELECT b.id FROM branches b
   WHERE b.tenant_id = c.tenant_id
   ORDER BY (SELECT COUNT(*) FROM clients c2 WHERE c2.branch_id = b.id AND c2.deleted_at IS NULL) DESC,
            b.created_at ASC
   LIMIT 1)
)
WHERE c.branch_id IS NULL;

-- 3. Trigger ensures branch_id is never NULL on INSERT or UPDATE even for raw SQL paths.
CREATE OR REPLACE FUNCTION ensure_branch_id()
RETURNS trigger AS $$
DECLARE
  v_branch uuid;
BEGIN
  IF NEW.branch_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'clients' THEN
    IF NEW.pop_id IS NOT NULL THEN
      SELECT branch_id INTO v_branch FROM pops WHERE id = NEW.pop_id;
    END IF;
    IF v_branch IS NULL AND NEW.router_id IS NOT NULL THEN
      SELECT branch_id INTO v_branch FROM routers WHERE id = NEW.router_id;
    END IF;
  ELSIF TG_TABLE_NAME = 'routers' THEN
    IF NEW.pop_id IS NOT NULL THEN
      SELECT branch_id INTO v_branch FROM pops WHERE id = NEW.pop_id;
    END IF;
  END IF;

  IF v_branch IS NULL THEN
    SELECT b.id INTO v_branch
    FROM branches b
    WHERE b.tenant_id = NEW.tenant_id
    ORDER BY (SELECT COUNT(*) FROM clients c2 WHERE c2.branch_id = b.id AND c2.deleted_at IS NULL) DESC,
             b.created_at ASC
    LIMIT 1;
  END IF;

  IF v_branch IS NULL THEN
    INSERT INTO branches (tenant_id, name) VALUES (NEW.tenant_id, 'Main') RETURNING id INTO v_branch;
  END IF;

  NEW.branch_id := v_branch;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_routers_ensure_branch ON routers;
CREATE TRIGGER trg_routers_ensure_branch
  BEFORE INSERT OR UPDATE ON routers
  FOR EACH ROW EXECUTE FUNCTION ensure_branch_id();

DROP TRIGGER IF EXISTS trg_clients_ensure_branch ON clients;
CREATE TRIGGER trg_clients_ensure_branch
  BEFORE INSERT OR UPDATE ON clients
  FOR EACH ROW EXECUTE FUNCTION ensure_branch_id();

ALTER TABLE routers ALTER COLUMN branch_id SET NOT NULL;
ALTER TABLE clients ALTER COLUMN branch_id SET NOT NULL;

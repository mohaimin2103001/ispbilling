import { buildResellerBaseSeries, clampPromiseDays, formatClientIdFromBase, generateResellerPrefix } from "@isp/domain";
import { moveStock, stockBalance, StockError } from "./inventory.js";
import type { Tx } from "./tenant.js";

/**
 * Resolves a unique client ID (Part 2):
 * - Explicit custom code (or CSV Client ID): enforced strictly unique across the whole tenant.
 * - `client_id_mode = 'pppoe'`: uses pppoeUsername directly (enforcing uniqueness).
 * - `client_id_mode = 'series'`: increments per-series counter (Merchant global base or permitted Reseller/Sub-Reseller prefix+start) and skips existing codes.
 */
export async function allocateClientCode(
  tx: Tx,
  tenantId: string,
  opts: {
    pppoeUsername: string;
    explicitCode?: string | null;
    resellerId?: string | null;
    subResellerId?: string | null;
  },
): Promise<string> {
  if (opts.explicitCode && opts.explicitCode.trim()) {
    const custom = opts.explicitCode.trim();
    const [exists] = await tx<{ id: string }[]>`
      SELECT id FROM clients WHERE tenant_id = ${tenantId} AND code = ${custom} LIMIT 1`;
    if (exists) {
      throw new Error(`Client ID "${custom}" already exists`);
    }
    return custom;
  }

  const [tConf] = await tx<{ client_id_start: string; client_id_mode: string }[]>`
    SELECT client_id_start, client_id_mode FROM tenants WHERE id = ${tenantId}`;
  const mode = tConf?.client_id_mode === "pppoe" ? "pppoe" : "series";

  if (mode === "pppoe") {
    const code = opts.pppoeUsername.trim();
    const [exists] = await tx<{ id: string }[]>`
      SELECT id FROM clients WHERE tenant_id = ${tenantId} AND code = ${code} LIMIT 1`;
    if (exists) {
      throw new Error(`Client ID "${code}" already exists`);
    }
    return code;
  }

  let base = tConf?.client_id_start?.trim() || "100";
  const effectiveOwnerId = opts.subResellerId || opts.resellerId || null;

  if (effectiveOwnerId) {
    const [rp] = await tx<{
      perm_custom_client_id: boolean;
      client_id_start: string | null;
      client_id_prefix: string | null;
      client_id_custom_name: string | null;
      user_name: string;
    }[]>`
      SELECT rp.perm_custom_client_id, rp.client_id_start, rp.client_id_prefix, rp.client_id_custom_name, u.name AS user_name
      FROM reseller_profiles rp
      JOIN users u ON u.id = rp.user_id
      WHERE rp.user_id = ${effectiveOwnerId} AND rp.tenant_id = ${tenantId}`;
    if (rp?.perm_custom_client_id) {
      let prefix = rp.client_id_prefix?.trim() || "";
      if (!prefix) {
        prefix = await ensureResellerPrefix(tx, tenantId, effectiveOwnerId, rp.client_id_custom_name || rp.user_name);
      }
      base = buildResellerBaseSeries(prefix, rp.client_id_start);
    }
  }

  const counterName = `client_code:${base}`;
  // Atomically advance series counter and skip any ID already taken (manual overrides / CSV imports)
  for (let attempt = 0; attempt < 10_000; attempt++) {
    const [n] = await tx<{ value: string }[]>`
      INSERT INTO counters (tenant_id, name, value) VALUES (${tenantId}, ${counterName}, 1)
      ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1
      RETURNING value`;
    const candidate = formatClientIdFromBase(base, Number(n!.value));
    const [exists] = await tx<{ id: string }[]>`
      SELECT id FROM clients WHERE tenant_id = ${tenantId} AND code = ${candidate} LIMIT 1`;
    if (!exists) return candidate;
  }

  throw new Error("Could not allocate unique Client ID");
}

/**
 * Generates or updates a Reseller / Sub-Reseller unique alphabetical prefix from their name
 * (or ASCII custom name when display name uses Bangla script).
 */
export async function ensureResellerPrefix(
  tx: Tx,
  tenantId: string,
  userId: string,
  preferredName: string,
  forceRegenerate = false,
): Promise<string> {
  const [cur] = await tx<{ client_id_prefix: string | null }[]>`
    SELECT client_id_prefix FROM reseller_profiles WHERE user_id = ${userId} AND tenant_id = ${tenantId}`;
  if (!forceRegenerate && cur?.client_id_prefix) {
    return cur.client_id_prefix;
  }

  const others = await tx<{ client_id_prefix: string }[]>`
    SELECT client_id_prefix FROM reseller_profiles
    WHERE tenant_id = ${tenantId} AND user_id <> ${userId} AND client_id_prefix IS NOT NULL AND client_id_prefix <> ''`;
  const taken = new Set(others.map((r) => r.client_id_prefix.toUpperCase()));
  const prefix = generateResellerPrefix(preferredName, taken);

  await tx`
    INSERT INTO reseller_profiles (user_id, tenant_id, client_id_prefix)
    VALUES (${userId}, ${tenantId}, ${prefix})
    ON CONFLICT (user_id) DO UPDATE SET client_id_prefix = ${prefix}, updated_at = now()`;
  return prefix;
}

/**
 * Resolves the effective Promise Days (0–5) for the client's direct owner (Merchant, Reseller, or Sub-Reseller).
 */
export async function resolveOwnerPromiseDays(
  tx: Tx,
  tenantId: string,
  resellerId?: string | null,
  subResellerId?: string | null,
): Promise<number> {
  const ownerId = subResellerId || resellerId || null;
  if (ownerId) {
    const [u] = await tx<{ promise_days: number; max_extend_days: number }[]>`
      SELECT promise_days, max_extend_days FROM users WHERE id = ${ownerId} AND tenant_id = ${tenantId}`;
    if (u) {
      return clampPromiseDays(Math.min(u.promise_days ?? 0, u.max_extend_days ?? 5));
    }
  }
  const [t] = await tx<{ merchant_promise_days: number; promise_days_cap: number }[]>`
    SELECT merchant_promise_days, promise_days_cap FROM tenants WHERE id = ${tenantId}`;
  return clampPromiseDays(Math.min(t?.merchant_promise_days ?? 0, t?.promise_days_cap ?? 5));
}

export async function isClientMacNoMikrotik(
  tx: Tx,
  tenantId: string,
  client: { is_mac_user?: boolean | null; router_id?: string | null; reseller_id?: string | null; sub_reseller_id?: string | null },
): Promise<boolean> {
  if (client.router_id) return false;
  if (client.is_mac_user) return true;
  const ownerId = client.sub_reseller_id || client.reseller_id || null;
  if (!ownerId) return false;
  const [rp] = await tx<{ is_mac_partner: boolean; has_own_mikrotik: boolean }[]>`
    SELECT is_mac_partner, has_own_mikrotik FROM reseller_profiles WHERE user_id = ${ownerId} AND tenant_id = ${tenantId}`;
  return Boolean(rp?.is_mac_partner && !rp?.has_own_mikrotik);
}

/** Metre items that are fiber. UTP and other cables are also counted in metres and must not be taken for it. */
const isFiber = (tx: Tx) => tx`
  t.unit = 'meter' AND (t.category_kind = 'fiber' OR COALESCE(p.category_kind, '') = 'fiber'
    OR lower(COALESCE(p.name, '') || ' ' || t.name) ~ '(fiber|fibre|ফাইবার)')`;

/**
 * The fiber a client's metres come from: the one asked for, else the client's own, else the first one in stock.
 * null = the merchant keeps no fiber in Inventory yet, so there is nothing to take from.
 */
export async function fiberItemFor(tx: Tx, clientId: string | null, askedId?: string | null): Promise<string | null> {
  if (askedId) {
    const [asked] = await tx<{ id: string }[]>`
      SELECT t.id FROM item_types t LEFT JOIN item_types p ON p.id = t.parent_id WHERE t.id = ${askedId} AND ${isFiber(tx)}`;
    if (!asked) throw new StockError("fiber_item_invalid", "Choose a fiber item from Inventory", 404);
    return asked.id;
  }
  const [item] = await tx<{ id: string }[]>`
    SELECT t.id
    FROM item_types t
    LEFT JOIN item_types p ON p.id = t.parent_id
    LEFT JOIN clients c ON c.id = ${clientId}::uuid
    LEFT JOIN LATERAL (SELECT COUNT(*) AS n, COALESCE(SUM(l.qty), 0) AS bal FROM stock_ledger l WHERE l.item_type_id = t.id) s ON true
    WHERE t.archived_at IS NULL AND ${isFiber(tx)} AND (s.n > 0 OR t.id = c.fiber_item_type_id)
    ORDER BY (t.id IS NOT DISTINCT FROM c.fiber_item_type_id) DESC, (s.bal > 0) DESC, t.created_at
    LIMIT 1`;
  return item?.id ?? null;
}

/** Puts fiber the client still holds back in stock, newest first, at most `meters`. */
async function returnClientFiber(tx: Tx, tenantId: string, actorId: string | null, clientId: string, meters: number, note: string) {
  const held = await tx<{ id: string; held: string }[]>`
    SELECT t.id, (-SUM(l.qty))::text AS held
    FROM stock_ledger l JOIN item_types t ON t.id = l.item_type_id LEFT JOIN item_types p ON p.id = t.parent_id
    WHERE l.client_id = ${clientId} AND l.reason IN ('issue', 'return') AND l.sale_id IS NULL AND ${isFiber(tx)}
    GROUP BY t.id HAVING -SUM(l.qty) > 0 ORDER BY MAX(l.created_at) DESC`;
  let left = meters;
  for (const h of held) {
    const qty = Number(Math.min(left, Number(h.held)).toFixed(3));
    if (qty <= 0) break;
    await moveStock(tx, tenantId, actorId, { itemTypeId: h.id, qty, reason: "return", clientId, note });
    left = Number((left - qty).toFixed(3));
  }
}

/**
 * Keeps stock in step with the metres written on a client: only the difference is taken or returned.
 * Too little fiber in stock refuses the change. Choosing another fiber gives the old one back first.
 */
export async function syncClientFiberInventory(
  tx: Tx,
  tenantId: string,
  actorId: string | null,
  clientId: string,
  oldMetersRaw: number,
  newMetersRaw: number,
  askedItemId?: string | null,
): Promise<{ deltaMeters: number; itemTypeId: string | null; tracked: boolean }> {
  const oldM = Math.max(0, Number(oldMetersRaw || 0));
  const newM = Math.max(0, Number(newMetersRaw || 0));
  const diff = Number((newM - oldM).toFixed(3));
  const itemTypeId = await fiberItemFor(tx, clientId, askedItemId);
  const [cl] = await tx<{ fiber: string | null }[]>`SELECT fiber_item_type_id AS fiber FROM clients WHERE id = ${clientId}`;
  const swapped = Boolean(askedItemId && cl?.fiber && cl.fiber !== askedItemId);
  if (diff === 0 && !swapped) return { deltaMeters: 0, itemTypeId, tracked: itemTypeId !== null };

  if (swapped) {
    await returnClientFiber(tx, tenantId, actorId, clientId, oldM, "Fiber type changed on the client profile");
    if (newM > 0) await moveStock(tx, tenantId, actorId, { itemTypeId: itemTypeId!, qty: newM, reason: "issue", clientId, note: `Fiber used (${newM} m)` });
  } else if (diff < 0) {
    await returnClientFiber(tx, tenantId, actorId, clientId, -diff, `Fiber used changed from ${oldM} to ${newM} m`);
  } else if (itemTypeId) {
    await moveStock(tx, tenantId, actorId, { itemTypeId, qty: diff, reason: "issue", clientId, note: `Fiber used changed from ${oldM} to ${newM} m` });
  }
  if (itemTypeId && newM > 0) await tx`UPDATE clients SET fiber_item_type_id = ${itemTypeId} WHERE id = ${clientId}`;
  return { deltaMeters: diff, itemTypeId, tracked: itemTypeId !== null };
}

/**
 * Gives an item to a client or takes it back. Fiber also changes the metres on the profile, so the two never disagree.
 */
export async function moveClientItem(
  tx: Tx,
  tenantId: string,
  actorId: string | null,
  m: { clientId: string; itemTypeId: string; qty: number; reason: "issue" | "return"; note?: string | null; technicianId?: string | null; locationLabel?: string | null },
) {
  await tx`SELECT 1 FROM clients WHERE id = ${m.clientId} FOR UPDATE`; // two returns at once cannot give back the same thing
  const [it] = await tx<{ name: string; unit: string; fiber: boolean; held: string }[]>`
    SELECT t.name, t.unit, ${isFiber(tx)} AS fiber,
           COALESCE((SELECT -SUM(l.qty) FROM stock_ledger l
                     WHERE l.item_type_id = t.id AND l.client_id = ${m.clientId} AND l.reason IN ('issue', 'return') AND l.sale_id IS NULL), 0)::text AS held
    FROM item_types t LEFT JOIN item_types p ON p.id = t.parent_id WHERE t.id = ${m.itemTypeId}`;
  if (!it) throw new StockError("item_missing", "item type not found", 404);
  if (it.fiber && !Number.isInteger(m.qty)) throw new StockError("whole_meters", "Fiber on a client is written in whole metres", 422);
  if (m.reason === "return" && m.qty > Number(it.held)) {
    throw new StockError("return_too_much", `Only ${Number(it.held)} ${it.unit} of ${it.name} is with this client`, 422, { item: it.name, unit: it.unit, have: Number(it.held) });
  }
  const out = await moveStock(tx, tenantId, actorId, m);
  if (it.fiber) {
    await tx`
      UPDATE clients
      SET fiber_meters_used = GREATEST(0, COALESCE(fiber_meters_used, 0) + ${m.reason === "issue" ? m.qty : -m.qty}::int),
          fiber_item_type_id = CASE WHEN ${m.reason === "issue"} THEN ${m.itemTypeId}::uuid ELSE fiber_item_type_id END, version = version + 1
      WHERE id = ${m.clientId}`;
  }
  return out;
}

/** What a client holds now, and every movement and sale behind it. */
export async function clientItems(tx: Tx, clientId: string) {
  const items = await tx`
    SELECT t.id AS "itemTypeId", t.name, p.name AS parent, t.unit, (-SUM(l.qty))::float8 AS qty
    FROM stock_ledger l JOIN item_types t ON t.id = l.item_type_id LEFT JOIN item_types p ON p.id = t.parent_id
    WHERE l.client_id = ${clientId} AND l.reason IN ('issue', 'return') AND l.sale_id IS NULL
    GROUP BY t.id, p.name HAVING SUM(l.qty) <> 0 ORDER BY p.name NULLS FIRST, t.name`;
  const history = await tx`
    SELECT l.id, t.name, p.name AS parent, t.unit, l.qty::float8 AS qty, l.reason, l.note, u.name AS "byName", l.created_at AS "createdAt"
    FROM stock_ledger l JOIN item_types t ON t.id = l.item_type_id LEFT JOIN item_types p ON p.id = t.parent_id
    LEFT JOIN users u ON u.id = l.created_by
    WHERE l.client_id = ${clientId} AND l.sale_id IS NULL ORDER BY l.created_at DESC, l.id DESC LIMIT 200`;
  const sales = await tx`
    SELECT id, sale_no AS "saleNo", item_name AS "itemName", unit, qty::float8 AS qty, amount_paisa::text AS "amountPaisa",
           received_at AS "receivedAt", cancelled_at AS "cancelledAt"
    FROM inventory_sales WHERE client_id = ${clientId} ORDER BY received_at DESC LIMIT 200`;
  return { items, history, sales };
}

/**
 * Shared stock ledger + client profile fiber meter update for Field Schedule & Ticket Assign-to-Field (4.4).
 * Returns come before issues (e.g., shifting: 70m old returned, 100m new taken). Too little stock refuses the job's metres.
 */
export async function applyFieldJobFiberStock(
  tx: Tx,
  tenantId: string,
  actorId: string | null,
  opts: {
    technicianId: string;
    clientId?: string | null;
    ticketId?: string | null;
    address?: string | null;
    title: string;
    takenMeters?: number;
    returnedMeters?: number;
  },
): Promise<{ returnedApplied: number; takenApplied: number; stockBefore: number; stockAfter: number }> {
  const taken = Math.max(0, Number(opts.takenMeters || 0));
  const returned = Math.max(0, Number(opts.returnedMeters || 0));
  const nothing = { returnedApplied: 0, takenApplied: 0, stockBefore: 0, stockAfter: 0 };
  if (taken <= 0 && returned <= 0) return nothing;

  if (opts.clientId) {
    await tx`
      UPDATE clients
      SET fiber_meters_used = GREATEST(0, ROUND(COALESCE(fiber_meters_used, 0) - ${returned}::numeric + ${taken}::numeric))::int, version = version + 1
      WHERE id = ${opts.clientId} AND tenant_id = ${tenantId}`;
  }
  const itemTypeId = await fiberItemFor(tx, opts.clientId ?? null);
  if (!itemTypeId) return nothing;

  const stockBefore = await stockBalance(tx, itemTypeId);
  const move = (reason: "return" | "issue", qty: number, note: string) =>
    moveStock(tx, tenantId, actorId, {
      itemTypeId, qty, reason, note,
      technicianId: opts.technicianId,
      clientId: opts.clientId ?? null,
      ticketId: opts.ticketId ?? null,
      locationLabel: opts.address ?? null,
    });
  if (returned > 0) await move("return", returned, `Field fiber returned (${opts.title})`);
  if (taken > 0) await move("issue", taken, `Field job fiber out (${opts.title})`);
  return { returnedApplied: returned, takenApplied: taken, stockBefore, stockAfter: await stockBalance(tx, itemTypeId) };
}

export interface EligiblePackageRow {
  id: string;
  name: string;
  pricePaisa: string;
  validityDays: number;
  realSpeedMbps: number;
  displaySpeedMbps: number;
  bdixSpeedMbps: number | null;
  mikrotikProfile: string;
  active: boolean;
}

async function queryRouterSyncedPackages(
  tx: Tx,
  tenantId: string,
  routerId: string,
): Promise<EligiblePackageRow[]> {
  return tx<EligiblePackageRow[]>`
    SELECT DISTINCT p.id, p.name, p.price_paisa AS "pricePaisa", p.validity_days AS "validityDays",
           p.real_speed_mbps AS "realSpeedMbps", p.display_speed_mbps AS "displaySpeedMbps",
           p.bdix_speed_mbps AS "bdixSpeedMbps", p.mikrotik_profile AS "mikrotikProfile", p.active
    FROM packages p
    JOIN router_ppp_profiles rp
      ON rp.package_id = p.id
     AND rp.router_id = ${routerId}
     AND rp.tenant_id = ${tenantId}
     AND rp.selected_for_sync = true
    WHERE p.tenant_id = ${tenantId} AND p.active = true
    ORDER BY p.price_paisa ASC, p.name ASC`;
}

/** What a reseller may sell: its own list, or the list of the level above it. null means nobody made a list. */
export async function resellerPackageRules(tx: Tx, ownerId: string): Promise<{ routerId: string | null; packageId: string }[] | null> {
  const rows = await tx<{ routerId: string | null; packageId: string }[]>`
    WITH RECURSIVE up AS (
      SELECT u.id, u.parent_user_id, 0 AS depth FROM users u WHERE u.id = ${ownerId}
      UNION ALL
      SELECT u.id, u.parent_user_id, up.depth + 1 FROM users u JOIN up ON u.id = up.parent_user_id WHERE up.depth < 5
    ), nearest AS (
      SELECT up.id FROM up WHERE EXISTS (SELECT 1 FROM reseller_packages k WHERE k.reseller_id = up.id) ORDER BY up.depth LIMIT 1
    )
    SELECT k.router_id AS "routerId", k.package_id AS "packageId" FROM reseller_packages k JOIN nearest n ON n.id = k.reseller_id`;
  return rows.length ? [...rows] : null;
}

export async function getEligiblePackagesForRouterOrOwner(
  tx: Tx,
  tenantId: string,
  scope: { routerId: string | null; resellerId: string | null; subResellerId: string | null },
): Promise<EligiblePackageRow[]> {
  const ownerId = scope.subResellerId ?? scope.resellerId ?? null;
  if (scope.routerId) {
    const synced = await queryRouterSyncedPackages(tx, tenantId, scope.routerId);
    if (!ownerId) return synced;
    const [router] = await tx<{ reseller_id: string | null }[]>`SELECT reseller_id FROM routers WHERE id = ${scope.routerId}`;
    if (router?.reseller_id) return synced;
    const rules = await resellerPackageRules(tx, ownerId);
    if (!rules) return synced;
    const allowed = new Set(rules.filter((r) => r.routerId === null || r.routerId === scope.routerId).map((r) => r.packageId));
    return synced.filter((p) => allowed.has(p.id));
  }

  if (ownerId) {
    const [rp] = await tx<{
      has_own_mikrotik: boolean;
      allowed_router_id: string | null;
      allowed_package_ids: string[] | null;
    }[]>`
      SELECT has_own_mikrotik, allowed_router_id, allowed_package_ids
      FROM reseller_profiles
      WHERE user_id = ${ownerId} AND tenant_id = ${tenantId}
      LIMIT 1`;

    const ownPkgIds = rp?.allowed_package_ids ?? [];
    if (ownPkgIds.length > 0) {
      return tx<EligiblePackageRow[]>`
        SELECT p.id, p.name, p.price_paisa AS "pricePaisa", p.validity_days AS "validityDays",
               p.real_speed_mbps AS "realSpeedMbps", p.display_speed_mbps AS "displaySpeedMbps",
               p.bdix_speed_mbps AS "bdixSpeedMbps", p.mikrotik_profile AS "mikrotikProfile", p.active
        FROM packages p
        WHERE p.tenant_id = ${tenantId} AND p.active = true AND p.id = ANY(${ownPkgIds}::uuid[])
        ORDER BY p.price_paisa ASC, p.name ASC`;
    }

    if (scope.subResellerId && scope.resellerId && scope.subResellerId !== scope.resellerId) {
      const [parentRp] = await tx<{
        has_own_mikrotik: boolean;
        allowed_router_id: string | null;
        allowed_package_ids: string[] | null;
      }[]>`
        SELECT has_own_mikrotik, allowed_router_id, allowed_package_ids
        FROM reseller_profiles
        WHERE user_id = ${scope.resellerId} AND tenant_id = ${tenantId}
        LIMIT 1`;
      const parentPkgIds = parentRp?.allowed_package_ids ?? [];
      if (parentPkgIds.length > 0) {
        return tx<EligiblePackageRow[]>`
          SELECT p.id, p.name, p.price_paisa AS "pricePaisa", p.validity_days AS "validityDays",
                 p.real_speed_mbps AS "realSpeedMbps", p.display_speed_mbps AS "displaySpeedMbps",
                 p.bdix_speed_mbps AS "bdixSpeedMbps", p.mikrotik_profile AS "mikrotikProfile", p.active
          FROM packages p
          WHERE p.tenant_id = ${tenantId} AND p.active = true AND p.id = ANY(${parentPkgIds}::uuid[])
          ORDER BY p.price_paisa ASC, p.name ASC`;
      }
      if (parentRp && !parentRp.has_own_mikrotik && parentRp.allowed_router_id) {
        return queryRouterSyncedPackages(tx, tenantId, parentRp.allowed_router_id);
      }
    }

    if (rp && !rp.has_own_mikrotik) {
      if (rp.allowed_router_id) {
        return queryRouterSyncedPackages(tx, tenantId, rp.allowed_router_id);
      }
      return [];
    }
  }

  return tx<EligiblePackageRow[]>`
    SELECT p.id, p.name, p.price_paisa AS "pricePaisa", p.validity_days AS "validityDays",
           p.real_speed_mbps AS "realSpeedMbps", p.display_speed_mbps AS "displaySpeedMbps",
           p.bdix_speed_mbps AS "bdixSpeedMbps", p.mikrotik_profile AS "mikrotikProfile", p.active
    FROM packages p
    WHERE p.tenant_id = ${tenantId} AND p.active = true
    ORDER BY p.price_paisa ASC, p.name ASC`;
}

/**
 * Returns packages eligible for Package Change on a single client:
 * - If assigned to a MikroTik router: ONLY packages synced from that router (`router_ppp_profiles.selected_for_sync = true`).
 * - If not on any MikroTik (MAC type / unpushed): packages permitted for that client's owner.
 */
export async function getEligiblePackagesForClient(
  tx: Tx,
  tenantId: string,
  clientId: string,
): Promise<EligiblePackageRow[]> {
  const [cl] = await tx<{
    router_id: string | null;
    reseller_id: string | null;
    sub_reseller_id: string | null;
  }[]>`
    SELECT router_id, reseller_id, sub_reseller_id
    FROM clients
    WHERE id = ${clientId} AND tenant_id = ${tenantId} AND deleted_at IS NULL
    LIMIT 1`;
  if (!cl) return [];
  return getEligiblePackagesForRouterOrOwner(tx, tenantId, {
    routerId: cl.router_id,
    resellerId: cl.reseller_id,
    subResellerId: cl.sub_reseller_id,
  });
}

/**
 * Returns the intersection of eligible packages across a set of clients (for Bulk Package Change).
 */
export async function getEligiblePackagesForClients(
  tx: Tx,
  tenantId: string,
  clientIds: string[],
): Promise<EligiblePackageRow[]> {
  if (clientIds.length === 0) return [];
  const scopes = await tx<{
    router_id: string | null;
    reseller_id: string | null;
    sub_reseller_id: string | null;
  }[]>`
    SELECT DISTINCT router_id, reseller_id, sub_reseller_id
    FROM clients
    WHERE tenant_id = ${tenantId} AND deleted_at IS NULL AND id = ANY(${clientIds}::uuid[])`;
  if (scopes.length === 0) return [];

  let intersected: EligiblePackageRow[] | null = null;
  for (const sc of scopes) {
    const list = await getEligiblePackagesForRouterOrOwner(tx, tenantId, {
      routerId: sc.router_id,
      resellerId: sc.reseller_id,
      subResellerId: sc.sub_reseller_id,
    });
    if (intersected === null) {
      intersected = list;
    } else {
      const allowedIds = new Set(list.map((p) => p.id));
      intersected = intersected.filter((p) => allowedIds.has(p.id));
    }
    if (intersected.length === 0) return [];
  }
  return intersected ?? [];
}

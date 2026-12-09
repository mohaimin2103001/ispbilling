import { buildResellerBaseSeries, clampPromiseDays, formatClientIdFromBase, generateResellerPrefix } from "@isp/domain";
import { moveStock, stockBalance } from "./inventory.js";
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

/**
 * Part 8.3 & Part 14: Keeps existing Inventory Drop Fiber meter ledger in sync with client.fiber_meters_used.
 * Adding meters deducts from inventory ('issue'); lowering or resetting to 0 returns unused meters ('return').
 */
export async function syncClientFiberInventory(
  tx: Tx,
  tenantId: string,
  actorId: string | null,
  clientId: string,
  oldMetersRaw: number,
  newMetersRaw: number,
): Promise<{ deltaMeters: number; itemTypeId: string | null }> {
  const oldM = Math.max(0, Number(oldMetersRaw || 0));
  const newM = Math.max(0, Number(newMetersRaw || 0));
  const diff = Number((newM - oldM).toFixed(3));
  if (diff === 0) return { deltaMeters: 0, itemTypeId: null };

  // Find a fiber meter item type in existing inventory (or create default "Drop Fiber" meter item if tenant has none)
  let [item] = await tx<{ id: string }[]>`
    SELECT id FROM item_types
    WHERE tenant_id = ${tenantId} AND unit = 'meter'
    ORDER BY (CASE WHEN lower(name) LIKE '%fiber%' THEN 0 ELSE 1 END), created_at ASC
    LIMIT 1`;
  if (!item) {
    [item] = await tx<{ id: string }[]>`
      INSERT INTO item_types (tenant_id, name, unit, low_stock_at)
      VALUES (${tenantId}, 'Optical Drop Fiber', 'meter', 50)
      ON CONFLICT (tenant_id, parent_id, name) DO UPDATE SET unit = 'meter'
      RETURNING id`;
  }
  if (!item) return { deltaMeters: 0, itemTypeId: null };

  if (diff > 0) {
    const bal = await stockBalance(tx, item.id);
    const toIssue = Number(Math.min(diff, Math.max(0, bal)).toFixed(3));
    if (toIssue > 0) {
      await moveStock(tx, tenantId, actorId, {
        itemTypeId: item.id,
        qty: toIssue,
        reason: "issue",
        clientId,
        note: `Fiber used (+${toIssue}m)`,
      });
    }
  } else {
    const [issuedRow] = await tx<{ issued: string }[]>`
      SELECT COALESCE(-SUM(qty), 0)::text AS issued
      FROM stock_ledger
      WHERE tenant_id = ${tenantId} AND item_type_id = ${item.id} AND client_id = ${clientId} AND reason IN ('issue', 'return')`;
    const netIssued = Math.max(0, Number(issuedRow?.issued ?? 0));
    const toReturn = Number(Math.min(Math.abs(diff), netIssued).toFixed(3));
    if (toReturn > 0) {
      await moveStock(tx, tenantId, actorId, {
        itemTypeId: item.id,
        qty: toReturn,
        reason: "return",
        clientId,
        note: newM === 0 ? `Fiber reset to 0 (returned ${toReturn}m)` : `Fiber adjusted (-${toReturn}m returned)`,
      });
    }
  }
  return { deltaMeters: diff, itemTypeId: item.id };
}

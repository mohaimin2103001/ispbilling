import { isResellerRole, RESELLER_ABILITIES, resellerPermissionChanges, ROLE_PRESETS, type Permission, type ResellerAbility, type Role } from "@isp/authz";
import { getEligiblePackagesForRouterOrOwner, resellerPackageRules, tenantTx, type Tx } from "@isp/db";
import { takaToPaisa } from "@isp/domain";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv, AuthUser } from "../context.js";
import { assertClientInScope, getResellerScopeIds, permissionsFor } from "../middleware.js";
import { CodedError } from "./errors.js";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/* ───────── Where a reseller works ───────── */

export interface ResellerPlace {
  popId: string;
  popName: string;
  zoneId: string | null;
  zoneName: string | null;
}

export async function resellerPlace(tx: Tx, ownerId: string): Promise<ResellerPlace | null> {
  const [row] = await tx<ResellerPlace[]>`
    SELECT p.id AS "popId", p.name AS "popName", z.id AS "zoneId", z.name AS "zoneName"
    FROM reseller_place(${ownerId}) rp JOIN pops p ON p.id = rp.pop_id LEFT JOIN zones z ON z.id = rp.zone_id`;
  return row ?? null;
}

/** Where a new or edited client goes. A reseller's POP (and a sub-reseller's zone) is not a choice. */
export async function clientPlace(
  tx: Tx, user: AuthUser, b: { popId?: string | null; zoneId?: string | null; areaId?: string | null },
): Promise<{ popId: string | null; zoneId: string | null; areaId: string | null }> {
  const asked = { popId: b.popId ?? null, zoneId: b.zoneId ?? null, areaId: b.areaId ?? null };
  const place = isResellerRole(user.role) ? await resellerPlace(tx, user.userId) : null;
  return place ? { popId: place.popId, zoneId: place.zoneId ?? asked.zoneId, areaId: asked.areaId } : asked;
}

export async function requireResellerPlace(tx: Tx, user: AuthUser): Promise<ResellerPlace> {
  const place = await resellerPlace(tx, user.userId);
  if (!place) throw new CodedError(409, "reseller_without_pop", "The merchant has not given this account a POP yet");
  return place;
}

/* ───────── Own MikroTik and OLT: what a reseller may reach ───────── */

/** Router and OLT routes were written for the merchant's staff. A reseller gets only this list, and only for its own equipment. */
const OWN_ROUTER_ROUTES =
  /^(GET delete-preview|POST test-live|POST test|GET profiles-live|GET profiles|POST sync-packages-live|POST sync-users-live|GET sync-preview|POST select-clients-import|GET blacklist|POST blacklist|DELETE blacklist\/[^/]+|POST push-preview|POST bulk-push|GET sync-status|GET sessions|PATCH auto-heal|GET health-history|PATCH |DELETE )$/;
const NETWORK_AREA = /^\/(routers|olts|network-diagram|unknown-clients|incidents|ip-logs)(\/|$)/;

const refuse = (): never => {
  throw new HTTPException(403, { message: "Forbidden: not available for resellers" });
};

export async function ownsRouter(tx: Tx, user: AuthUser, routerId: string): Promise<boolean> {
  const [r] = await tx`SELECT 1 FROM routers WHERE id = ${routerId} AND reseller_id = ${user.userId}`;
  return Boolean(r);
}

export const resellerGuard = createMiddleware<AppEnv>(async (c, next) => {
  const user = c.get("user");
  if (!isResellerRole(user.role)) return next();
  const path = c.req.path.replace(/^\/v1\/merchant/, "");
  const inTx = <T>(fn: (tx: Tx) => Promise<T>) => tenantTx(c.get("deps").sql, user, fn) as Promise<T>;

  const client = path.match(new RegExp(`^/clients/(${UUID})/`, "i"));
  if (client) {
    await inTx(async (tx) => {
      await assertClientInScope(tx, user, client[1]!);
      if (!path.endsWith("/profile")) return;
      const [rp] = await tx<{ perm_profile: boolean }[]>`SELECT perm_profile FROM reseller_profiles WHERE user_id = ${user.userId}`;
      if (rp?.perm_profile === false) throw new CodedError(403, "profile_not_permitted", "The merchant has not allowed client profiles for you");
    });
  }

  if (NETWORK_AREA.test(path)) {
    const method = c.req.method;
    const router = path.match(new RegExp(`^/routers/(${UUID})(?:/(.*))?$`, "i"));
    const onu = path.match(new RegExp(`^/olts/onus/(${UUID})(?:/(.*))?$`, "i"));
    const olt = path.match(new RegExp(`^/olts/(${UUID})(?:/(.*))?$`, "i"));
    if (router) {
      if (!OWN_ROUTER_ROUTES.test(`${method} ${router[2] ?? ""}`)) refuse();
      if (!(await inTx((tx) => ownsRouter(tx, user, router[1]!)))) refuse();
    } else if (onu) {
      const [o] = await inTx((tx) => tx<{ own: boolean }[]>`
        SELECT o.reseller_id IS NOT DISTINCT FROM ${user.userId} AS own FROM olt_onus u JOIN olts o ON o.id = u.olt_id WHERE u.id = ${onu[1]!}`);
      // On the merchant's OLT a reseller looks at its own users' ONUs and changes nothing; the route itself checks the user.
      if (!o || (!o.own && !(method === "GET" && !onu[2]))) refuse();
    } else if (olt) {
      const [o] = await inTx((tx) => tx<{ own: boolean; allowed: boolean }[]>`
        SELECT o.reseller_id IS NOT DISTINCT FROM ${user.userId} AS own,
               o.id = ANY(COALESCE((SELECT allowed_olt_ids FROM reseller_profiles WHERE user_id = ${user.userId}), '{}')) AS allowed
        FROM olts o WHERE o.id = ${olt[1]!}`);
      if (!o || (!o.own && !(o.allowed && method === "GET"))) refuse();
    } else if (!/^(GET|POST) \/(routers|olts)$|^POST \/(routers\/test-connection|olts\/test)$/.test(`${method} ${path}`)) {
      refuse();
    } else if (method === "POST") {
      // A new OLT, or a test, may only go through the reseller's own MikroTik and saved passwords.
      const body = (await c.req.raw.clone().json().catch(() => ({}))) as { routerId?: unknown; oltId?: unknown };
      if (typeof body.routerId === "string" && !(await inTx((tx) => ownsRouter(tx, user, body.routerId as string)))) refuse();
      if (typeof body.oltId === "string") {
        const [o] = await inTx((tx) => tx`SELECT 1 FROM olts WHERE id = ${body.oltId as string} AND reseller_id = ${user.userId}`);
        if (!o) refuse();
      }
    }
  }
  await next();
});

/** Clients a reseller sends to a MikroTik must be its own. */
export async function assertClientsInScope(tx: Tx, user: AuthUser, clientIds: string[] | undefined): Promise<void> {
  if (!isResellerRole(user.role)) return;
  if (!clientIds?.length) return;
  const { ownerIds } = await getResellerScopeIds(tx, user);
  const [n] = await tx<{ found: number }[]>`
    SELECT COUNT(*)::int AS found FROM clients
    WHERE id = ANY(${clientIds}::uuid[]) AND deleted_at IS NULL
      AND (reseller_id = ANY(${ownerIds}::uuid[]) OR sub_reseller_id = ANY(${ownerIds}::uuid[]))`;
  if (n!.found !== new Set(clientIds).size) throw new HTTPException(403, { message: "Forbidden: client belongs to another owner" });
}

/** A reseller sells only its own packages, on its own or a permitted MikroTik. */
export async function assertResellerMaySell(tx: Tx, user: AuthUser, input: { routerId: string | null; packageId: string }): Promise<void> {
  if (!isResellerRole(user.role)) return;
  const rules = await resellerPackageRules(tx, user.userId);
  const own = input.routerId ? await ownsRouter(tx, user, input.routerId) : false;
  if (input.routerId && !own && rules && !rules.some((r) => r.routerId === input.routerId || r.routerId === null)) {
    throw new CodedError(403, "router_not_permitted", "This MikroTik is not permitted for you");
  }
  if (input.routerId && !own && !rules) throw new CodedError(403, "router_not_permitted", "This MikroTik is not permitted for you");
  if (!rules && !own) return;
  const allowed = await getEligiblePackagesForRouterOrOwner(tx, user.tenantId, { routerId: input.routerId, resellerId: user.userId, subResellerId: null });
  if (!allowed.some((p) => p.id === input.packageId)) {
    throw new CodedError(403, "package_not_permitted", "This package is not permitted for you on this MikroTik");
  }
}

/* ───────── The reseller form ───────── */

export const resellerSetupFields = {
  popId: z.string().uuid().nullable().optional(),
  zoneId: z.string().uuid().nullable().optional(),
  shareMode: z.enum(["none", "package", "global", "collection"]).optional(),
  sharePercent: z.number().min(0).max(100).optional(),
  routerPackages: z.array(z.object({
    routerId: z.string().uuid().nullable(),
    packages: z.array(z.object({
      packageId: z.string().uuid(),
      shareType: z.enum(["fixed", "percent"]).default("fixed"),
      shareTaka: z.number().min(0).max(1_000_000).default(0),
      sharePercent: z.number().min(0).max(100).default(0),
    })).min(1).max(500),
  })).max(100).optional(),
  abilities: z.record(z.string(), z.boolean()).optional(),
};
export type RouterPackages = NonNullable<z.infer<(typeof resellerSetupFields)["routerPackages"]>>;

export const abilityKeys = RESELLER_ABILITIES.map((a) => a.key);

/** Which switches are on for an account, read from its real permissions. */
export function abilitiesOf(role: string, extra: string[], revoked: string[]): Record<ResellerAbility, boolean> {
  const has = permissionsFor(role, extra, null, revoked);
  return Object.fromEntries(RESELLER_ABILITIES.map((a) => [a.key, a.perms.every((p) => has.has(p))])) as Record<ResellerAbility, boolean>;
}

/** Permissions for the chosen switches, never more than the level above has. */
export function permissionsForAbilities(
  role: Role,
  on: Partial<Record<ResellerAbility, boolean>>,
  parent: ReadonlySet<Permission> | null,
): { extra: Permission[]; revoked: Permission[] } {
  const preset = ROLE_PRESETS[role];
  const change = resellerPermissionChanges(role, (key) => {
    const a = RESELLER_ABILITIES.find((x) => x.key === key)!;
    // Own equipment does not depend on the level above having any.
    if (parent && a.group !== "network" && !a.perms.every((p) => parent.has(p))) return false;
    return on[key] ?? a.perms.every((p) => preset.has(p));
  });
  // Two switches can share a permission: one that is on keeps it.
  return { extra: change.extra, revoked: change.revoked.filter((p) => !change.extra.includes(p)) };
}

/** POP for a reseller, POP and zone for the levels below it. With only one to choose from, it is taken by itself. */
export async function resolvePlace(
  tx: Tx,
  input: { role: string; parentId: string | null; popId: string | null; zoneId: string | null },
): Promise<{ popId: string | null; zoneId: string | null }> {
  const parent = input.parentId ? await resellerPlace(tx, input.parentId) : null;
  let popId = parent?.popId ?? input.popId;
  if (!popId) {
    const pops = await tx<{ id: string }[]>`SELECT id FROM pops LIMIT 2`;
    if (pops.length === 1) popId = pops[0]!.id;
    else if (pops.length > 1) throw new CodedError(400, "pop_required", "Choose the reseller's POP");
  }
  if (!popId) return { popId: null, zoneId: null };
  const [pop] = await tx`SELECT 1 FROM pops WHERE id = ${popId}`;
  if (!pop) throw new CodedError(400, "pop_required", "Choose the reseller's POP");
  if (input.role === "reseller") return { popId, zoneId: null };

  let zoneId = parent?.zoneId ?? input.zoneId;
  const zones = await tx<{ id: string }[]>`SELECT id FROM zones WHERE pop_id = ${popId}`;
  if (!zoneId && zones.length === 1) zoneId = zones[0]!.id;
  if (!zoneId && zones.length === 0) return { popId, zoneId: null };
  if (!zoneId || !zones.some((z2) => z2.id === zoneId)) throw new CodedError(400, "zone_required", "Choose a zone inside the reseller's POP");
  return { popId, zoneId };
}

/** Replaces the permitted MikroTiks, packages and rates. A sub-reseller cannot get what the level above does not have. */
export async function saveRouterPackages(
  tx: Tx, tenantId: string, resellerId: string, parentId: string | null, list: RouterPackages, checkLinks = true,
): Promise<void> {
  const routerIds = [...new Set(list.map((g) => g.routerId).filter((x): x is string => x !== null))];
  const packageIds = [...new Set(list.flatMap((g) => g.packages.map((p) => p.packageId)))];
  const links = await tx<{ router_id: string; package_id: string }[]>`
    SELECT router_id, package_id FROM router_ppp_profiles WHERE router_id = ANY(${routerIds}::uuid[]) AND package_id = ANY(${packageIds}::uuid[])`;
  const linked = new Set(links.map((l) => `${l.router_id}|${l.package_id}`));
  const routers = await tx<{ id: string; reseller_id: string | null }[]>`SELECT id, reseller_id FROM routers WHERE id = ANY(${routerIds}::uuid[])`;
  if (routers.length !== routerIds.length || routers.some((r) => r.reseller_id !== null && r.reseller_id !== parentId)) {
    throw new CodedError(403, "router_not_permitted", "This MikroTik cannot be given to this reseller");
  }
  const known = new Set((await tx<{ id: string }[]>`SELECT id FROM packages WHERE id = ANY(${packageIds}::uuid[])`).map((p) => p.id));
  const parentRules = parentId ? await resellerPackageRules(tx, parentId) : null;
  const parentOwn = new Set(routers.filter((r) => r.reseller_id !== null).map((r) => r.id));
  for (const g of list) {
    for (const p of g.packages) {
      if (!known.has(p.packageId) || (checkLinks && g.routerId && !linked.has(`${g.routerId}|${p.packageId}`))) {
        throw new CodedError(400, "package_not_on_router", "A chosen package does not belong to that MikroTik");
      }
      if (parentRules && !(g.routerId && parentOwn.has(g.routerId)) && !parentRules.some((r) => r.packageId === p.packageId && (r.routerId === null || r.routerId === g.routerId))) {
        throw new CodedError(403, "package_not_permitted", "The reseller above does not have this package");
      }
    }
  }
  await tx`DELETE FROM reseller_packages WHERE reseller_id = ${resellerId}`;
  const rows = list.flatMap((g) => g.packages.map((p) => ({
    tenant_id: tenantId, reseller_id: resellerId, router_id: g.routerId, package_id: p.packageId,
    share_type: p.shareType, share_paisa: takaToPaisa(p.shareTaka), share_percent: p.sharePercent,
  })));
  if (rows.length) await tx`INSERT INTO reseller_packages ${tx(rows)} ON CONFLICT DO NOTHING`;
  // Older readers look at these two.
  await tx`
    UPDATE reseller_profiles SET allowed_router_id = ${routerIds[0] ?? null}, allowed_package_ids = ${packageIds}::uuid[]
    WHERE user_id = ${resellerId}`;
}

export interface ResellerSetup {
  popId?: string | null;
  zoneId?: string | null;
  shareMode?: "none" | "package" | "global" | "collection";
  sharePercent?: number;
  routerPackages?: RouterPackages;
  abilities?: Record<string, boolean>;
  hasOwnMikrotik?: boolean;
  allowedRouterId?: string | null;
  allowedPackageIds?: string[];
  allowedOltIds?: string[];
  permEdit?: boolean;
  permBillingReports?: boolean;
  permCanAddOlt?: boolean;
}

/** Saves place, packages, rates, OLTs and permissions of a reseller whose user and profile rows exist. */
export async function applyResellerSetup(tx: Tx, tenantId: string, id: string, b: ResellerSetup, isNew: boolean): Promise<void> {
  const [cur] = await tx<{
    role: Role; parent_user_id: string | null; permissions: string[]; revoked_permissions: string[]; has_own_mikrotik: boolean;
    allowed_router_id: string | null; allowed_package_ids: string[]; allowed_olt_ids: string[]; share_mode: string;
  }[]>`
    SELECT u.role, u.parent_user_id, u.permissions, u.revoked_permissions, rp.has_own_mikrotik, rp.allowed_router_id,
           COALESCE(rp.allowed_package_ids, '{}') AS allowed_package_ids, COALESCE(rp.allowed_olt_ids, '{}') AS allowed_olt_ids, rp.share_mode
    FROM users u JOIN reseller_profiles rp ON rp.user_id = u.id
    WHERE u.id = ${id} AND u.role IN ('reseller', 'sub_reseller', 'retailer')`;
  if (!cur) throw new HTTPException(404, { message: "Reseller not found" });
  const parentId = cur.parent_user_id;
  const ownMikrotik = b.hasOwnMikrotik ?? cur.has_own_mikrotik;

  /* 1. POP and zone */
  if (isNew || b.popId !== undefined || b.zoneId !== undefined) {
    const parentPlace = parentId ? await resellerPlace(tx, parentId) : null;
    const place = await resolvePlace(tx, { role: cur.role, parentId, popId: b.popId ?? null, zoneId: b.zoneId ?? null });
    // Below a reseller the POP is read from that reseller, so it follows when the reseller moves.
    await tx`UPDATE reseller_profiles SET pop_id = ${parentPlace ? null : place.popId}, zone_id = ${place.zoneId} WHERE user_id = ${id}`;
    if (!isNew) {
      await tx`
        UPDATE reseller_profiles rp SET zone_id = NULL
        FROM users u WHERE u.id = rp.user_id AND u.parent_user_id = ${id}
          AND rp.zone_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM zones z WHERE z.id = rp.zone_id AND z.pop_id = ${place.popId})`;
      // The trigger on clients puts them in the new place.
      await tx`UPDATE clients SET pop_id = pop_id WHERE reseller_id = ${id} OR sub_reseller_id = ${id}`;
    }
  }

  /* 2. MikroTiks, packages and rates */
  if (ownMikrotik) {
    if ((b.shareMode ?? cur.share_mode) === "package") {
      throw new CodedError(400, "share_mode_needs_packages", "A share per package needs packages of the merchant");
    }
    await tx`DELETE FROM reseller_packages WHERE reseller_id = ${id}`;
    await tx`UPDATE reseller_profiles SET allowed_router_id = NULL, allowed_package_ids = '{}' WHERE user_id = ${id}`;
  } else if (b.routerPackages) {
    await saveRouterPackages(tx, tenantId, id, parentId, b.routerPackages);
  } else if (b.allowedPackageIds !== undefined || b.allowedRouterId !== undefined) {
    // One MikroTik and a plain list, as the older screens send it.
    const routerId = b.allowedRouterId !== undefined ? b.allowedRouterId : cur.allowed_router_id;
    const ids = b.allowedPackageIds ?? cur.allowed_package_ids;
    const plain = { shareType: "fixed" as const, shareTaka: 0, sharePercent: 0 };
    await saveRouterPackages(tx, tenantId, id, parentId, ids.length ? [{ routerId, packages: ids.map((packageId) => ({ packageId, ...plain })) }] : [], false);
    if (!ids.length) await tx`UPDATE reseller_profiles SET allowed_router_id = ${routerId} WHERE user_id = ${id}`;
  }
  await tx`
    UPDATE reseller_profiles
    SET share_mode = COALESCE(${b.shareMode ?? null}, share_mode), share_percent = COALESCE(${b.sharePercent ?? null}, share_percent)
    WHERE user_id = ${id}`;

  /* 3. OLTs of the merchant it may look at */
  let oltIds = cur.allowed_olt_ids;
  if (b.allowedOltIds) {
    oltIds = await checkOlts(tx, id, parentId, b.allowedOltIds);
    await tx`UPDATE reseller_profiles SET allowed_olt_ids = ${oltIds}::uuid[] WHERE user_id = ${id}`;
  }

  /* 4. What it can and cannot do */
  const now = isNew ? null : abilitiesOf(cur.role, cur.permissions, cur.revoked_permissions);
  const on: Partial<Record<ResellerAbility, boolean>> = { ...(now ?? {}) };
  const older = { clientsEdit: b.permEdit, reports: b.permBillingReports };
  for (const [key, value] of [...Object.entries(older), ...Object.entries(b.abilities ?? {})]) {
    if (value !== undefined && (abilityKeys as string[]).includes(key)) on[key as ResellerAbility] = value;
  }
  on.ownMikrotik = ownMikrotik;
  on.oltView = ownMikrotik || oltIds.length > 0;
  on.oltAdd = ownMikrotik && (b.abilities?.oltAdd ?? b.permCanAddOlt ?? (now && cur.has_own_mikrotik ? now.oltAdd : true));
  await saveAbilities(tx, id, on);
}

async function saveAbilities(tx: Tx, id: string, on: Partial<Record<ResellerAbility, boolean>>): Promise<void> {
  const [u] = await tx<{ role: Role; parent_user_id: string | null; permissions: string[]; revoked_permissions: string[] }[]>`
    SELECT role, parent_user_id, permissions, revoked_permissions FROM users WHERE id = ${id}`;
  if (!u) return;
  const [p] = u.parent_user_id
    ? await tx<{ role: string; permissions: string[]; revoked_permissions: string[] }[]>`
        SELECT role, permissions, revoked_permissions FROM users WHERE id = ${u.parent_user_id}`
    : [];
  const { extra, revoked } = permissionsForAbilities(u.role, on, p ? permissionsFor(p.role, p.permissions, null, p.revoked_permissions) : null);
  const switched = new Set<string>(RESELLER_ABILITIES.flatMap((a) => a.perms as readonly string[]));
  const keep = (list: string[]) => list.filter((x) => !switched.has(x));
  await tx`
    UPDATE users SET permissions = ${[...keep(u.permissions), ...extra]}::text[],
                     revoked_permissions = ${[...keep(u.revoked_permissions), ...revoked]}::text[]
    WHERE id = ${id}`;
  const has = abilitiesOf(u.role, extra, revoked);
  await tx`
    UPDATE reseller_profiles
    SET perm_edit = ${has.clientsEdit}, perm_billing_reports = ${has.reports},
        perm_can_add_olt = ${has.oltAdd}, perm_mikrotik_add = ${has.ownMikrotik}
    WHERE user_id = ${id}`;
  // Nobody below may keep what this level lost.
  const below = await tx<{ id: string; role: string; permissions: string[]; revoked_permissions: string[] }[]>`
    SELECT id, role, permissions, revoked_permissions FROM users
    WHERE parent_user_id = ${id} AND role IN ('sub_reseller', 'retailer')`;
  for (const c of below) await saveAbilities(tx, c.id, abilitiesOf(c.role, c.permissions, c.revoked_permissions));
}

/** The merchant's OLTs a reseller may look at: those behind its permitted MikroTiks, or not tied to a MikroTik. */
export async function checkOlts(tx: Tx, resellerId: string | null, parentId: string | null, oltIds: string[]): Promise<string[]> {
  if (!oltIds.length) return [];
  const rows = await tx<{ id: string }[]>`
    SELECT o.id FROM olts o
    WHERE o.id = ANY(${oltIds}::uuid[]) AND o.reseller_id IS NULL
      AND (${parentId}::uuid IS NULL OR o.id = ANY(COALESCE((SELECT allowed_olt_ids FROM reseller_profiles WHERE user_id = ${parentId}), '{}')))
      AND (o.router_id IS NULL
           OR NOT EXISTS (SELECT 1 FROM reseller_packages k WHERE k.reseller_id = ${resellerId} AND k.router_id IS NOT NULL)
           OR o.router_id IN (SELECT k.router_id FROM reseller_packages k WHERE k.reseller_id = ${resellerId}))`;
  if (rows.length !== new Set(oltIds).size) throw new CodedError(400, "olt_not_permitted", "A chosen OLT is not behind the permitted MikroTik");
  return rows.map((r) => r.id);
}

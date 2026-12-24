/**
 * Decision = Entitlement ∧ Permission ∧ Scope. One catalog shared by API, web and mobile.
 */
export const PERMISSIONS = [
  "dashboard.view",
  "clients.view",
  "branches.all", // open the clients of every branch, whichever branch one works in
  "clients.list", // List Access: without it only search by PPPoE / address / phone
  "clients.create",
  "clients.edit",
  "clients.edit.package_fee",
  "clients.edit.zone",
  "clients.edit.nid",
  "clients.edit.password",
  "clients.mac_bind",
  "clients.delete",
  "clients.password.reveal",
  "clients.session_clear",
  "clients.lock",
  "clients.block",
  "clients.remote_router",
  "packages.view",
  "packages.manage",
  "billing.view",
  "billing.collect",
  "billing.discount",
  "billing.invoice",
  "collection.view",
  "payments.unmatched.manage",
  "payment.reference_edit",
  "payment.refund",
  "mikrotik.view",
  "mikrotik.manage",
  "mikrotik.sync",
  "olt.view",
  "olt.manage",
  "olt.onu_control",
  "hotspot.view",
  "hotspot.manage",
  "resellers.view",
  "resellers.manage",
  "zones.manage", // a reseller's own zones, inside its POP
  "areas.manage", // a reseller's own areas, inside its POP or zone
  "reseller.csv_import_direct",
  "employees.view",
  "employees.manage",
  "tickets.view",
  "tickets.manage",
  "schedule.view",
  "schedule.manage",
  "sms.view",
  "sms.send",
  "sms.manage",
  "inventory.view",
  "inventory.manage",
  "assets.view",
  "assets.manage",
  "bandwidth.view",
  "reports.view",
  "accounts.view",
  "accounts.manage",
  "iplog.view",
  "activity.view",
  "vouchers.manage",
  "vouchers.unlock",
  "ai_assistant.use",
  "trash.view",
  "trash.restore",
  "trash.purge",
  "backup.view",
  "backup.create",
  "backup.restore", // Merchant only, never delegable
  "settings.view",
  "settings.manage",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** Never grantable to anyone but the Merchant owner. */
export const NON_DELEGABLE: ReadonlySet<Permission> = new Set<Permission>(["backup.restore", "settings.manage", "clients.block"]);

export type Role = "merchant" | "manager" | "collector" | "technician" | "support" | "reseller" | "sub_reseller" | "retailer";

const ALL = new Set<Permission>(PERMISSIONS);
const only = (...p: Permission[]) => new Set<Permission>(p);

/** Roles are editable presets, not hard rules. */
export const ROLE_PRESETS: Record<Role, ReadonlySet<Permission>> = {
  merchant: ALL,
  manager: new Set([...ALL].filter((p) => !NON_DELEGABLE.has(p) && !p.startsWith("backup.") && p !== "reseller.csv_import_direct" && p !== "ai_assistant.use" && p !== "branches.all" && p !== "zones.manage" && p !== "areas.manage")),
  collector: only("dashboard.view", "clients.view", "billing.collect", "collection.view"),
  technician: only("dashboard.view", "clients.view", "schedule.view", "schedule.manage", "mikrotik.view", "olt.view", "clients.session_clear", "clients.remote_router", "assets.view"),
  support: only("dashboard.view", "clients.view", "clients.list", "tickets.view", "tickets.manage", "sms.view", "vouchers.unlock", "clients.remote_router"),
  reseller: only("dashboard.view", "clients.view", "clients.list", "clients.create", "clients.edit", "clients.edit.package_fee", "clients.edit.zone", "clients.edit.nid", "clients.edit.password", "billing.view", "billing.collect", "collection.view", "packages.view", "resellers.view", "reports.view", "vouchers.unlock", "clients.lock", "clients.delete", "trash.view", "trash.restore", "zones.manage", "areas.manage"),
  sub_reseller: only("dashboard.view", "clients.view", "clients.list", "clients.create", "billing.view", "billing.collect", "collection.view", "packages.view", "vouchers.unlock", "clients.lock", "clients.delete", "trash.view", "trash.restore", "areas.manage"),
  retailer: only("dashboard.view", "clients.view", "billing.collect", "collection.view"),
};

/**
 * What a merchant switches on or off for one reseller. Each switch is a set of real permissions, so
 * "cannot" on the form means the server refuses it. `needs` marks what only works with own equipment.
 */
export const RESELLER_ABILITIES = [
  { key: "clientsAdd", group: "clients", perms: ["clients.create"] },
  { key: "clientsEdit", group: "clients", perms: ["clients.edit", "clients.edit.nid", "clients.edit.zone"] },
  { key: "clientsPackage", group: "clients", perms: ["clients.edit.package_fee"] },
  { key: "clientsPassword", group: "clients", perms: ["clients.edit.password"] },
  { key: "clientsReveal", group: "clients", perms: ["clients.password.reveal"] },
  { key: "clientsLock", group: "clients", perms: ["clients.lock"] },
  { key: "clientsSession", group: "clients", perms: ["clients.session_clear"] },
  { key: "clientsDelete", group: "clients", perms: ["clients.delete", "trash.view", "trash.restore"] },
  { key: "collect", group: "money", perms: ["billing.collect"] },
  { key: "discount", group: "money", perms: ["billing.discount"] },
  { key: "reports", group: "money", perms: ["reports.view"] },
  { key: "vouchers", group: "money", perms: ["vouchers.unlock"] },
  { key: "zones", group: "area", perms: ["zones.manage"], roles: ["reseller"] },
  { key: "areas", group: "area", perms: ["areas.manage"] },
  { key: "subResellers", group: "area", perms: ["resellers.view"], roles: ["reseller"] },
  { key: "ownMikrotik", group: "network", perms: ["mikrotik.view", "mikrotik.manage", "mikrotik.sync"], needs: "ownMikrotik" },
  { key: "oltView", group: "network", perms: ["olt.view"] },
  { key: "oltAdd", group: "network", perms: ["olt.manage", "olt.onu_control"], needs: "ownMikrotik" },
] as const satisfies readonly { key: string; group: string; perms: readonly Permission[]; roles?: readonly Role[]; needs?: "ownMikrotik" }[];
export type ResellerAbility = (typeof RESELLER_ABILITIES)[number]["key"];

/** Splits the switches into what is added to the role's preset and what is taken away from it. */
export function resellerPermissionChanges(role: Role, on: (key: ResellerAbility) => boolean): { extra: Permission[]; revoked: Permission[] } {
  const preset = ROLE_PRESETS[role];
  const extra: Permission[] = [];
  const revoked: Permission[] = [];
  for (const a of RESELLER_ABILITIES) {
    const enabled = (!("roles" in a) || (a.roles as readonly Role[]).includes(role)) && on(a.key);
    for (const p of a.perms) {
      if (enabled && !preset.has(p)) extra.push(p);
      if (!enabled && preset.has(p)) revoked.push(p);
    }
  }
  return { extra, revoked };
}

export interface Principal {
  /** permissions the user was directly granted (role preset + overrides) */
  granted: ReadonlySet<Permission>;
  /** features the tenant's plan unlocks, e.g. "feature.fiber_cut" */
  entitlements: ReadonlySet<string>;
}

/** Permissions that also require a vendor entitlement before they mean anything. */
export const REQUIRES_ENTITLEMENT: Partial<Record<Permission, string>> = {};

export function can(p: Principal, perm: Permission): boolean {
  const need = REQUIRES_ENTITLEMENT[perm];
  if (need && !p.entitlements.has(need)) return false;
  return p.granted.has(perm);
}

export function computeEffectivePermissions(
  role: string,
  extra: readonly string[] = [],
  roleDefaults?: readonly string[] | null,
  revoked: readonly string[] = [],
  validSet: ReadonlySet<string> = new Set<string>(PERMISSIONS),
): Set<Permission> {
  if (role === "merchant") return new Set<Permission>(PERMISSIONS);
  const base = roleDefaults ? new Set<Permission>(roleDefaults.filter((p): p is Permission => validSet.has(p))) : ROLE_PRESETS[role as Role] ?? new Set<Permission>();
  const out = new Set<Permission>(base);
  for (const p of extra) if (validSet.has(p) && !NON_DELEGABLE.has(p as Permission)) out.add(p as Permission);
  for (const p of revoked) out.delete(p as Permission);
  return out;
}

/**
 * Delegation down the reseller chain: effective(child) = granted(child) ∩ effective(parent).
 * Computed at evaluation time, so a parent downgrade cascades with no extra writes.
 */
export function effectivePermissions(granted: ReadonlySet<Permission>, parentEffective?: ReadonlySet<Permission>): Set<Permission> {
  const out = new Set<Permission>();
  for (const p of granted) {
    if (parentEffective && !parentEffective.has(p)) continue;
    out.add(p);
  }
  return out;
}

export function validateGrant(
  grantor: ReadonlySet<Permission>,
  requested: Iterable<Permission>,
): { ok: true } | { ok: false; denied: Permission[] } {
  const denied: Permission[] = [];
  for (const p of requested) if (NON_DELEGABLE.has(p) || !grantor.has(p)) denied.push(p);
  return denied.length ? { ok: false, denied } : { ok: true };
}

/** Numeric limits (free lines 1–5, extension days 1–3) can never exceed the parent's. */
export function clampLimit(requested: number, parentLimit: number, absoluteMax: number): number {
  return Math.max(0, Math.min(requested, parentLimit, absoluteMax));
}
export const RESELLER_LIMITS = { freeLinesMax: 5, extendDaysMax: 3 } as const;

export function isResellerRole(role: string): boolean {
  return role === "reseller" || role === "sub_reseller" || role === "retailer";
}

/**
 * List Access: without clients.list a user may only run a search query, with a minimum length
 * and a capped result count — they cannot browse or count the client list.
 */
export const SEARCH_ONLY = { minQueryLength: 3, maxResults: 10 } as const;
export function clientQueryPolicy(p: Principal, q: string | undefined):
  | { allowed: true; mode: "list" | "search"; limit: number }
  | { allowed: false; reason: "no_access" | "query_too_short" } {
  if (can(p, "clients.list")) return { allowed: true, mode: q ? "search" : "list", limit: 10_000 };
  if (!can(p, "clients.view")) return { allowed: false, reason: "no_access" };
  if (!q || q.trim().length < SEARCH_ONLY.minQueryLength) return { allowed: false, reason: "query_too_short" };
  return { allowed: true, mode: "search", limit: SEARCH_ONLY.maxResults };
}

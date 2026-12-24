import { computeEffectivePermissions, isResellerRole, PERMISSIONS, type Permission } from "@isp/authz";
import { sha256Hex } from "@isp/crypto";
import type { Tx } from "@isp/db";
import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { AppEnv, AuthUser } from "./context.js";
import { CodedError } from "./lib/errors.js";

const VALID = new Set<string>(PERMISSIONS);

/** Effective permissions = (role defaults ∪ explicit grants) \ revocations (unknown/non-delegable dropped). */
export function permissionsFor(
  role: string,
  extra: string[],
  roleDefaults?: string[] | null,
  revoked: string[] = [],
): Set<Permission> {
  return computeEffectivePermissions(role, extra, roleDefaults, revoked, VALID);
}

export const SESSION_COOKIE = "sid";
/** Platform (super admin) session. Sent only to /v1/platform. */
export const ADMIN_COOKIE = "psid";

export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header("authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7) : getCookie(c, SESSION_COOKIE);
  if (!token) throw new HTTPException(401, { message: "unauthenticated" });
  const { sql } = c.get("deps");
  const [row] = await sql<{
    user_id: string;
    tenant_id: string;
    branch_id: string | null;
    parent_user_id: string | null;
    name: string;
    role: string;
    permissions: string[];
    revoked_permissions?: string[];
    role_permissions?: string[] | null;
    support_admin_id: string | null;
    read_only: boolean;
    plan_code: string;
    plan_name: string;
    features: string[];
  }[]>`
    SELECT * FROM auth_session(${sha256Hex(token)})`;
  if (!row) throw new HTTPException(401, { message: "session expired" });
  if (row.support_admin_id) {
    const reading = c.req.method === "GET" || c.req.method === "HEAD";
    if (row.read_only && !reading && !c.req.path.endsWith("/auth/logout")) {
      throw new CodedError(403, "read_only", "This support session can only look, not change");
    }
    // These would outlive the support session or take the account over.
    if (!reading && /\/(impersonate|change-password)$/.test(c.req.path)) {
      throw new CodedError(403, "support_session", "Not available in a support session");
    }
  }
  c.set("user", {
    userId: row.user_id,
    tenantId: row.tenant_id,
    branchId: row.branch_id,
    parentUserId: row.parent_user_id,
    name: row.name,
    role: row.role,
    permissions: permissionsFor(row.role, row.permissions, row.role_permissions, row.revoked_permissions ?? []),
    entitlements: { planCode: row.plan_code, planName: row.plan_name, features: new Set(row.features) },
    support: row.support_admin_id ? { adminId: row.support_admin_id, readOnly: row.read_only } : undefined,
  });
  await next();
});

/**
 * Branch isolation:
 * - Resellers NEVER see the Branch concept at all.
 * - Employees/Merchants assigned to a branch are scoped to that branchId.
 */
export function getBranchScope(user: AuthUser): string | null {
  if (isResellerRole(user.role)) return null;
  return user.branchId;
}

/** The merchant opens a client of any branch from any branch. An employee needs the permission for it. */
export function reachesAllBranches(user: AuthUser): boolean {
  return user.role === "merchant" || (!isResellerRole(user.role) && user.permissions.has("branches.all"));
}

export function sanitizeForReseller<T extends Record<string, unknown>>(user: AuthUser, row: T): T {
  if (!isResellerRole(user.role)) return row;
  const copy = { ...row };
  delete copy["branchId"];
  delete copy["branch_id"];
  delete copy["branchName"];
  delete copy["branch_name"];
  return copy;
}

export function normalizeSearchQuery(raw: string | undefined): {
  q: string | null;
  like: string | null;
  phoneDigits: string | null;
  allowPhoneSubstr: boolean;
} {
  if (!raw) return { q: null, like: null, phoneDigits: null, allowPhoneSubstr: false };
  const bnDigits = "০১২৩৪৫৬৭৮৯";
  const latin = raw.trim().replace(/[০-৯]/g, (ch) => String(bnDigits.indexOf(ch)));
  if (!latin) return { q: null, like: null, phoneDigits: null, allowPhoneSubstr: false };
  const digits = latin.replace(/[^0-9]/g, "");
  return {
    q: latin,
    like: `%${latin}%`,
    phoneDigits: digits.length > 0 ? digits : null,
    allowPhoneSubstr: digits.length >= 7,
  };
}

/**
 * Returns the owner user IDs this caller may access when querying clients:
 * - merchant / employee -> null (unrestricted by reseller owner)
 * - reseller -> [self, ...direct sub_resellers/retailers]
 * - sub_reseller / retailer -> [self] ONLY
 */
export async function getResellerScopeIds(tx: Tx, user: AuthUser): Promise<{ ownerIds: string[] | null; subOnly: boolean }> {
  if (!isResellerRole(user.role)) return { ownerIds: null, subOnly: false };
  if (user.role === "sub_reseller" || user.role === "retailer") {
    return { ownerIds: [user.userId], subOnly: true };
  }
  const kids = await tx<{ id: string }[]>`
    SELECT id FROM users WHERE tenant_id = ${user.tenantId} AND parent_user_id = ${user.userId}`;
  return { ownerIds: [user.userId, ...kids.map((k) => k.id)], subOnly: false };
}

/** Enforce client owner (reseller/sub-reseller), employee specific_clients_only, and branch scope on any single-client route. */
export async function assertClientInScope(tx: Tx, user: AuthUser, clientId: string): Promise<void> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId)) {
    throw new HTTPException(404, { message: "client not found" });
  }
  const [cl] = await tx<{
    id: string;
    branch_id: string | null;
    reseller_id: string | null;
    sub_reseller_id: string | null;
  }[]>`
    SELECT id, branch_id, reseller_id, sub_reseller_id
    FROM clients WHERE id = ${clientId} AND deleted_at IS NULL`;
  if (!cl) throw new HTTPException(404, { message: "client not found" });

  const branchScope = getBranchScope(user);
  if (branchScope && cl.branch_id !== branchScope && !reachesAllBranches(user)) {
    throw new HTTPException(403, { message: "Forbidden: client belongs to another branch" });
  }

  if (isResellerRole(user.role)) {
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    const set = new Set(ownerIds ?? []);
    const ok = subOnly
      ? (cl.sub_reseller_id !== null ? set.has(cl.sub_reseller_id) : (cl.reseller_id !== null && set.has(cl.reseller_id)))
      : ((cl.reseller_id !== null && set.has(cl.reseller_id)) || (cl.sub_reseller_id !== null && set.has(cl.sub_reseller_id)));
    if (!ok) {
      throw new HTTPException(403, { message: "Forbidden: client belongs to another owner" });
    }
    return;
  }

  if (user.role !== "merchant") {
    const [emp] = await tx<{ specific_clients_only: boolean }[]>`
      SELECT specific_clients_only FROM users WHERE id = ${user.userId}`;
    if (emp?.specific_clients_only) {
      const [assigned] = await tx`SELECT 1 FROM employee_clients WHERE user_id = ${user.userId} AND client_id = ${clientId}`;
      if (!assigned) throw new HTTPException(404, { message: "client not found" });
    }
  }
}

export const requirePermission = (perm: Permission) =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (!c.get("user").permissions.has(perm)) throw new HTTPException(403, { message: `missing permission ${perm}` });
    await next();
  });

export const requireAnyPermission = (...perms: Permission[]) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const userPerms = c.get("user").permissions;
    if (!perms.some((p) => userPerms.has(p))) {
      throw new HTTPException(403, { message: `missing one of permissions ${perms.join(", ")}` });
    }
    await next();
  });

export function isAllowedWebOrigin(origin: string, configuredOrigin: string): boolean {
  if (origin === configuredOrigin) return true;
  try {
    const o = new URL(origin);
    const w = new URL(configuredOrigin);
    const loop = new Set(["localhost", "127.0.0.1"]);
    return o.protocol === w.protocol && o.port === w.port && loop.has(o.hostname) && loop.has(w.hostname);
  } catch {
    return false;
  }
}

/** Mutations from a browser must come from our web origin (CSRF defence with SameSite cookies). */
export const csrfOriginCheck = createMiddleware<AppEnv>(async (c, next) => {
  const m = c.req.method;
  // Router pages opened through the tunnel run in a sandbox, so their forms send "Origin: null".
  // Those requests are authorised by the secret in the address, never by a cookie.
  if (c.req.path.startsWith("/v1/public/remote-tunnel/proxy/")) return next();
  if (m !== "GET" && m !== "HEAD" && m !== "OPTIONS" && !c.req.header("authorization")) {
    const origin = c.req.header("origin");
    if (origin && !isAllowedWebOrigin(origin, c.get("deps").webOrigin)) {
      throw new HTTPException(403, { message: "bad origin" });
    }
  }
  await next();
});

import { isResellerRole, PERMISSIONS, ROLE_PRESETS, type Permission, type Role } from "@isp/authz";
import { sha256Hex } from "@isp/crypto";
import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { AppEnv, AuthUser } from "./context.js";

const VALID = new Set<string>(PERMISSIONS);

/** Effective permissions = role preset ∪ explicit grants (unknown strings dropped). */
export function permissionsFor(role: string, extra: string[]): Set<Permission> {
  const base = ROLE_PRESETS[role as Role] ?? new Set<Permission>();
  const out = new Set<Permission>(base);
  for (const p of extra) if (VALID.has(p)) out.add(p as Permission);
  return out;
}

export const SESSION_COOKIE = "sid";

export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header("authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7) : getCookie(c, SESSION_COOKIE);
  if (!token) throw new HTTPException(401, { message: "unauthenticated" });
  const { sql } = c.get("deps");
  const [row] = await sql<{
    user_id: string; tenant_id: string; branch_id: string | null; parent_user_id: string | null;
    name: string; role: string; permissions: string[];
  }[]>`
    SELECT * FROM auth_session(${sha256Hex(token)})`;
  if (!row) throw new HTTPException(401, { message: "session expired" });
  c.set("user", {
    userId: row.user_id,
    tenantId: row.tenant_id,
    branchId: row.branch_id,
    parentUserId: row.parent_user_id,
    name: row.name,
    role: row.role,
    permissions: permissionsFor(row.role, row.permissions),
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

export function sanitizeForReseller<T extends Record<string, unknown>>(user: AuthUser, row: T): T {
  if (!isResellerRole(user.role)) return row;
  const copy = { ...row };
  delete copy["branchId"];
  delete copy["branch_id"];
  delete copy["branchName"];
  delete copy["branch_name"];
  return copy;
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

/** Mutations from a browser must come from our web origin (CSRF defence with SameSite cookies). */
export const csrfOriginCheck = createMiddleware<AppEnv>(async (c, next) => {
  const m = c.req.method;
  if (m !== "GET" && m !== "HEAD" && m !== "OPTIONS" && !c.req.header("authorization")) {
    const origin = c.req.header("origin");
    if (origin && origin !== c.get("deps").webOrigin) throw new HTTPException(403, { message: "bad origin" });
  }
  await next();
});

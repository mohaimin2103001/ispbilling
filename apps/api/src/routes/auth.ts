import { isResellerRole } from "@isp/authz";
import {
  hashPassword,
  newSessionToken,
  sha256Hex,
  verifyPassword,
} from "@isp/crypto";
import { appendActivity, tenantTx } from "@isp/db";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { permissionsFor, requireAuth, SESSION_COOKIE } from "../middleware.js";

const SESSION_DAYS = 7;
const REMEMBER_SESSION_DAYS = 30;
// Constant-work dummy so unknown emails cost the same as wrong passwords (no user enumeration).
const DUMMY_HASH = "scrypt$AAAAAAAAAAAAAAAAAAAAAA==$" + "A".repeat(86) + "==";

export const auth = new Hono<AppEnv>();

auth.get("/branding", async (c) => {
  const slug = c.req.query("slug") ?? null;
  const [row] = await c.get("deps").sql<{
    slug: string;
    company_name: string;
    logo_data_url: string | null;
    support_phone: string | null;
  }[]>`SELECT * FROM auth_tenant_branding(${slug})`;
  return c.json({
    slug: row?.slug ?? null,
    companyName: row?.company_name ?? "AutoNovaQ ISP Billing",
    logoDataUrl: row?.logo_data_url ?? null,
    supportPhone: row?.support_phone ?? null,
  });
});

auth.post(
  "/login",
  zValidator("json", z.object({
    email: z.string().trim().min(1).max(200),
    password: z.string().min(1).max(200),
    rememberMe: z.boolean().optional(),
    rememberDevice: z.boolean().optional(),
  })),
  async (c) => {
    const { sql, cookieDomain, secureCookies } = c.get("deps");
    const { email, password, rememberMe, rememberDevice } = c.req.valid("json");
    const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for") ?? "127.0.0.1";
    const ua = c.req.header("user-agent") ?? "unknown";

    const [u] = await sql<{
      id: string;
      tenant_id: string;
      name: string;
      role: string;
      permissions: string[];
      revoked_permissions?: string[];
      role_permissions?: string[] | null;
      password_hash: string;
    }[]>`
      SELECT * FROM auth_find_user(${email})`;

    if (u) {
      const [lock] = await sql<{ failed_login_count: number; locked_until: string | null; hard_locked: boolean }[]>`
        SELECT * FROM auth_get_lock_state(${u.id})`;
      if (lock?.hard_locked) {
        throw new HTTPException(423, {
          message: "Account locked after repeated failed attempts. Super Admin or Merchant must unlock it.",
        });
      }
      if (lock?.locked_until && new Date(lock.locked_until).getTime() > Date.now()) {
        const minsLeft = Math.max(1, Math.ceil((new Date(lock.locked_until).getTime() - Date.now()) / 60_000));
        throw new HTTPException(423, {
          message: `Too many wrong passwords. Account locked for ${minsLeft} minute(s).`,
        });
      }
    }

    const ok = await verifyPassword(password, u?.password_hash ?? DUMMY_HASH);
    // Never log the password; only the outcome and IP.
    await sql`INSERT INTO login_attempts (email, ip, ok) VALUES (${email}, ${ip}::inet, ${Boolean(u) && ok})`;
    if (!u || !ok) {
      if (u) {
        const [rec] = await sql<{
          failed_login_count: number;
          locked_until: string | null;
          hard_locked: boolean;
          soft_locked_now: boolean;
          hard_locked_now: boolean;
        }[]>`SELECT * FROM auth_record_login_failure(${u.id})`;
        if (rec?.hard_locked) {
          throw new HTTPException(423, {
            message: "Account permanently locked after repeated wrong passwords. Super Admin or Merchant must unlock it.",
          });
        }
        if (rec?.soft_locked_now) {
          throw new HTTPException(423, {
            message: "Too many wrong passwords. Locked for 15 minutes and Super Admin notified.",
          });
        }
      }
      throw new HTTPException(401, { message: "invalid email or password" });
    }

    await sql`SELECT auth_reset_login_failures(${u.id})`;

    const deviceKey = (c.req.header("x-device-id")?.trim() || `${ip}|${ua.slice(0, 120)}`);
    if (u.role === "merchant") {
      const [lim] = await sql<{ allowed: boolean; active_devices: number }[]>`
        SELECT * FROM auth_check_merchant_device_limit(${u.id}, ${deviceKey}, 5)`;
      if (lim && !lim.allowed) {
        throw new HTTPException(409, {
          message: `Maximum 5 active devices allowed on Merchant account (${lim.active_devices}/5 active). Sign out another session first.`,
        });
      }
    }

    // Point 28: Password-only login (no 2FA prompt gate)
    const { token, hash } = newSessionToken();
    const ttlDays = rememberMe || rememberDevice ? REMEMBER_SESSION_DAYS : SESSION_DAYS;
    const expires = new Date(Date.now() + ttlDays * 86_400_000);
    await tenantTx(sql, { tenantId: u.tenant_id, userId: u.id }, (tx) =>
      tx`INSERT INTO sessions (tenant_id, user_id, token_hash, expires_at, ip_address, user_agent, device_key)
         VALUES (${u.tenant_id}, ${u.id}, ${hash}, ${expires}, ${ip}, ${ua.slice(0, 120)}, ${deviceKey})`);

    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: secureCookies,
      sameSite: "Lax",
      path: "/",
      expires,
      ...(cookieDomain ? { domain: cookieDomain } : {}),
    });
    return c.json({
      token, // for mobile apps; browsers use the HttpOnly cookie
      user: {
        id: u.id,
        name: u.name,
        role: u.role,
        permissions: [...permissionsFor(u.role, u.permissions, u.role_permissions, u.revoked_permissions ?? [])],
      },
    });
  },
);

auth.get("/me", requireAuth, async (c) => {
  const u = c.get("user");
  const [prefs] = await tenantTx(c.get("deps").sql, u, (tx) => tx<{
    lang: string;
    theme: string;
    max_discount_paisa: string;
    max_extend_days: number;
    home_branch_id: string | null;
    managed_branch_id: string | null;
    specific_clients_only: boolean;
    partial_due_cap_paisa: string;
    max_branches: number | null;
    client_limit: number;
  }[]>`
    SELECT u.lang, u.theme, u.max_discount_paisa, u.max_extend_days,
           u.home_branch_id, u.managed_branch_id, u.specific_clients_only,
           t.partial_due_cap_paisa, t.max_branches,
           COALESCE(mp.client_limit, 500) AS client_limit
    FROM users u
    JOIN tenants t ON t.id = u.tenant_id
    LEFT JOIN merchant_profiles mp ON mp.tenant_id = u.tenant_id
    WHERE u.id = ${u.userId}`);

  const rawToken = c.req.header("authorization")?.startsWith("Bearer ")
    ? c.req.header("authorization")!.slice(7)
    : getCookie(c, SESSION_COOKIE);
  let impersonatingFrom: { id: string; name: string } | null = null;
  if (rawToken) {
    const [imp] = await tenantTx(c.get("deps").sql, u, (tx) => tx<{ id: string; name: string }[]>`
      SELECT m.id, m.name
      FROM sessions s
      JOIN users m ON m.id = s.impersonator_user_id
      WHERE s.token_hash = ${sha256Hex(rawToken)} AND s.impersonator_user_id IS NOT NULL
      LIMIT 1`);
    if (imp) impersonatingFrom = imp;
  }

  return c.json({
    id: u.userId,
    tenantId: u.tenantId,
    ...(isResellerRole(u.role) ? {} : {
      branchId: u.branchId,
      homeBranchId: prefs?.home_branch_id ?? u.branchId,
      managedBranchId: prefs?.managed_branch_id ?? null,
    }),
    name: u.name,
    role: u.role,
    lang: prefs?.lang ?? "bn",
    theme: prefs?.theme ?? "light",
    maxDiscountPaisa: Number(prefs?.max_discount_paisa ?? 0),
    maxExtendDays: Math.min(3, Number(prefs?.max_extend_days ?? 3)),
    specificClientsOnly: Boolean(prefs?.specific_clients_only),
    partialDueCapPaisa: Number(prefs?.partial_due_cap_paisa ?? 20000),
    clientLimit: Number(prefs?.client_limit ?? 500),
    maxBranches: prefs?.max_branches ?? null,
    impersonatingFrom,
    permissions: [...u.permissions],
  });
});

auth.post("/stop-impersonate", requireAuth, async (c) => {
  const { sql } = c.get("deps");
  const u = c.get("user");
  const rawToken = c.req.header("authorization")?.startsWith("Bearer ")
    ? c.req.header("authorization")!.slice(7)
    : getCookie(c, SESSION_COOKIE);
  if (!rawToken) throw new HTTPException(401, { message: "no active session" });
  const curHash = sha256Hex(rawToken);
  const restored = await tenantTx(sql, u, async (tx) => {
    const [sess] = await tx<{ impersonator_user_id: string | null }[]>`
      SELECT impersonator_user_id FROM sessions WHERE token_hash = ${curHash} FOR UPDATE`;
    if (!sess?.impersonator_user_id) {
      throw new HTTPException(400, { message: "not currently impersonating a reseller" });
    }
    const merchantId = sess.impersonator_user_id;
    const [m] = await tx<{ id: string; name: string; active: boolean }[]>`
      SELECT id, name, active FROM users WHERE id = ${merchantId}`;
    if (!m || !m.active) throw new HTTPException(404, { message: "original merchant user not found" });

    await tx`DELETE FROM sessions WHERE token_hash = ${curHash}`;
    const { token, hash } = newSessionToken();
    const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000);
    await tx`
      INSERT INTO sessions (tenant_id, user_id, token_hash, expires_at, ip_address, user_agent)
      VALUES (${u.tenantId}, ${m.id}, ${hash}, ${expires}, '127.0.0.1'::inet, 'impersonation_restored')`;
    await appendActivity(tx, u.tenantId, {
      actorId: m.id,
      action: "reseller.impersonate_ended",
      entity: "user",
      entityId: u.userId,
      diff: { resellerName: u.name },
    });
    return { token, expires, merchant: m };
  });

  setCookie(c, SESSION_COOKIE, restored.token, {
    httpOnly: true,
    secure: c.get("deps").secureCookies ?? false,
    sameSite: "Lax",
    path: "/",
    expires: restored.expires,
  });
  return c.json({ ok: true, user: restored.merchant });
});

auth.patch(
  "/preferences",
  requireAuth,
  zValidator("json", z.object({
    lang: z.enum(["bn", "en"]).optional(),
    theme: z.enum(["dark", "light"]).optional(),
  })),
  async (c) => {
    const u = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, u, (tx) => tx`
      UPDATE users
      SET lang = COALESCE(${b.lang ?? null}, lang),
          theme = COALESCE(${b.theme ?? null}, theme)
      WHERE id = ${u.userId}`);
    return c.json({ ok: true });
  },
);

auth.post("/logout", requireAuth, async (c) => {
  const { sql } = c.get("deps");
  const user = c.get("user");
  const token = c.req.header("authorization")?.slice(7) ?? c.req.header("cookie")?.match(/sid=([^;]+)/)?.[1];
  if (token) {
    await tenantTx(sql, user, (tx) => tx`DELETE FROM sessions WHERE token_hash = ${sha256Hex(decodeURIComponent(token))}`);
  }
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

/* ───────── Active Sessions & Login History (2FA removed per spec) ───────── */

auth.get("/sessions", requireAuth, async (c) => {
  const u = c.get("user");
  const token = c.req.header("authorization")?.slice(7) ?? getCookie(c, SESSION_COOKIE) ?? "";
  const curHash = token ? sha256Hex(token) : "";
  const items = await tenantTx(c.get("deps").sql, u, (tx) => tx`
    SELECT id, ip_address AS "ipAddress", user_agent AS "userAgent",
           created_at AS "createdAt", expires_at AS "expiresAt",
           (token_hash = ${curHash}) AS "isCurrent"
    FROM sessions
    WHERE user_id = ${u.userId} AND expires_at > now()
    ORDER BY created_at DESC`);
  return c.json({ items });
});

auth.delete("/sessions/:id", requireAuth, async (c) => {
  const u = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, u, (tx) => tx`
    DELETE FROM sessions WHERE id = ${id} AND user_id = ${u.userId}`);
  return c.json({ ok: true });
});

auth.get("/login-history", requireAuth, async (c) => {
  const u = c.get("user");
  const { sql } = c.get("deps");
  const [usr] = await tenantTx(sql, u, (tx) => tx<{ email: string }[]>`SELECT email FROM users WHERE id = ${u.userId}`);
  const items = usr
    ? await sql<{ id: number; ip: string; ok: boolean; at: string }[]>`
        SELECT id, ip, ok, at FROM auth_login_history(${usr.email})`
    : [];
  return c.json({ items });
});

auth.post(
  "/super/unlock-login",
  zValidator("json", z.object({ userId: z.string().uuid() })),
  async (c) => {
    const adminKey = process.env.SUPER_ADMIN_KEY || "dev-super-admin-key";
    if (c.req.header("x-super-admin-key") !== adminKey) {
      throw new HTTPException(403, { message: "Super Admin authorization required" });
    }
    const { userId } = c.req.valid("json");
    await c.get("deps").sql`SELECT auth_unlock_user(${userId})`;
    return c.json({ ok: true });
  },
);

auth.get("/super/notifications", async (c) => {
  const adminKey = process.env.SUPER_ADMIN_KEY || "dev-super-admin-key";
  if (c.req.header("x-super-admin-key") !== adminKey) {
    throw new HTTPException(403, { message: "Super Admin authorization required" });
  }
  const items = await c.get("deps").sql`
    SELECT id, tenant_id AS "tenantId", user_id AS "userId", kind, message, read_at AS "readAt", created_at AS "createdAt"
    FROM super_admin_notifications ORDER BY created_at DESC LIMIT 50`;
  return c.json({ items });
});

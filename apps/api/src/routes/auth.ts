import { isResellerRole } from "@isp/authz";
import { newSessionToken, sha256Hex, verifyPassword } from "@isp/crypto";
import { tenantTx } from "@isp/db";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { permissionsFor, requireAuth, SESSION_COOKIE } from "../middleware.js";

const SESSION_DAYS = 7;
// Constant-work dummy so unknown emails cost the same as wrong passwords (no user enumeration).
const DUMMY_HASH = "scrypt$AAAAAAAAAAAAAAAAAAAAAA==$" + "A".repeat(86) + "==";

export const auth = new Hono<AppEnv>();

auth.post(
  "/login",
  zValidator("json", z.object({ email: z.string().email(), password: z.string().min(1).max(200) })),
  async (c) => {
    const { sql, cookieDomain, secureCookies } = c.get("deps");
    const { email, password } = c.req.valid("json");
    const ip = c.req.header("cf-connecting-ip") ?? null;

    const [u] = await sql<{ id: string; tenant_id: string; name: string; role: string; permissions: string[]; password_hash: string }[]>`
      SELECT * FROM auth_find_user(${email})`;
    const ok = await verifyPassword(password, u?.password_hash ?? DUMMY_HASH);
    // Never log the password; only the outcome and IP.
    await sql`INSERT INTO login_attempts (email, ip, ok) VALUES (${email}, ${ip}, ${Boolean(u) && ok})`;
    if (!u || !ok) throw new HTTPException(401, { message: "invalid email or password" });

    const { token, hash } = newSessionToken();
    const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000);
    // Sessions are tenant rows (RLS), so write them inside the user's own tenant context.
    await tenantTx(sql, { tenantId: u.tenant_id, userId: u.id }, (tx) =>
      tx`INSERT INTO sessions (tenant_id, user_id, token_hash, expires_at) VALUES (${u.tenant_id}, ${u.id}, ${hash}, ${expires})`);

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
      user: { id: u.id, name: u.name, role: u.role, permissions: [...permissionsFor(u.role, u.permissions)] },
    });
  },
);

auth.get("/me", requireAuth, async (c) => {
  const u = c.get("user");
  const [prefs] = await tenantTx(c.get("deps").sql, u, (tx) => tx<{ lang: string; theme: string }[]>`
    SELECT lang, theme FROM users WHERE id = ${u.userId}`);
  return c.json({
    id: u.userId,
    tenantId: u.tenantId,
    ...(isResellerRole(u.role) ? {} : { branchId: u.branchId }),
    name: u.name,
    role: u.role,
    lang: prefs?.lang ?? "bn",
    theme: prefs?.theme ?? "dark",
    permissions: [...u.permissions],
  });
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

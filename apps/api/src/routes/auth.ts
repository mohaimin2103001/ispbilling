import { isResellerRole } from "@isp/authz";
import {
  buildTotpUri,
  decrypt,
  encrypt,
  generateBackupCodes,
  generateTotpSecret,
  hashPassword,
  newSessionToken,
  sha256Hex,
  verifyPassword,
  verifyTotp,
} from "@isp/crypto";
import { appendActivity, tenantTx } from "@isp/db";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { permissionsFor, requireAuth, SESSION_COOKIE } from "../middleware.js";
import { tenantDek } from "../secrets.js";

const SESSION_DAYS = 7;
// Constant-work dummy so unknown emails cost the same as wrong passwords (no user enumeration).
const DUMMY_HASH = "scrypt$AAAAAAAAAAAAAAAAAAAAAA==$" + "A".repeat(86) + "==";

export const auth = new Hono<AppEnv>();

auth.post(
  "/login",
  zValidator("json", z.object({
    email: z.string().email(),
    password: z.string().min(1).max(200),
    totpCode: z.string().optional(),
    backupCode: z.string().optional(),
    rememberDevice: z.boolean().optional(),
  })),
  async (c) => {
    const { sql, kek, cookieDomain, secureCookies } = c.get("deps");
    const { email, password, totpCode, backupCode, rememberDevice } = c.req.valid("json");
    const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for") ?? "127.0.0.1";
    const ua = c.req.header("user-agent") ?? "unknown";

    const [u] = await sql<{ id: string; tenant_id: string; name: string; role: string; permissions: string[]; password_hash: string }[]>`
      SELECT * FROM auth_find_user(${email})`;
    const ok = await verifyPassword(password, u?.password_hash ?? DUMMY_HASH);
    // Never log the password; only the outcome and IP.
    await sql`INSERT INTO login_attempts (email, ip, ok) VALUES (${email}, ${ip}::inet, ${Boolean(u) && ok})`;
    if (!u || !ok) throw new HTTPException(401, { message: "invalid email or password" });

    // Check 2FA if enabled
    const tdToken = getCookie(c, "tdid");
    await tenantTx(sql, { tenantId: u.tenant_id, userId: u.id }, async (tx) => {
      const [tfa] = await tx<{ enabled: boolean; totp_secret_enc: Buffer; backup_codes_hash: string[] }[]>`
        SELECT enabled, totp_secret_enc, backup_codes_hash FROM user_2fa WHERE user_id = ${u.id}`;
      if (tfa?.enabled) {
        let trusted = false;
        if (tdToken) {
          const [td] = await tx<{ id: string }[]>`
            SELECT id FROM trusted_devices WHERE user_id = ${u.id} AND token_hash = ${sha256Hex(tdToken)} AND expires_at > now()`;
          if (td) trusted = true;
        }
        if (!trusted) {
          if (!totpCode && !backupCode) {
            throw new HTTPException(401, { message: "2fa_required" });
          }
          const dek = await tenantDek(tx, u.tenant_id, kek);
          const secret = decrypt(tfa.totp_secret_enc, dek).toString("utf8");
          let valid2fa = totpCode ? verifyTotp(secret, totpCode) : false;
          if (!valid2fa && backupCode) {
            const h = sha256Hex(backupCode.trim().toUpperCase());
            if (tfa.backup_codes_hash.includes(h)) {
              valid2fa = true;
              const remaining = tfa.backup_codes_hash.filter((x) => x !== h);
              await tx`UPDATE user_2fa SET backup_codes_hash = ${remaining} WHERE user_id = ${u.id}`;
            }
          }
          if (!valid2fa) throw new HTTPException(401, { message: "invalid 2fa code" });

          if (rememberDevice) {
            const { token: tdRaw, hash: tdHash } = newSessionToken();
            const tdExp = new Date(Date.now() + 30 * 86_400_000);
            await tx`
              INSERT INTO trusted_devices (tenant_id, user_id, token_hash, device_label, expires_at)
              VALUES (${u.tenant_id}, ${u.id}, ${tdHash}, ${ua.slice(0, 80)}, ${tdExp})`;
            setCookie(c, "tdid", tdRaw, { httpOnly: true, secure: secureCookies, sameSite: "Lax", path: "/", expires: tdExp });
          }
        }
      }
    });

    const { token, hash } = newSessionToken();
    const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000);
    await tenantTx(sql, { tenantId: u.tenant_id, userId: u.id }, (tx) =>
      tx`INSERT INTO sessions (tenant_id, user_id, token_hash, expires_at, ip_address, user_agent)
         VALUES (${u.tenant_id}, ${u.id}, ${hash}, ${expires}, ${ip}, ${ua.slice(0, 120)})`);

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
  const [prefs] = await tenantTx(c.get("deps").sql, u, (tx) => tx<{ lang: string; theme: string; max_discount_paisa: string }[]>`
    SELECT lang, theme, max_discount_paisa FROM users WHERE id = ${u.userId}`);
  return c.json({
    id: u.userId,
    tenantId: u.tenantId,
    ...(isResellerRole(u.role) ? {} : { branchId: u.branchId }),
    name: u.name,
    role: u.role,
    lang: prefs?.lang ?? "bn",
    theme: prefs?.theme ?? "dark",
    maxDiscountPaisa: Number(prefs?.max_discount_paisa ?? 0),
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

/* ───────── 2FA, Active Sessions & Login History ───────── */
auth.post("/2fa/setup", requireAuth, async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const secret = generateTotpSecret();
  const backupCodes = generateBackupCodes(8);
  const backupHashes = backupCodes.map((code) => sha256Hex(code));

  await tenantTx(sql, u, async (tx) => {
    const dek = await tenantDek(tx, u.tenantId, kek);
    const enc = encrypt(secret, dek);
    await tx`
      INSERT INTO user_2fa (user_id, tenant_id, totp_secret_enc, enabled, backup_codes_hash)
      VALUES (${u.userId}, ${u.tenantId}, ${enc}, false, ${backupHashes})
      ON CONFLICT (user_id) DO UPDATE SET totp_secret_enc = EXCLUDED.totp_secret_enc, enabled = false, backup_codes_hash = EXCLUDED.backup_codes_hash`;
  });

  return c.json({
    secret,
    otpauthUri: buildTotpUri(secret, u.name),
    backupCodes,
  });
});

auth.post(
  "/2fa/enable",
  requireAuth,
  zValidator("json", z.object({ code: z.string().trim().min(6).max(6) })),
  async (c) => {
    const u = c.get("user");
    const { code } = c.req.valid("json");
    const { sql, kek } = c.get("deps");
    await tenantTx(sql, u, async (tx) => {
      const [row] = await tx<{ totp_secret_enc: Buffer }[]>`SELECT totp_secret_enc FROM user_2fa WHERE user_id = ${u.userId}`;
      if (!row) throw new HTTPException(400, { message: "2fa not set up" });
      const dek = await tenantDek(tx, u.tenantId, kek);
      const secret = decrypt(row.totp_secret_enc, dek).toString("utf8");
      if (!verifyTotp(secret, code)) throw new HTTPException(400, { message: "invalid 2fa code" });
      await tx`UPDATE user_2fa SET enabled = true WHERE user_id = ${u.userId}`;
      await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "auth.2fa_enabled", entity: "user", entityId: u.userId });
    });
    return c.json({ ok: true, enabled: true });
  },
);

auth.post(
  "/2fa/disable",
  requireAuth,
  zValidator("json", z.object({ password: z.string().min(1), code: z.string().trim().min(6).max(6) })),
  async (c) => {
    const u = c.get("user");
    const { password, code } = c.req.valid("json");
    const { sql, kek } = c.get("deps");
    await tenantTx(sql, u, async (tx) => {
      const [usr] = await tx<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE id = ${u.userId}`;
      if (!usr || !(await verifyPassword(password, usr.password_hash))) {
        throw new HTTPException(403, { message: "invalid password" });
      }
      const [row] = await tx<{ totp_secret_enc: Buffer; enabled: boolean }[]>`
        SELECT totp_secret_enc, enabled FROM user_2fa WHERE user_id = ${u.userId}`;
      if (!row?.enabled) throw new HTTPException(400, { message: "2fa is not enabled" });
      const dek = await tenantDek(tx, u.tenantId, kek);
      const secret = decrypt(row.totp_secret_enc, dek).toString("utf8");
      if (!verifyTotp(secret, code)) throw new HTTPException(400, { message: "invalid 2fa code" });
      await tx`UPDATE user_2fa SET enabled = false WHERE user_id = ${u.userId}`;
      await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "auth.2fa_disabled", entity: "user", entityId: u.userId });
    });
    return c.json({ ok: true, enabled: false });
  },
);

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
    ? await sql`
        SELECT id, ip::text AS ip, ok, at
        FROM login_attempts WHERE email = ${usr.email}
        ORDER BY at DESC LIMIT 30`
    : [];
  return c.json({ items });
});

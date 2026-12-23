import { hashPassword, newSessionToken, sha256Hex } from "@isp/crypto";
import { appendActivity, createTenantWithOwner, listPlans } from "@isp/db";
import { isValidSlug, normalizeBdMobile, slugFromName } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { CodedError } from "../lib/errors.js";
import { rateLimit } from "../lib/rate-limit.js";
import { insertSession, setSessionCookie } from "../lib/session.js";

/** Public product pages: prices, sign-up and password reset. */
export const publicSaas = new Hono<AppEnv>();

export const RESET_LINK_MS = 60 * 60_000;

export function platformDb(c: Context<AppEnv>) {
  const { platformSql } = c.get("deps");
  if (!platformSql) throw new CodedError(503, "not_set_up", "This service is not set up yet");
  return platformSql;
}

const fail = (status: 400 | 403 | 409, code: string, message: string) => new CodedError(status, code, message);

publicSaas.get("/plans", async (c) => {
  const { sql } = c.get("deps");
  const [plans, [s]] = await Promise.all([
    listPlans(sql, true),
    sql<{ signup_open: boolean; trial_days: number; trial_capacity: number; support_phone: string | null; support_whatsapp: string | null; support_email: string | null }[]>`
      SELECT signup_open, trial_days, trial_capacity, support_phone, support_whatsapp, support_email FROM platform_settings`,
  ]);
  c.header("cache-control", "public, max-age=60");
  return c.json({
    plans: plans.map(({ isPublic: _p, sort: _s, ...p }) => p),
    signupOpen: Boolean(s?.signup_open) && Boolean(c.get("deps").platformSql),
    trialDays: s?.trial_days ?? 30,
    trialCapacity: s?.trial_capacity ?? 500,
    support: { phone: s?.support_phone ?? null, whatsapp: s?.support_whatsapp ?? null, email: s?.support_email ?? null },
  });
});

publicSaas.get("/slug-check", rateLimit("slug-check", 60, 60_000), async (c) => {
  const slug = (c.req.query("slug") ?? "").trim().toLowerCase();
  if (!isValidSlug(slug)) return c.json({ ok: false, reason: "invalid" });
  const [hit] = await platformDb(c)`SELECT 1 FROM tenants WHERE slug = ${slug}`;
  return c.json({ ok: !hit, reason: hit ? "taken" : null });
});

const Signup = z.object({
  companyName: z.string().trim().min(2).max(80),
  slug: z.string().trim().toLowerCase().max(32).optional(),
  ownerName: z.string().trim().min(2).max(80),
  email: z.email().max(200).transform((s) => s.toLowerCase()),
  phone: z.string().trim().max(20),
  password: z.string().min(10).max(200),
  district: z.string().trim().max(60).optional(),
  acceptTerms: z.literal(true),
  /** Hidden on the form. People leave it empty; bots fill it in. */
  website: z.string().max(200).optional(),
});

publicSaas.post("/signup", rateLimit("signup", 10, 60 * 60_000), zValidator("json", Signup), async (c) => {
  const sql = platformDb(c);
  const b = c.req.valid("json");
  if (b.website) throw fail(400, "invalid", "Sign-up could not be completed");
  const [s] = await sql<{ signup_open: boolean; trial_days: number; trial_capacity: number }[]>`
    SELECT signup_open, trial_days, trial_capacity FROM platform_settings`;
  if (!s?.signup_open) throw fail(403, "signup_closed", "New sign-ups are closed at the moment");

  const phone = normalizeBdMobile(b.phone);
  if (!phone) throw fail(400, "phone_invalid", "Enter a Bangladeshi mobile number, for example 01712345678");
  if (b.password.toLowerCase().includes(b.email.split("@")[0]!) || /^(.)\1+$/.test(b.password)) {
    throw fail(400, "password_weak", "Choose a password that does not contain your email");
  }
  const [used] = await sql<{ email: boolean; phone: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM users WHERE email = ${b.email} OR username = ${b.email}) AS email,
           EXISTS (SELECT 1 FROM tenants WHERE contact_phone = ${phone} AND signup_source = 'signup') AS phone`;
  if (used!.email) throw fail(409, "email_taken", "An account with this email already exists");
  if (used!.phone) throw fail(409, "phone_taken", "This mobile number already has an account");

  // The person's own choice must be free; a name we made up may get a number.
  let slug = b.slug || "";
  if (slug) {
    if (!isValidSlug(slug)) throw fail(400, "slug_invalid", "Use 3 to 32 small letters, numbers or hyphens");
  } else {
    const base = slugFromName(b.companyName) || "isp";
    const taken = new Set((await sql<{ slug: string }[]>`SELECT slug::text FROM tenants WHERE slug::text LIKE ${`${base}%`}`).map((x) => x.slug));
    slug = isValidSlug(base) && !taken.has(base) ? base : "";
    for (let i = 2; !slug; i++) if (!taken.has(`${base}-${i}`)) slug = `${base}-${i}`;
  }

  try {
    const made = await createTenantWithOwner(sql, {
      slug,
      name: b.companyName,
      ownerEmail: b.email,
      ownerName: b.ownerName,
      ownerPassword: b.password,
      trialDays: s.trial_days,
      capacity: s.trial_capacity,
      phone,
      district: b.district ?? null,
      source: "signup",
    });
    const session = await insertSession(c, sql, { tenantId: made.tenantId, userId: made.ownerId, ttlMs: 7 * 86_400_000 });
    setSessionCookie(c, session.token, session.expires);
    return c.json({ ok: true, slug, token: session.token, trialDays: s.trial_days }, 201);
  } catch (e) {
    const pg = e as { code?: string; constraint_name?: string };
    if (pg.code === "23505") {
      throw pg.constraint_name?.includes("slug") ? fail(409, "slug_taken", "This address is already taken") : fail(409, "email_taken", "An account with this email already exists");
    }
    throw e;
  }
});

/** Always the same answer, so nobody can find out which emails have an account. */
publicSaas.post(
  "/forgot-password",
  rateLimit("forgot", 5, 15 * 60_000),
  zValidator("json", z.object({ email: z.string().trim().min(3).max(200) })),
  async (c) => {
    const sql = platformDb(c);
    const { mailer, webOrigin } = c.get("deps");
    const { email } = c.req.valid("json");
    const [u] = await sql<{ id: string; tenant_id: string; email: string; name: string }[]>`
      SELECT id, tenant_id, email, name FROM users WHERE (email = ${email} OR username = ${email}) AND active LIMIT 1`;
    if (u) {
      const work = async () => {
        if (mailer) {
          const token = await createResetToken(sql, u.id, null);
          await mailer.send({
            to: u.email,
            subject: "Reset your AutoNovaQ ISP password",
            text: `Hello ${u.name},\n\nOpen this link within one hour to set a new password:\n${webOrigin}/reset-password/?token=${token}\n\nIf you did not ask for this, ignore this email.`,
          });
        } else {
          await sql`
            INSERT INTO super_admin_notifications (tenant_id, user_id, kind, message)
            SELECT ${u.tenant_id}, ${u.id}, 'password_reset_request', ${`${u.name} (${u.email}) asked for a new password.`}
            WHERE NOT EXISTS (SELECT 1 FROM super_admin_notifications WHERE user_id = ${u.id} AND kind = 'password_reset_request' AND read_at IS NULL)`;
        }
      };
      // Not awaited: waiting for the mail service would reveal that the account exists.
      void work().catch((e) => console.error("password reset request failed", e));
    }
    return c.json({ ok: true, byEmail: Boolean(mailer) });
  },
);

export async function createResetToken(sql: ReturnType<typeof platformDb>, userId: string, adminId: string | null) {
  const { token, hash } = newSessionToken();
  await sql.begin(async (tx) => {
    // Only the newest link works.
    await tx`UPDATE password_reset_tokens SET used_at = now() WHERE user_id = ${userId} AND used_at IS NULL`;
    await tx`
      INSERT INTO password_reset_tokens (token_hash, user_id, created_by_admin, expires_at)
      VALUES (${hash}, ${userId}, ${adminId}, ${new Date(Date.now() + RESET_LINK_MS)})`;
  });
  return token;
}

publicSaas.post(
  "/reset-password",
  rateLimit("reset", 10, 15 * 60_000),
  zValidator("json", z.object({ token: z.string().min(20).max(200), password: z.string().min(10).max(200) })),
  async (c) => {
    const sql = platformDb(c);
    const { token, password } = c.req.valid("json");
    const hash = await hashPassword(password);
    await sql.begin(async (tx0) => {
      const tx = tx0 as unknown as typeof sql;
      const [t] = await tx<{ user_id: string }[]>`
        UPDATE password_reset_tokens SET used_at = now()
        WHERE token_hash = ${sha256Hex(token)} AND used_at IS NULL AND expires_at > now() RETURNING user_id`;
      if (!t) throw fail(400, "link_invalid", "This link is no longer valid. Ask for a new one.");
      const [u] = await tx<{ tenant_id: string }[]>`
        UPDATE users SET password_hash = ${hash}, failed_login_count = 0, locked_until = NULL, hard_locked = false, lock_reason = NULL
        WHERE id = ${t.user_id} RETURNING tenant_id`;
      await tx`DELETE FROM sessions WHERE user_id = ${t.user_id}`;
      await appendActivity(tx, u!.tenant_id, { actorId: t.user_id, action: "user.password_reset", entity: "user", entityId: t.user_id });
    });
    return c.json({ ok: true });
  },
);

import { hashPassword, newSessionToken, sha256Hex, verifyPassword } from "@isp/crypto";
import {
  appendActivity,
  approvePlatformPayment,
  createPlatformAdmin,
  createTenantWithOwner,
  listPlans,
  platformAudit,
  PlatformError,
  rejectPlatformPayment,
  topUpSmsWallet,
  type Sql,
  type Tx,
} from "@isp/db";
import { isValidSlug, normalizeBdMobile, PLAN_FEATURES, planMonthlyPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { AppEnv, PlatformRole } from "../context.js";
import { clientIp } from "../lib/client-ip.js";
import { CodedError } from "../lib/errors.js";
import { orderBy, pageSizeOf } from "../lib/lists.js";
import { rateLimit } from "../lib/rate-limit.js";
import { insertSession, setSessionCookie } from "../lib/session.js";
import { ADMIN_COOKIE } from "../middleware.js";
import { addMessagingRoutes } from "./platform-messaging.js";
import { createResetToken, platformDb } from "./public-saas.js";

/** Super admin console. Its own accounts, cookie, database role and audit log; merchants cannot reach it. */
export const platform = new Hono<AppEnv>();

const SESSION_MS = 12 * 60 * 60_000;
const DUMMY_HASH = "scrypt$AAAAAAAAAAAAAAAAAAAAAA==$" + "A".repeat(86) + "==";
const PAGE = 25;

type Ability = "merchants" | "billing" | "support" | "settings" | "team";
const ABILITIES: Record<PlatformRole, Ability[]> = {
  owner: ["merchants", "billing", "support", "settings", "team"],
  admin: ["merchants", "billing", "support", "settings"],
  billing: ["billing"],
  support: ["support"],
};

const can = (ability: Ability) =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (!ABILITIES[c.get("admin").role].includes(ability)) throw new CodedError(403, "not_allowed", "Your admin role cannot do this");
    await next();
  });

/** Run a change and write it to the audit log in the same transaction: no change without a record. */
async function change<T>(
  c: Context<AppEnv>,
  a: { action: string; tenantId?: string | null; target?: string | null; detail?: unknown },
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  try {
    return (await platformDb(c).begin(async (tx0) => {
      const tx = tx0 as unknown as Tx;
      const out = await fn(tx);
      await platformAudit(tx, { ...a, adminId: c.get("admin").adminId, ip: clientIp(c) });
      return out;
    })) as T;
  } catch (e) {
    if (e instanceof PlatformError) throw new CodedError(e.code === "not_found" ? 404 : e.code === "conflict" ? 409 : 400, e.code, e.message);
    throw e;
  }
}

const notFound = () => new CodedError(404, "not_found", "Not found");
const uuid = (c: Context, name = "id") => {
  const v = c.req.param(name) ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(v)) throw notFound();
  return v;
};
const sizeOf = (c: Context) => pageSizeOf(c.req.query("pageSize"), PAGE);
const pageOf = (c: Context) => Math.max(1, Math.min(10_000, Number(c.req.query("page")) || 1));

platform.use("*", async (c, next) => {
  const allow = c.get("deps").adminIpAllow;
  if (allow?.length && !allow.includes(clientIp(c))) throw notFound();
  c.header("cache-control", "no-store");
  await next();
});

/* ───────── Sign-in ───────── */

platform.post(
  "/login",
  rateLimit("platform-login", 20, 15 * 60_000),
  zValidator("json", z.object({ email: z.string().trim().min(3).max(200), password: z.string().min(1).max(200) })),
  async (c) => {
    const sql = platformDb(c);
    const { email, password } = c.req.valid("json");
    const [a] = await sql<{ id: string; name: string; role: PlatformRole; password_hash: string; locked_until: Date | null; must_change_password: boolean }[]>`
      SELECT id, name, role, password_hash, locked_until, must_change_password FROM platform_admins WHERE email = ${email} AND active`;
    const locked = a?.locked_until && a.locked_until > new Date();
    const ok = await verifyPassword(password, a?.password_hash ?? DUMMY_HASH);
    if (locked) throw new CodedError(423, "locked", "Too many wrong passwords. Try again in 15 minutes.");
    if (!a || !ok) {
      if (a) {
        await sql`
          UPDATE platform_admins
          SET failed_count = CASE WHEN failed_count >= 4 THEN 0 ELSE failed_count + 1 END,
              locked_until = CASE WHEN failed_count >= 4 THEN now() + interval '15 minutes' ELSE NULL END
          WHERE id = ${a.id}`;
        await platformAudit(sql, { adminId: a.id, action: "admin.login_failed", ip: clientIp(c) });
      }
      throw new CodedError(401, "bad_login", "Wrong email or password");
    }
    const { token, hash } = newSessionToken();
    const expires = new Date(Date.now() + SESSION_MS);
    await sql.begin(async (tx) => {
      await tx`UPDATE platform_admins SET failed_count = 0, locked_until = NULL, last_login_at = now() WHERE id = ${a.id}`;
      await tx`DELETE FROM platform_sessions WHERE expires_at < now()`;
      await tx`
        INSERT INTO platform_sessions (admin_id, token_hash, ip, user_agent, expires_at)
        VALUES (${a.id}, ${hash}, ${clientIp(c)}, ${(c.req.header("user-agent") ?? "").slice(0, 160)}, ${expires})`;
      await platformAudit(tx as unknown as Sql, { adminId: a.id, action: "admin.login", ip: clientIp(c) });
    });
    setCookie(c, ADMIN_COOKIE, token, {
      httpOnly: true,
      secure: c.get("deps").secureCookies,
      sameSite: "Strict",
      path: "/v1/platform",
      expires,
    });
    return c.json({ ok: true, name: a.name, role: a.role, mustChangePassword: a.must_change_password });
  },
);

platform.use("*", async (c, next) => {
  const token = getCookie(c, ADMIN_COOKIE);
  if (!token) throw new CodedError(401, "signed_out", "Sign in first");
  const [s] = await platformDb(c)<{ id: string; admin_id: string; email: string; name: string; role: PlatformRole; must_change_password: boolean }[]>`
    SELECT s.id, s.admin_id, a.email::text, a.name, a.role, a.must_change_password
    FROM platform_sessions s JOIN platform_admins a ON a.id = s.admin_id
    WHERE s.token_hash = ${sha256Hex(token)} AND s.expires_at > now() AND a.active`;
  if (!s) throw new CodedError(401, "signed_out", "Sign in first");
  c.set("admin", { adminId: s.admin_id, sessionId: s.id, email: s.email, name: s.name, role: s.role });
  // A password someone else chose opens nothing except the page to replace it.
  if (s.must_change_password && !/\/(me|logout|password)$/.test(c.req.path)) {
    throw new CodedError(403, "must_change_password", "Choose your own password first");
  }
  await next();
});

platform.get("/me", async (c) => {
  const a = c.get("admin");
  const [r] = await platformDb(c)<{ m: boolean }[]>`SELECT must_change_password AS m FROM platform_admins WHERE id = ${a.adminId}`;
  return c.json({ id: a.adminId, email: a.email, name: a.name, role: a.role, abilities: ABILITIES[a.role], mustChangePassword: Boolean(r?.m) });
});

platform.post("/logout", async (c) => {
  await platformDb(c)`DELETE FROM platform_sessions WHERE id = ${c.get("admin").sessionId}`;
  deleteCookie(c, ADMIN_COOKIE, { path: "/v1/platform" });
  return c.json({ ok: true });
});

platform.post("/password", zValidator("json", z.object({ current: z.string().min(1).max(200), next: z.string().min(12).max(200) })), async (c) => {
  const { adminId, sessionId } = c.get("admin");
  const b = c.req.valid("json");
  const [a] = await platformDb(c)<{ password_hash: string }[]>`SELECT password_hash FROM platform_admins WHERE id = ${adminId}`;
  if (!(await verifyPassword(b.current, a!.password_hash))) throw new CodedError(400, "bad_password", "The current password is wrong");
  if (b.current === b.next) throw new CodedError(400, "same_password", "Choose a different password");
  const hash = await hashPassword(b.next);
  await change(c, { action: "admin.password_changed" }, async (tx) => {
    await tx`UPDATE platform_admins SET password_hash = ${hash}, must_change_password = false WHERE id = ${adminId}`;
    await tx`DELETE FROM platform_sessions WHERE admin_id = ${adminId} AND id <> ${sessionId}`;
  });
  return c.json({ ok: true });
});

/* ───────── Overview ───────── */

platform.get("/overview", async (c) => {
  const sql = platformDb(c);
  const [plans, tenants, [totals], growth, collections, jobs, attention, notices] = await Promise.all([
    listPlans(sql),
    sql<{ id: string; name: string; state: string; chosen: string; capacity: number | null; ends_at: Date | null; expires: Date | null }[]>`
      SELECT t.id, t.name, e.state, e.chosen_plan_code AS chosen, t.plan_capacity AS capacity, e.ends_at, t.plan_expires_at AS expires
      FROM tenants t CROSS JOIN LATERAL tenant_entitlements(t.id) e`,
    sql<Record<string, string>[]>`
      SELECT (SELECT count(*) FROM clients WHERE deleted_at IS NULL) AS clients,
             (SELECT count(*) FROM clients WHERE deleted_at IS NULL AND is_online) AS online,
             (SELECT count(*) FROM users WHERE active) AS users,
             (SELECT count(*) FROM users WHERE active AND role IN ('reseller', 'sub_reseller', 'retailer')) AS resellers,
             (SELECT count(*) FROM routers) AS routers,
             (SELECT count(*) FROM routers WHERE poll_reachable = false) AS routers_down,
             (SELECT count(*) FROM olts) AS olts,
             (SELECT count(*) FROM olts WHERE status IN ('offline', 'failed')) AS olts_down,
             (SELECT COALESCE(sum(amount_paisa), 0) FROM platform_payments WHERE status = 'paid' AND paid_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka') AS revenue_month,
             (SELECT count(*) FROM platform_payments WHERE status = 'pending') AS pending_payments,
             (SELECT count(*) FROM platform_tickets WHERE status = 'open') AS open_tickets,
             (SELECT count(*) FROM outbox WHERE status = 'pending' AND next_retry_at < now() - interval '10 minutes') AS stuck_commands`,
    sql`
      SELECT to_char(d, 'YYYY-MM-DD') AS day,
             (SELECT count(*)::int FROM tenants WHERE (created_at AT TIME ZONE 'Asia/Dhaka')::date = d::date) AS merchants,
             (SELECT count(*)::int FROM clients WHERE deleted_at IS NULL AND (created_at AT TIME ZONE 'Asia/Dhaka')::date = d::date) AS clients
      FROM generate_series((now() AT TIME ZONE 'Asia/Dhaka')::date - 29, (now() AT TIME ZONE 'Asia/Dhaka')::date, interval '1 day') d ORDER BY d`,
    sql`
      SELECT to_char(d, 'YYYY-MM-DD') AS day,
             (SELECT COALESCE(sum(amount_paisa), 0)::float8 FROM payments
              WHERE NOT is_reversed AND NOT is_test AND received_at >= (d::date)::timestamp AT TIME ZONE 'Asia/Dhaka'
                AND received_at < (d::date + 1)::timestamp AT TIME ZONE 'Asia/Dhaka') AS "amountPaisa"
      FROM generate_series((now() AT TIME ZONE 'Asia/Dhaka')::date - 29, (now() AT TIME ZONE 'Asia/Dhaka')::date, interval '1 day') d ORDER BY d`,
    sql`SELECT name, at, detail FROM platform_heartbeats ORDER BY name`,
    sql`
      SELECT t.id, t.name, 'quiet' AS reason, max(a.created_at) AS at
      FROM tenants t LEFT JOIN activity_log a ON a.tenant_id = t.id
      WHERE t.status <> 'suspended' GROUP BY t.id
      HAVING COALESCE(max(a.created_at), t.created_at) < now() - interval '7 days' ORDER BY at NULLS FIRST LIMIT 8`,
    sql`
      SELECT n.id, n.kind, n.message, n.created_at AS "createdAt", n.user_id AS "userId", n.tenant_id AS "tenantId", t.name AS "tenantName"
      FROM super_admin_notifications n LEFT JOIN tenants t ON t.id = n.tenant_id
      WHERE n.read_at IS NULL ORDER BY n.created_at DESC LIMIT 20`,
  ]);
  const byCode = new Map(plans.map((p) => [p.code, p]));
  const byState: Record<string, number> = {};
  const byPlan: Record<string, number> = {};
  let mrr = 0;
  for (const t of tenants) {
    byState[t.state] = (byState[t.state] ?? 0) + 1;
    byPlan[t.chosen] = (byPlan[t.chosen] ?? 0) + 1;
    // Only merchants with a paid period count as income; older free-of-charge accounts do not.
    if ((t.state === "active" || t.state === "grace") && t.expires) mrr += planMonthlyPaisa(byCode.get(t.chosen)!, t.capacity) ?? 0;
  }
  const soon = Date.now() + 7 * 86_400_000;
  return c.json({
    merchants: { total: tenants.length, byState, byPlan },
    mrrPaisa: mrr,
    totals: Object.fromEntries(Object.entries(totals!).map(([k, v]) => [k.replace(/_(\w)/g, (_, x: string) => x.toUpperCase()), Number(v)])),
    growth,
    collections,
    ending: tenants
      .filter((t) => t.ends_at && ["trial", "active", "grace"].includes(t.state) && t.ends_at.getTime() < soon)
      .sort((a, b) => a.ends_at!.getTime() - b.ends_at!.getTime())
      .slice(0, 12)
      .map((t) => ({ id: t.id, name: t.name, state: t.state, endsAt: t.ends_at })),
    quiet: attention,
    notices,
    jobs,
  });
});

platform.post("/notices/:id/read", async (c) => {
  await platformDb(c)`UPDATE super_admin_notifications SET read_at = now() WHERE id = ${uuid(c)} AND read_at IS NULL`;
  return c.json({ ok: true });
});

/** One box for everything: merchant, staff, reseller or customer. */
platform.get("/search", async (c) => {
  const q = (c.req.query("q") ?? "").trim().slice(0, 80);
  if (q.length < 2) return c.json({ merchants: [], users: [], clients: [] });
  const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const sql = platformDb(c);
  const [merchants, users, clients] = await Promise.all([
    sql`SELECT id, name, slug::text, status FROM tenants WHERE name ILIKE ${like} OR slug::text ILIKE ${like} OR contact_phone ILIKE ${like} ORDER BY name LIMIT 8`,
    sql`SELECT u.id, u.name, u.email::text, u.role, u.tenant_id AS "tenantId", t.name AS "tenantName"
        FROM users u JOIN tenants t ON t.id = u.tenant_id
        WHERE u.name ILIKE ${like} OR u.email::text ILIKE ${like} OR u.username::text ILIKE ${like} OR u.phone ILIKE ${like} ORDER BY u.name LIMIT 12`,
    sql`SELECT c.id, c.name, c.code, c.pppoe_username::text AS "pppoeUsername", c.phone, c.tenant_id AS "tenantId", t.name AS "tenantName"
        FROM clients c JOIN tenants t ON t.id = c.tenant_id
        WHERE c.deleted_at IS NULL AND (c.name ILIKE ${like} OR c.pppoe_username::text ILIKE ${like} OR c.phone ILIKE ${like} OR c.code ILIKE ${like}) ORDER BY c.name LIMIT 12`,
  ]);
  return c.json({ merchants, users, clients });
});

/* ───────── Merchants ───────── */

const SORTS = { newest: "t.created_at DESC", name: "lower(t.name)", clients: "clients DESC, lower(t.name)", ending: "e.ends_at NULLS LAST" } as const;
const MERCHANT_SORT = {
  merchant: "lower(t.name)", state: "e.state", plan: "e.chosen_plan_code", clients: "clients",
  ends: "e.ends_at", active: '"lastActiveAt"', joined: "t.created_at",
};

platform.get("/merchants", async (c) => {
  const sql = platformDb(c);
  const q = (c.req.query("q") ?? "").trim().slice(0, 80);
  const like = q ? `%${q.replace(/[\\%_]/g, "\\$&")}%` : null;
  const state = c.req.query("state") || null;
  const plan = c.req.query("plan") || null;
  const sort = orderBy(MERCHANT_SORT, c.req.query("by"), c.req.query("dir"),
    `${SORTS[(c.req.query("sort") ?? "newest") as keyof typeof SORTS] ?? SORTS.newest}, t.id`);
  const page = pageOf(c);
  const size = sizeOf(c);
  const where = sql`
    WHERE (${like}::text IS NULL OR t.name ILIKE ${like} OR t.slug::text ILIKE ${like} OR t.contact_phone ILIKE ${like}
           OR EXISTS (SELECT 1 FROM users u WHERE u.tenant_id = t.id AND u.role = 'merchant' AND u.email::text ILIKE ${like}))
      AND (${state}::text IS NULL OR e.state = ${state}) AND (${plan}::text IS NULL OR e.chosen_plan_code = ${plan})`;
  const [[n], items] = await Promise.all([
    sql<{ n: number }[]>`SELECT count(*)::int AS n FROM tenants t CROSS JOIN LATERAL tenant_entitlements(t.id) e ${where}`,
    sql`
      SELECT t.id, t.name, t.slug::text, t.created_at AS "createdAt", t.contact_phone AS phone, t.district, t.signup_source AS source,
             e.state, e.chosen_plan_code AS "planCode", e.ends_at AS "endsAt", e.client_limit AS "clientLimit",
             (SELECT u.email::text FROM users u WHERE u.tenant_id = t.id AND u.role = 'merchant' ORDER BY u.created_at LIMIT 1) AS email,
             (SELECT count(*)::int FROM clients x WHERE x.tenant_id = t.id AND x.deleted_at IS NULL) AS clients,
             (SELECT count(*)::int FROM clients x WHERE x.tenant_id = t.id AND x.deleted_at IS NULL AND x.is_online) AS online,
             (SELECT max(created_at) FROM activity_log a WHERE a.tenant_id = t.id) AS "lastActiveAt"
      FROM tenants t CROSS JOIN LATERAL tenant_entitlements(t.id) e ${where}
      ORDER BY ${sql.unsafe(sort)} LIMIT ${size} OFFSET ${(page - 1) * size}`,
  ]);
  return c.json({ items, total: n!.n, page, pageSize: size });
});

const NewMerchant = z.object({
  companyName: z.string().trim().min(2).max(80),
  slug: z.string().trim().toLowerCase(),
  ownerName: z.string().trim().min(2).max(80),
  email: z.email().max(200).transform((s) => s.toLowerCase()),
  phone: z.string().trim().max(20).optional(),
  district: z.string().trim().max(60).optional(),
  planCode: z.string().max(30).default("business"),
  trialDays: z.number().int().min(1).max(180).default(30),
  capacity: z.number().int().min(1).max(1_000_000).default(500),
});

/** The new owner sets their own password through a one-time link, so nobody else ever knows it. */
platform.post("/merchants", can("merchants"), zValidator("json", NewMerchant), async (c) => {
  const b = c.req.valid("json");
  if (!isValidSlug(b.slug)) throw new CodedError(400, "slug_invalid", "Use 3 to 32 small letters, numbers or hyphens");
  const phone = b.phone ? normalizeBdMobile(b.phone) : null;
  if (b.phone && !phone) throw new CodedError(400, "phone_invalid", "Enter a Bangladeshi mobile number");
  const sql = platformDb(c);
  if (!(await listPlans(sql)).some((p) => p.code === b.planCode)) throw new CodedError(400, "plan_unknown", "Unknown plan");
  const unusable = newSessionToken().token;
  try {
    const made = await createTenantWithOwner(sql, {
      slug: b.slug, name: b.companyName, ownerEmail: b.email, ownerName: b.ownerName, ownerPassword: unusable,
      trialDays: b.trialDays, capacity: b.capacity, planCode: b.planCode, phone, district: b.district ?? null, source: "super_admin",
    });
    await platformAudit(sql, { adminId: c.get("admin").adminId, action: "merchant.created", tenantId: made.tenantId, target: b.companyName, detail: { plan: b.planCode, trialDays: b.trialDays }, ip: clientIp(c) });
    const token = await createResetToken(sql, made.ownerId, c.get("admin").adminId);
    return c.json({ id: made.tenantId, setPasswordUrl: `${c.get("deps").webOrigin}/reset-password/?token=${token}` }, 201);
  } catch (e) {
    const pg = e as { code?: string; constraint_name?: string };
    if (pg.code === "23505") {
      throw pg.constraint_name?.includes("slug") ? new CodedError(409, "slug_taken", "This address is already taken") : new CodedError(409, "email_taken", "This email already has an account");
    }
    throw e;
  }
});

platform.get("/merchants/:id", async (c) => {
  const id = uuid(c);
  const sql = platformDb(c);
  const [m] = await sql<Record<string, unknown>[]>`
    SELECT t.id, t.name, t.slug::text, t.status, t.created_at AS "createdAt", t.trial_ends_at AS "trialEndsAt", t.contact_name AS "contactName",
           t.contact_phone AS phone, t.district, t.signup_source AS source, t.internal_note AS "internalNote",
           t.suspended_reason AS "suspendedReason", t.suspended_at AS "suspendedAt", t.plan_capacity AS "planCapacity",
           t.billing_cycle AS "billingCycle", t.client_limit_override AS "clientLimitOverride", t.feature_overrides AS "featureOverrides",
           e.state, e.plan_code AS "effectivePlan", e.chosen_plan_code AS "planCode", e.ends_at AS "endsAt", e.features,
           e.client_limit AS "clientLimit", e.staff_limit AS "staffLimit", e.branch_limit AS "branchLimit", e.router_limit AS "routerLimit", e.reseller_limit AS "resellerLimit"
    FROM tenants t CROSS JOIN LATERAL tenant_entitlements(t.id) e WHERE t.id = ${id}`;
  if (!m) throw notFound();
  const [[usage], collections, payments, services, routers] = await Promise.all([
    sql<Record<string, unknown>[]>`
      SELECT (SELECT count(*)::int FROM clients WHERE tenant_id = ${id} AND deleted_at IS NULL) AS clients,
             (SELECT count(*)::int FROM clients WHERE tenant_id = ${id} AND deleted_at IS NULL AND is_online) AS online,
             (SELECT count(*)::int FROM clients WHERE tenant_id = ${id} AND deleted_at IS NULL AND status = 'expired') AS expired,
             (SELECT COALESCE(sum(due_paisa), 0)::float8 FROM clients WHERE tenant_id = ${id} AND deleted_at IS NULL) AS "duePaisa",
             (SELECT count(*)::int FROM users WHERE tenant_id = ${id} AND active AND role NOT IN ('merchant', 'reseller', 'sub_reseller', 'retailer')) AS staff,
             (SELECT count(*)::int FROM users WHERE tenant_id = ${id} AND active AND role IN ('reseller', 'sub_reseller', 'retailer')) AS resellers,
             (SELECT count(*)::int FROM branches WHERE tenant_id = ${id}) AS branches,
             (SELECT count(*)::int FROM routers WHERE tenant_id = ${id}) AS routers,
             (SELECT count(*)::int FROM olts WHERE tenant_id = ${id}) AS olts,
             (SELECT count(*)::int FROM olt_onus WHERE tenant_id = ${id}) AS onus,
             (SELECT count(*)::int FROM tickets WHERE tenant_id = ${id} AND status NOT IN ('resolved', 'closed')) AS "openTickets",
             COALESCE((SELECT balance_paisa FROM sms_wallets WHERE tenant_id = ${id}), 0)::float8 AS "smsBalancePaisa",
             (SELECT max(created_at) FROM activity_log WHERE tenant_id = ${id}) AS "lastActiveAt"`,
    sql`
      SELECT to_char(m, 'YYYY-MM') AS month,
             (SELECT COALESCE(sum(amount_paisa), 0)::float8 FROM payments p WHERE p.tenant_id = ${id} AND NOT p.is_reversed AND NOT p.is_test
                AND p.received_at >= m AT TIME ZONE 'Asia/Dhaka' AND p.received_at < (m + interval '1 month') AT TIME ZONE 'Asia/Dhaka') AS "amountPaisa"
      FROM generate_series(date_trunc('month', now() AT TIME ZONE 'Asia/Dhaka') - interval '5 months', date_trunc('month', now() AT TIME ZONE 'Asia/Dhaka'), interval '1 month') m ORDER BY m`,
    sql`
      SELECT id, description, kind, amount_paisa::float8 AS "amountPaisa", status, method, trx_id AS "trxId", sender_number AS "senderNumber",
             created_at AS "createdAt", paid_at AS "paidAt", period_end AS "periodEnd", review_note AS "reviewNote"
      FROM platform_payments WHERE tenant_id = ${id} ORDER BY created_at DESC LIMIT 50`,
    sql`SELECT service_code AS code, quantity, active FROM merchant_extra_services WHERE tenant_id = ${id} ORDER BY service_code`,
    sql`SELECT id, name, status, poll_reachable AS reachable, last_polled_at AS "lastPolledAt", last_poll_error AS error, online_users AS online, total_users AS total
        FROM routers WHERE tenant_id = ${id} ORDER BY name`,
  ]);
  return c.json({ ...m, usage, collections, payments, services, routers });
});

platform.get("/merchants/:id/users", async (c) => {
  const items = await platformDb(c)`
    SELECT u.id, u.name, u.email::text, u.username::text, u.phone, u.role, u.active, u.hard_locked AS "hardLocked", u.locked_until AS "lockedUntil",
           u.created_at AS "createdAt", p.name AS "parentName",
           (SELECT max(created_at) FROM sessions s WHERE s.user_id = u.id AND s.support_admin_id IS NULL) AS "lastLoginAt",
           (SELECT count(*)::int FROM clients c WHERE c.tenant_id = u.tenant_id AND c.deleted_at IS NULL AND (c.reseller_id = u.id OR c.sub_reseller_id = u.id)) AS clients
    FROM users u LEFT JOIN users p ON p.id = u.parent_user_id
    WHERE u.tenant_id = ${uuid(c)}
    ORDER BY (u.role = 'merchant') DESC, u.active DESC, u.role, u.name LIMIT 500`;
  return c.json({ items });
});

platform.get("/merchants/:id/clients", async (c) => {
  const id = uuid(c);
  const q = (c.req.query("q") ?? "").trim().slice(0, 80);
  const like = q ? `%${q.replace(/[\\%_]/g, "\\$&")}%` : null;
  const page = pageOf(c);
  const size = sizeOf(c);
  const order = orderBy({
    name: "lower(c.name)", pppoe: "lower(c.pppoe_username::text)", package: "lower(p.name)", reseller: "lower(r.name)",
    status: "c.status", expires: "c.expires_on", due: "c.due_paisa",
  }, c.req.query("by"), c.req.query("dir"), "c.code, c.id");
  const sql = platformDb(c);
  const where = sql`WHERE c.tenant_id = ${id} AND c.deleted_at IS NULL
    AND (${like}::text IS NULL OR c.name ILIKE ${like} OR c.code ILIKE ${like} OR c.pppoe_username::text ILIKE ${like} OR c.phone ILIKE ${like})`;
  const [[n], items] = await Promise.all([
    sql<{ n: number }[]>`SELECT count(*)::int AS n FROM clients c ${where}`,
    sql`SELECT c.id, c.code, c.name, c.phone, c.pppoe_username::text AS "pppoeUsername", c.status, c.is_online AS "isOnline", c.due_paisa::float8 AS "duePaisa",
               c.expires_on AS "expiresOn", p.name AS "packageName", r.name AS "resellerName"
        FROM clients c LEFT JOIN packages p ON p.id = c.package_id LEFT JOIN users r ON r.id = COALESCE(c.sub_reseller_id, c.reseller_id)
        ${where} ORDER BY ${sql.unsafe(order)} LIMIT ${size} OFFSET ${(page - 1) * size}`,
  ]);
  return c.json({ items, total: n!.n, page, pageSize: size });
});

/** What people do, across every merchant or inside one. */
platform.get("/activity", async (c) => {
  const tenant = c.req.query("merchant") || null;
  const before = Number(c.req.query("before")) || null;
  const action = (c.req.query("action") ?? "").trim() || null;
  const items = await platformDb(c)`
    SELECT a.id::float8 AS id, a.action, a.entity, a.diff, a.created_at AS "createdAt", a.tenant_id AS "tenantId", t.name AS "tenantName", u.name AS "actorName", u.role AS "actorRole"
    FROM activity_log a JOIN tenants t ON t.id = a.tenant_id LEFT JOIN users u ON u.id = a.actor_id
    WHERE (${tenant}::uuid IS NULL OR a.tenant_id = ${tenant}) AND (${before}::bigint IS NULL OR a.id < ${before})
      AND (${action}::text IS NULL OR a.action LIKE ${action ? `${action.replace(/[\\%_]/g, "\\$&")}%` : ""})
    ORDER BY a.id DESC LIMIT 50`;
  return c.json({ items });
});

platform.get("/merchants/:id/logins", async (c) => {
  const items = await platformDb(c)`
    SELECT l.id::float8 AS id, l.email::text, host(l.ip) AS ip, l.ok, l.at FROM login_attempts l
    WHERE l.email IN (SELECT email FROM users WHERE tenant_id = ${uuid(c)} UNION SELECT username FROM users WHERE tenant_id = ${uuid(c)} AND username IS NOT NULL)
    ORDER BY l.at DESC LIMIT 100`;
  return c.json({ items });
});

const EditMerchant = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  phone: z.string().trim().max(20).nullable().optional(),
  district: z.string().trim().max(60).nullable().optional(),
  internalNote: z.string().trim().max(4000).nullable().optional(),
}).strict();

platform.patch("/merchants/:id", can("merchants"), zValidator("json", EditMerchant), async (c) => {
  const id = uuid(c);
  const b = c.req.valid("json");
  const phone = b.phone ? normalizeBdMobile(b.phone) : null;
  if (b.phone && !phone) throw new CodedError(400, "phone_invalid", "Enter a Bangladeshi mobile number");
  await change(c, { action: "merchant.edited", tenantId: id, detail: { fields: Object.keys(b) } }, async (tx) => {
    const r = await tx`
      UPDATE tenants SET name = COALESCE(${b.name ?? null}, name),
        contact_phone = CASE WHEN ${b.phone !== undefined} THEN ${phone} ELSE contact_phone END,
        district = CASE WHEN ${b.district !== undefined} THEN ${b.district ?? null} ELSE district END,
        internal_note = CASE WHEN ${b.internalNote !== undefined} THEN ${b.internalNote ?? null} ELSE internal_note END
      WHERE id = ${id}`;
    if (!r.count) throw new PlatformError("not_found", "Merchant not found");
  });
  return c.json({ ok: true });
});

const Subscription = z.object({
  planCode: z.string().max(30).optional(),
  planCapacity: z.number().int().min(1).max(1_000_000).optional(),
  status: z.enum(["trial", "active"]).optional(),
  endsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  clientLimitOverride: z.number().int().min(1).max(1_000_000).nullable().optional(),
  featureOverrides: z.partialRecord(z.enum(PLAN_FEATURES), z.boolean()).optional(),
}).strict();

platform.patch("/merchants/:id/subscription", can("billing"), zValidator("json", Subscription), async (c) => {
  const id = uuid(c);
  const b = c.req.valid("json");
  // Giving away modules or room is a merchant decision, not a billing one.
  if ((b.featureOverrides || b.clientLimitOverride !== undefined) && !ABILITIES[c.get("admin").role].includes("merchants")) {
    throw new CodedError(403, "not_allowed", "Your admin role cannot do this");
  }
  await change(c, { action: "merchant.subscription_changed", tenantId: id, detail: b }, async (tx) => {
    if (b.planCode && !(await listPlans(tx)).some((p) => p.code === b.planCode)) throw new PlatformError("invalid", "Unknown plan");
    const [t] = await tx<{ status: string }[]>`SELECT status FROM tenants WHERE id = ${id} FOR UPDATE`;
    if (!t) throw new PlatformError("not_found", "Merchant not found");
    if (t.status === "suspended" && b.status) throw new PlatformError("conflict", "Reactivate the merchant first");
    const status = b.status ?? t.status;
    const ends = b.endsAt === undefined ? undefined : b.endsAt ? new Date(b.endsAt) : null;
    if (status === "trial" && ends === null) throw new PlatformError("invalid", "A trial needs an end date");
    await tx`
      UPDATE tenants SET status = ${status},
        plan_code = COALESCE(${b.planCode ?? null}, plan_code), plan_capacity = COALESCE(${b.planCapacity ?? null}, plan_capacity),
        trial_ends_at = CASE WHEN ${status} <> 'trial' THEN NULL WHEN ${ends !== undefined} THEN ${ends ?? null}::timestamptz ELSE trial_ends_at END,
        plan_expires_at = CASE WHEN ${status} = 'trial' THEN NULL WHEN ${ends !== undefined} THEN ${ends ?? null}::timestamptz ELSE plan_expires_at END,
        client_limit_override = CASE WHEN ${b.clientLimitOverride !== undefined} THEN ${b.clientLimitOverride ?? null} ELSE client_limit_override END,
        feature_overrides = COALESCE(${b.featureOverrides ? tx.json(b.featureOverrides as never) : null}, feature_overrides)
      WHERE id = ${id}`;
    await appendActivity(tx, id, { action: "subscription.changed_by_platform", entity: "tenant", entityId: id, diff: b });
  });
  return c.json({ ok: true });
});

platform.post("/merchants/:id/suspend", can("merchants"), zValidator("json", z.object({ reason: z.string().trim().min(3).max(300) })), async (c) => {
  const id = uuid(c);
  const { reason } = c.req.valid("json");
  await change(c, { action: "merchant.suspended", tenantId: id, detail: { reason } }, async (tx) => {
    const r = await tx`UPDATE tenants SET status = 'suspended', suspended_reason = ${reason}, suspended_at = now() WHERE id = ${id} AND status <> 'suspended'`;
    if (!r.count) throw new PlatformError("conflict", "Already suspended");
    await tx`DELETE FROM sessions WHERE tenant_id = ${id}`;
    await appendActivity(tx, id, { action: "tenant.suspended", entity: "tenant", entityId: id, diff: { reason } });
  });
  return c.json({ ok: true });
});

platform.post("/merchants/:id/reactivate", can("merchants"), async (c) => {
  const id = uuid(c);
  await change(c, { action: "merchant.reactivated", tenantId: id }, async (tx) => {
    const r = await tx`
      UPDATE tenants SET status = CASE WHEN trial_ends_at IS NOT NULL THEN 'trial' ELSE 'active' END, suspended_reason = NULL, suspended_at = NULL
      WHERE id = ${id} AND status = 'suspended'`;
    if (!r.count) throw new PlatformError("conflict", "This merchant is not suspended");
    await appendActivity(tx, id, { action: "tenant.reactivated", entity: "tenant", entityId: id });
  });
  return c.json({ ok: true });
});

platform.post(
  "/merchants/:id/sms-topup",
  can("billing"),
  zValidator("json", z.object({ amountTaka: z.number().positive().max(1_000_000), note: z.string().trim().min(2).max(200) })),
  async (c) => {
    const id = uuid(c);
    const b = c.req.valid("json");
    const paisa = Math.round(b.amountTaka * 100);
    const balancePaisa = await change(c, { action: "merchant.sms_topup", tenantId: id, detail: { amountPaisa: paisa, note: b.note } }, async (tx) => {
      const balance = await topUpSmsWallet(tx, id, paisa, "topup");
      await appendActivity(tx, id, { action: "sms.wallet_topped_up", entity: "sms_wallet", entityId: id, diff: { amountPaisa: paisa, note: b.note } });
      return balance;
    });
    return c.json({ ok: true, balancePaisa });
  },
);

/**
 * Support sign-in: opens the merchant's own screens. Read-only unless an owner/admin gives a reason.
 * It shows in both logs, and in the merchant's list of active sessions.
 */
platform.post(
  "/merchants/:id/support-login",
  can("support"),
  zValidator("json", z.object({ readOnly: z.boolean().default(true), reason: z.string().trim().min(3).max(300) })),
  async (c) => {
    const id = uuid(c);
    const b = c.req.valid("json");
    const admin = c.get("admin");
    if (!b.readOnly && !ABILITIES[admin.role].includes("merchants")) throw new CodedError(403, "not_allowed", "Your admin role can only look, not change");
    const s = await change(c, { action: "merchant.support_login", tenantId: id, detail: b }, async (tx) => {
      const [owner] = await tx<{ id: string }[]>`
        SELECT u.id FROM users u JOIN tenants t ON t.id = u.tenant_id
        WHERE u.tenant_id = ${id} AND u.role = 'merchant' AND u.active AND t.status <> 'suspended' ORDER BY u.created_at LIMIT 1`;
      if (!owner) throw new PlatformError("conflict", "This merchant has no active owner, or is suspended");
      await appendActivity(tx, id, { action: "support.signed_in", entity: "tenant", entityId: id, diff: { readOnly: b.readOnly, reason: b.reason, by: admin.name } });
      return insertSession(c, tx, { tenantId: id, userId: owner.id, ttlMs: 60 * 60_000, supportAdminId: admin.adminId, readOnly: b.readOnly, deviceKey: "platform-support" });
    });
    setSessionCookie(c, s.token, s.expires);
    return c.json({ ok: true, expiresAt: s.expires });
  },
);

/* ───────── People ───────── */

platform.post("/users/:id/unlock", can("support"), async (c) => {
  const id = uuid(c);
  await change(c, { action: "user.unlocked", target: id }, async (tx) => {
    const [u] = await tx<{ tenant_id: string }[]>`
      UPDATE users SET failed_login_count = 0, locked_until = NULL, hard_locked = false, lock_reason = NULL WHERE id = ${id} RETURNING tenant_id`;
    if (!u) throw new PlatformError("not_found", "User not found");
    await tx`UPDATE super_admin_notifications SET read_at = now() WHERE user_id = ${id} AND read_at IS NULL AND kind LIKE 'auth_%'`;
    await appendActivity(tx, u.tenant_id, { action: "user.unlocked_by_platform", entity: "user", entityId: id });
  });
  return c.json({ ok: true });
});

platform.post("/users/:id/active", can("merchants"), zValidator("json", z.object({ active: z.boolean() })), async (c) => {
  const id = uuid(c);
  const { active } = c.req.valid("json");
  await change(c, { action: active ? "user.enabled" : "user.disabled", target: id }, async (tx) => {
    const [u] = await tx<{ tenant_id: string }[]>`UPDATE users SET active = ${active} WHERE id = ${id} RETURNING tenant_id`;
    if (!u) throw new PlatformError("not_found", "User not found");
    if (!active) await tx`DELETE FROM sessions WHERE user_id = ${id}`;
    await appendActivity(tx, u.tenant_id, { action: active ? "user.enabled_by_platform" : "user.disabled_by_platform", entity: "user", entityId: id });
  });
  return c.json({ ok: true });
});

platform.post("/users/:id/reset-link", can("support"), async (c) => {
  const id = uuid(c);
  const sql = platformDb(c);
  const [u] = await sql<{ tenant_id: string; name: string }[]>`SELECT tenant_id, name FROM users WHERE id = ${id} AND active`;
  if (!u) throw notFound();
  const token = await createResetToken(sql, id, c.get("admin").adminId);
  await change(c, { action: "user.reset_link_created", tenantId: u.tenant_id, target: id }, async (tx) => {
    await tx`UPDATE super_admin_notifications SET read_at = now() WHERE user_id = ${id} AND kind = 'password_reset_request' AND read_at IS NULL`;
    await appendActivity(tx, u.tenant_id, { action: "user.reset_link_created_by_platform", entity: "user", entityId: id });
  });
  return c.json({ url: `${c.get("deps").webOrigin}/reset-password/?token=${token}`, validMinutes: 60 });
});

/* ───────── Payments to us ───────── */

platform.get("/payments", async (c) => {
  const status = c.req.query("status") || "pending";
  const page = pageOf(c);
  const size = sizeOf(c);
  const order = orderBy({
    merchant: "lower(t.name)", what: "lower(p.description)", amount: "p.amount_paisa", trx: "p.trx_id", time: "p.created_at", status: "p.status",
  }, c.req.query("by"), c.req.query("dir"), "p.created_at DESC, p.id");
  const sql = platformDb(c);
  const where = status === "all" ? sql`` : sql`WHERE p.status = ${status}`;
  const [[n], items] = await Promise.all([
    sql<{ n: number }[]>`SELECT count(*)::int AS n FROM platform_payments p ${where}`,
    sql`
      SELECT p.id, p.tenant_id AS "tenantId", t.name AS "tenantName", p.kind, p.description, p.amount_paisa::float8 AS "amountPaisa", p.status, p.method,
             p.trx_id AS "trxId", p.sender_number AS "senderNumber", p.created_at AS "createdAt", p.paid_at AS "paidAt", p.review_note AS "reviewNote",
             a.name AS "reviewedBy", p.period_end AS "periodEnd"
      FROM platform_payments p JOIN tenants t ON t.id = p.tenant_id LEFT JOIN platform_admins a ON a.id = p.reviewed_by ${where}
      ORDER BY ${sql.unsafe(order)} LIMIT ${size} OFFSET ${(page - 1) * size}`,
  ]);
  return c.json({ items, total: n!.n, page, pageSize: size });
});

platform.post("/payments/:id/approve", can("billing"), zValidator("json", z.object({ note: z.string().trim().max(300).optional() })), async (c) => {
  const id = uuid(c);
  const r = await change(c, { action: "payment.approved", target: id }, (tx) => approvePlatformPayment(tx, id, c.get("admin").adminId, c.req.valid("json").note));
  return c.json({ ok: true, periodEnd: r.periodEnd });
});

platform.post("/payments/:id/reject", can("billing"), zValidator("json", z.object({ note: z.string().trim().min(3).max(300) })), async (c) => {
  const id = uuid(c);
  const { note } = c.req.valid("json");
  await change(c, { action: "payment.rejected", target: id, detail: { note } }, (tx) => rejectPlatformPayment(tx, id, c.get("admin").adminId, note));
  return c.json({ ok: true });
});

/* ───────── Plans and settings ───────── */

platform.get("/plans", async (c) => c.json({ items: await listPlans(platformDb(c)), features: PLAN_FEATURES }));

const limit = z.number().int().min(0).max(1_000_000).nullable();
platform.patch(
  "/plans/:code",
  can("settings"),
  zValidator("json", z.object({
    name: z.string().trim().min(2).max(40),
    pricePaisa: z.number().int().min(0).max(1_000_000_000),
    clientLimit: limit, staffLimit: limit, branchLimit: limit, routerLimit: limit, resellerLimit: limit,
    features: z.array(z.enum(PLAN_FEATURES)),
    isPublic: z.boolean(),
  }).strict()),
  async (c) => {
    const code = c.req.param("code");
    const b = c.req.valid("json");
    if (b.clientLimit === 0 || b.branchLimit === 0) throw new CodedError(400, "invalid", "A plan needs at least one client and one branch");
    await change(c, { action: "plan.edited", target: code, detail: b }, async (tx) => {
      const r = await tx`
        UPDATE plans SET name = ${b.name}, price_paisa = CASE WHEN pricing IN ('flat', 'sliding') THEN ${b.pricePaisa} ELSE price_paisa END,
          client_limit = ${b.clientLimit}, staff_limit = ${b.staffLimit}, branch_limit = ${b.branchLimit}, router_limit = ${b.routerLimit},
          reseller_limit = ${b.resellerLimit}, features = ${b.features}, is_public = ${b.isPublic}, updated_at = now()
        WHERE code = ${code}`;
      if (!r.count) throw new PlatformError("not_found", "Plan not found");
    });
    return c.json({ ok: true });
  },
);

platform.get("/settings", async (c) => {
  const [s] = await platformDb(c)`
    SELECT signup_open AS "signupOpen", trial_days AS "trialDays", trial_capacity AS "trialCapacity", bkash_number AS "bkashNumber", nagad_number AS "nagadNumber",
           bank_details AS "bankDetails", support_phone AS "supportPhone", support_whatsapp AS "supportWhatsapp", support_email AS "supportEmail"
    FROM platform_settings`;
  return c.json({ ...s, emailReady: Boolean(c.get("deps").mailer) });
});

const optional = (max: number) => z.string().trim().max(max).nullable().transform((s) => s || null);
platform.put(
  "/settings",
  can("settings"),
  zValidator("json", z.object({
    signupOpen: z.boolean(),
    trialDays: z.number().int().min(1).max(180),
    trialCapacity: z.number().int().min(1).max(100_000),
    bkashNumber: optional(20), nagadNumber: optional(20), bankDetails: optional(500),
    supportPhone: optional(20), supportWhatsapp: optional(20), supportEmail: optional(120),
  })),
  async (c) => {
    const b = c.req.valid("json");
    await change(c, { action: "settings.edited", detail: b }, (tx) => tx`
      UPDATE platform_settings SET signup_open = ${b.signupOpen}, trial_days = ${b.trialDays}, trial_capacity = ${b.trialCapacity},
        bkash_number = ${b.bkashNumber}, nagad_number = ${b.nagadNumber}, bank_details = ${b.bankDetails},
        support_phone = ${b.supportPhone}, support_whatsapp = ${b.supportWhatsapp}, support_email = ${b.supportEmail}, updated_at = now()`);
    return c.json({ ok: true });
  },
);

addMessagingRoutes(platform, can, change);

/* ───────── Announcements ───────── */

platform.get("/announcements", async (c) => {
  const items = await platformDb(c)`
    SELECT id, title_en AS "titleEn", title_bn AS "titleBn", body_en AS "bodyEn", body_bn AS "bodyBn", level, plan_codes AS "planCodes",
           starts_at AS "startsAt", ends_at AS "endsAt", (starts_at <= now() AND (ends_at IS NULL OR ends_at > now())) AS live
    FROM announcements ORDER BY created_at DESC LIMIT 100`;
  return c.json({ items });
});

platform.post(
  "/announcements",
  can("settings"),
  zValidator("json", z.object({
    titleEn: z.string().trim().min(2).max(120), titleBn: z.string().trim().min(2).max(120),
    bodyEn: z.string().trim().max(2000).default(""), bodyBn: z.string().trim().max(2000).default(""),
    level: z.enum(["info", "warning", "critical"]).default("info"),
    planCodes: z.array(z.string().max(30)).max(10).nullable().default(null),
    endsAt: z.iso.datetime({ offset: true }).nullable().default(null),
  })),
  async (c) => {
    const b = c.req.valid("json");
    if (b.endsAt && new Date(b.endsAt) <= new Date()) throw new CodedError(400, "invalid", "The end must be in the future");
    const id = await change(c, { action: "announcement.published", target: b.titleEn }, async (tx) => {
      const [r] = await tx<{ id: string }[]>`
        INSERT INTO announcements (title_en, title_bn, body_en, body_bn, level, plan_codes, ends_at, created_by)
        VALUES (${b.titleEn}, ${b.titleBn}, ${b.bodyEn}, ${b.bodyBn}, ${b.level}, ${b.planCodes?.length ? b.planCodes : null}, ${b.endsAt}, ${c.get("admin").adminId}) RETURNING id`;
      return r!.id;
    });
    return c.json({ id }, 201);
  },
);

platform.delete("/announcements/:id", can("settings"), async (c) => {
  const id = uuid(c);
  await change(c, { action: "announcement.removed", target: id }, (tx) => tx`DELETE FROM announcements WHERE id = ${id}`);
  return c.json({ ok: true });
});

/* ───────── Support requests from merchants ───────── */

platform.get("/tickets", async (c) => {
  const status = c.req.query("status") || "open";
  const items = await platformDb(c)`
    SELECT k.id, k.subject, k.priority, k.status, k.created_at AS "createdAt", k.updated_at AS "updatedAt", k.tenant_id AS "tenantId", t.name AS "tenantName"
    FROM platform_tickets k JOIN tenants t ON t.id = k.tenant_id
    WHERE (${status} = 'all' OR k.status = ${status}) ORDER BY (k.priority = 'urgent') DESC, k.updated_at DESC LIMIT 100`;
  return c.json({ items });
});

platform.get("/tickets/:id", async (c) => {
  const id = uuid(c);
  const sql = platformDb(c);
  const [t] = await sql`
    SELECT k.id, k.subject, k.priority, k.status, k.created_at AS "createdAt", k.tenant_id AS "tenantId", t.name AS "tenantName"
    FROM platform_tickets k JOIN tenants t ON t.id = k.tenant_id WHERE k.id = ${id}`;
  if (!t) throw notFound();
  const messages = await sql`SELECT id, from_platform AS "fromPlatform", author_name AS "authorName", body, created_at AS "createdAt" FROM platform_ticket_messages WHERE ticket_id = ${id} ORDER BY id`;
  return c.json({ ...t, messages });
});

platform.post(
  "/tickets/:id/reply",
  can("support"),
  zValidator("json", z.object({ body: z.string().trim().min(1).max(5000), close: z.boolean().default(false) })),
  async (c) => {
    const id = uuid(c);
    const b = c.req.valid("json");
    await change(c, { action: b.close ? "ticket.closed" : "ticket.answered", target: id }, async (tx) => {
      const [t] = await tx<{ tenant_id: string }[]>`
        UPDATE platform_tickets SET status = ${b.close ? "closed" : "answered"}, updated_at = now() WHERE id = ${id} RETURNING tenant_id`;
      if (!t) throw new PlatformError("not_found", "Request not found");
      await tx`INSERT INTO platform_ticket_messages (tenant_id, ticket_id, from_platform, author_name, body) VALUES (${t.tenant_id}, ${id}, true, ${c.get("admin").name}, ${b.body})`;
    });
    return c.json({ ok: true });
  },
);

/* ───────── Admin team ───────── */

platform.get("/team", can("team"), async (c) => {
  const items = await platformDb(c)`
    SELECT id, email::text, name, role, active, locked_until AS "lockedUntil", last_login_at AS "lastLoginAt", created_at AS "createdAt" FROM platform_admins ORDER BY created_at`;
  return c.json({ items });
});

platform.post(
  "/team",
  can("team"),
  zValidator("json", z.object({
    email: z.email().max(200), name: z.string().trim().min(2).max(80), role: z.enum(["owner", "admin", "billing", "support"]), password: z.string().min(12).max(200),
  })),
  async (c) => {
    const b = c.req.valid("json");
    const id = await change(c, { action: "admin.created", target: b.email, detail: { role: b.role } }, (tx) => createPlatformAdmin(tx, { ...b, mustChange: true }));
    return c.json({ id }, 201);
  },
);

platform.patch(
  "/team/:id",
  can("team"),
  zValidator("json", z.object({ role: z.enum(["owner", "admin", "billing", "support"]).optional(), active: z.boolean().optional() }).strict()),
  async (c) => {
    const id = uuid(c);
    const b = c.req.valid("json");
    if (id === c.get("admin").adminId) throw new CodedError(409, "own_account", "You cannot change your own role or switch yourself off");
    await change(c, { action: "admin.edited", target: id, detail: b }, async (tx) => {
      // Lock the owners first: two owners removing each other at once must not leave nobody.
      await tx`SELECT id FROM platform_admins WHERE role = 'owner' FOR UPDATE`;
      const r = await tx`UPDATE platform_admins SET role = COALESCE(${b.role ?? null}, role), active = COALESCE(${b.active ?? null}, active) WHERE id = ${id}`;
      if (!r.count) throw new PlatformError("not_found", "Admin not found");
      const [n] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM platform_admins WHERE role = 'owner' AND active`;
      if (n!.n === 0) throw new PlatformError("conflict", "At least one owner must stay active");
      await tx`DELETE FROM platform_sessions WHERE admin_id = ${id}`;
    });
    return c.json({ ok: true });
  },
);

platform.get("/audit", async (c) => {
  const tenant = c.req.query("merchant") || null;
  const before = Number(c.req.query("before")) || null;
  const items = await platformDb(c)`
    SELECT l.id::float8 AS id, l.action, l.target, l.detail, l.ip, l.created_at AS "createdAt", a.name AS "adminName", l.tenant_id AS "tenantId", t.name AS "tenantName"
    FROM platform_audit_log l LEFT JOIN platform_admins a ON a.id = l.admin_id LEFT JOIN tenants t ON t.id = l.tenant_id
    WHERE (${tenant}::uuid IS NULL OR l.tenant_id = ${tenant}) AND (${before}::bigint IS NULL OR l.id < ${before})
    ORDER BY l.id DESC LIMIT 50`;
  return c.json({ items });
});

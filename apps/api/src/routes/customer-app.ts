import { randomInt } from "node:crypto";
import { decrypt, hashPassword, newSessionToken, sha256Hex, verifyPassword } from "@isp/crypto";
import * as dbx from "@isp/db";
import { addTicketMessage, appendActivity, createTicket, getEligiblePackagesForClient, queueSms, redeemOfferVoucher, sampleClientLiveTraffic, setTicketStatus, tenantTx, type Tx } from "@isp/db";
import { dhakaToday, normalizeBdPhone } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { Deps } from "../context.js";
import { closeTunnelSession, hasTunnelAgent } from "../lib/tunnel-broker.js";
import { tenantDek } from "../secrets.js";

/**
 * API for the subscriber's phone app, mounted at /v1/customer. Versioned and additive only: installed
 * apps update slowly, so fields may be added but never renamed or removed.
 */
type CustomerEnv = {
  Variables: { deps: Deps; me: { sessionId: string; tenantId: string; clientIds: string[]; clientId: string } };
};

const SESSION_DAYS = 90;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const OTP_MINUTES = 5;
const MAX_CONNECTIONS = 8;

class AppError extends Error {
  constructor(public status: 400 | 401 | 403 | 404 | 409 | 410 | 423 | 429 | 503, public code: string, public bn: string, public en: string) {
    super(en);
  }
}
const E = {
  isp: () => new AppError(404, "ISP_NOT_FOUND", "এই ISP খুঁজে পাওয়া যায়নি", "This ISP was not found"),
  login: () => new AppError(401, "INVALID_CREDENTIALS", "আইডি বা পাসওয়ার্ড সঠিক নয়", "Wrong ID or password"),
  locked: () => new AppError(423, "LOCKED", "অনেকবার ভুল হয়েছে। ১৫ মিনিট পর আবার চেষ্টা করুন", "Too many wrong tries. Try again in 15 minutes"),
  auth: () => new AppError(401, "SIGNED_OUT", "আবার লগইন করুন", "Please sign in again"),
  off: () => new AppError(403, "FEATURE_OFF", "আপনার ISP এই সুবিধাটি চালু রাখেনি", "Your ISP has turned this off"),
  notFound: () => new AppError(404, "NOT_FOUND", "তথ্যটি পাওয়া যায়নি", "Not found"),
  otp: () => new AppError(400, "BAD_OTP", "কোডটি ভুল অথবা মেয়াদ শেষ", "The code is wrong or has expired"),
  sessionOver: () => new AppError(410, "SESSION_OVER", "অনুরোধটির মেয়াদ শেষ হয়ে গেছে", "This request has expired"),
};

export const customerApp = new Hono<CustomerEnv>();

customerApp.onError((err, c) => {
  if (err instanceof AppError) return c.json({ code: err.code, message_bn: err.bn, message_en: err.en }, err.status);
  console.error("customer app", err);
  return c.json({ code: "SERVER", message_bn: "সার্ভারে সমস্যা হয়েছে। একটু পর আবার চেষ্টা করুন", message_en: "Server problem. Please try again shortly" }, 500);
});

const json = <T extends z.ZodType>(schema: T) =>
  zValidator("json", schema, (r) => {
    if (!r.success) throw new AppError(400, "BAD_INPUT", "তথ্য ঠিকভাবে পূরণ করুন", "Please check what you entered");
  });
const uuid = (v: string) => {
  if (!/^[0-9a-f-]{36}$/i.test(v)) throw E.notFound();
  return v;
};

interface Isp { tenant_id: string; company_name: string; support_phone: string | null; support_whatsapp: string | null; support_hours: string | null }
async function findIsp(deps: Deps, slug: string): Promise<Isp> {
  const [t] = await deps.sql<Isp[]>`SELECT * FROM customer_app_tenant(${slug.trim()})`;
  if (!t) throw E.isp();
  return t;
}

async function features(tx: Tx) {
  const [f] = await tx<Record<string, boolean | string | null>[]>`SELECT * FROM portal_feature_settings LIMIT 1`;
  const on = (k: string) => (f ? f[k] !== false : true);
  return {
    onlinePayment: on("allow_online_payment"),
    // Paying needs the TrxID claim engine: without it money could not be verified, so the option stays hidden.
    trxClaims: on("allow_online_payment") && typeof claimEngine() === "function",
    tickets: on("allow_tickets"),
    packageChange: on("allow_package_change"),
    packageList: on("allow_package_price_list"),
    invoices: on("allow_invoices"),
    usage: on("allow_bandwidth"),
    offers: on("allow_offers"),
    notices: on("allow_bulletin"),
    paymentHistory: on("allow_payment_history"),
    passwordChange: on("allow_password_change"),
    profileEdit: on("allow_profile_edit"),
    supportPhone: on("allow_support_phone"),
    ftp: f?.["allow_movie_server"] === true && Boolean(f?.["movie_server_url"]),
    ftpUrl: f?.["allow_movie_server"] === true ? ((f?.["movie_server_url"] as string | null) ?? null) : null,
  };
}

type ClaimEngine = (tx: Tx, p: {
  tenantId: string; clientId: string; provider: "bkash" | "nagad"; trxId: string; senderNumber?: string | null; payMode: "recharge" | "due"; amountPaisa: number;
}) => Promise<{ status: "paid" } | { status: "pending"; claimId: string }>;
/** From @isp/db portal-claims: the same engine the web portal uses. */
const claimEngine = () => (dbx as Record<string, unknown>)["submitPortalClaim"] as ClaimEngine | undefined;

/* ───────── Before sign-in ───────── */

customerApp.get("/config", async (c) => {
  const isp = await findIsp(c.get("deps"), c.req.query("isp") ?? "");
  const f = await tenantTx(c.get("deps").sql, { tenantId: isp.tenant_id }, features);
  return c.json({
    ispName: isp.company_name,
    supportPhone: f.supportPhone ? isp.support_phone : null,
    supportWhatsapp: f.supportPhone ? isp.support_whatsapp : null,
    supportHours: f.supportPhone ? isp.support_hours : null,
    minVersionCode: Number(process.env.CUSTOMER_APP_MIN_VERSION ?? 1),
    updateUrl: process.env.CUSTOMER_APP_UPDATE_URL ?? null,
  });
});

interface LoginRow { id: string; phone: string; password_hash: string | null; locked: boolean }
const loginRow = (tx: Tx, where: ReturnType<Tx>) => tx<LoginRow[]>`
  SELECT c.id, c.phone, a.password_hash, COALESCE(a.locked_until > now(), false) AS locked
  FROM clients c LEFT JOIN customer_app_accounts a ON a.client_id = c.id
  WHERE c.deleted_at IS NULL AND c.status <> 'left' AND ${where}
  ORDER BY c.created_at LIMIT ${MAX_CONNECTIONS}`;

async function findLogins(tx: Tx, identifier: string): Promise<LoginRow[]> {
  const direct = await loginRow(tx, tx`(lower(c.pppoe_username::text) = lower(${identifier}) OR lower(c.code) = lower(${identifier}))`);
  if (direct.length) return direct;
  const phone = normalizeBdPhone(identifier);
  return phone ? loginRow(tx, tx`c.phone = ${phone}`) : [];
}

customerApp.post(
  "/login",
  json(z.object({
    isp: z.string().trim().min(1).max(80),
    identifier: z.string().trim().min(1).max(64),
    password: z.string().min(1).max(128),
    device: z.string().trim().max(80).optional(),
  })),
  async (c) => {
    const b = c.req.valid("json");
    const deps = c.get("deps");
    const isp = await findIsp(deps, b.isp);
    // The transaction returns an outcome rather than throwing, so failed tries are always counted.
    const out = await tenantTx(deps.sql, { tenantId: isp.tenant_id }, async (tx) => {
      const found = await findLogins(tx, b.identifier);
      if (!found.length) {
        await verifyPassword(b.password, DUMMY_HASH); // same time as a real check
        return { kind: "wrong" as const };
      }
      const open = found.filter((r) => !r.locked);
      if (!open.length) return { kind: "locked" as const };

      const dek = await tenantDek(tx, isp.tenant_id, deps.kek);
      const matches = async (r: LoginRow) => {
        if (r.password_hash) return verifyPassword(b.password, r.password_hash);
        const [s] = await tx<{ pppoe_password_enc: Buffer }[]>`SELECT pppoe_password_enc FROM client_secrets WHERE client_id = ${r.id}`;
        if (!s) return false;
        const stored = decrypt(s.pppoe_password_enc, dek).toString("utf8");
        return stored.length > 0 && sha256Hex(stored) === sha256Hex(b.password);
      };
      const ok: LoginRow[] = [];
      for (const r of open) if (await matches(r)) ok.push(r);

      if (!ok.length) {
        for (const r of open) {
          await tx`
            INSERT INTO customer_app_accounts (client_id, tenant_id, failed_attempts) VALUES (${r.id}, ${isp.tenant_id}, 1)
            ON CONFLICT (client_id) DO UPDATE SET
              failed_attempts = CASE WHEN customer_app_accounts.failed_attempts + 1 >= ${MAX_FAILED} THEN 0 ELSE customer_app_accounts.failed_attempts + 1 END,
              locked_until = CASE WHEN customer_app_accounts.failed_attempts + 1 >= ${MAX_FAILED} THEN now() + make_interval(mins => ${LOCK_MINUTES}) ELSE NULL END`;
        }
        return { kind: "wrong" as const };
      }

      // Other connections on the same mobile number join only if this password opens them too: a number
      // is often shared (a reseller's, a relative's), so the number alone proves nothing.
      if (ok.length === 1) {
        const siblings = await loginRow(tx, tx`c.phone = ${ok[0]!.phone} AND c.id <> ${ok[0]!.id}`);
        for (const r of siblings) if (!r.locked && ok.length < MAX_CONNECTIONS && (await matches(r))) ok.push(r);
      }
      const ids = ok.map((r) => r.id);
      const { token, hash } = newSessionToken();
      await tx`UPDATE customer_app_accounts SET failed_attempts = 0, locked_until = NULL WHERE client_id = ANY(${ids}::uuid[])`;
      await tx`
        INSERT INTO customer_app_sessions (tenant_id, client_ids, token_hash, device_label, expires_at)
        VALUES (${isp.tenant_id}, ${ids}::uuid[], ${hash}, ${b.device ?? null}, now() + make_interval(days => ${SESSION_DAYS}))`;
      return { kind: "ok" as const, token, connections: await connections(tx, ids) };
    });
    if (out.kind === "wrong") throw E.login();
    if (out.kind === "locked") throw E.locked();
    c.header("Cache-Control", "no-store");
    return c.json({ token: out.token, connections: out.connections });
  },
);
const DUMMY_HASH = await hashPassword("no-such-subscriber");

customerApp.post(
  "/password/otp",
  json(z.object({ isp: z.string().trim().min(1).max(80), identifier: z.string().trim().min(1).max(64) })),
  async (c) => {
    const b = c.req.valid("json");
    const isp = await findIsp(c.get("deps"), b.isp);
    const out = await tenantTx(c.get("deps").sql, { tenantId: isp.tenant_id }, async (tx) => {
      const [cl] = await findLogins(tx, b.identifier);
      if (!cl) return "sent" as const; // do not reveal which IDs exist
      const [recent] = await tx<{ last_minute: number; last_day: number }[]>`
        SELECT COUNT(*) FILTER (WHERE created_at > now() - interval '1 minute')::int AS last_minute, COUNT(*)::int AS last_day
        FROM customer_app_otps WHERE client_id = ${cl.id} AND created_at > now() - interval '1 day'`;
      if (recent!.last_minute > 0 || recent!.last_day >= 5) return "wait" as const;
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      try {
        await (tx as unknown as { savepoint: (fn: (sp: Tx) => Promise<unknown>) => Promise<unknown> }).savepoint((sp) =>
          queueSms(sp, isp.tenant_id, { to: cl.phone, body: `${isp.company_name}: your app code is ${code}. Valid ${OTP_MINUTES} minutes. Do not share it.`, clientId: cl.id }));
      } catch {
        return "no_sms" as const;
      }
      await tx`UPDATE customer_app_otps SET used_at = now() WHERE client_id = ${cl.id} AND used_at IS NULL`;
      await tx`
        INSERT INTO customer_app_otps (tenant_id, client_id, code_hash, expires_at)
        VALUES (${isp.tenant_id}, ${cl.id}, ${sha256Hex(`${cl.id}:${code}`)}, now() + make_interval(mins => ${OTP_MINUTES}))`;
      return "sent" as const;
    });
    if (out === "wait") throw new AppError(429, "OTP_WAIT", "একটু পর আবার কোড চান", "Please wait before asking for another code");
    if (out === "no_sms") throw new AppError(503, "SMS_DOWN", "এখন SMS পাঠানো যাচ্ছে না। অফিসে যোগাযোগ করুন", "SMS cannot be sent right now. Please contact the office");
    return c.json({ ttlSeconds: OTP_MINUTES * 60 });
  },
);

const newPassword = z.string().min(8).max(128);

customerApp.post(
  "/password/reset",
  json(z.object({
    isp: z.string().trim().min(1).max(80),
    identifier: z.string().trim().min(1).max(64),
    code: z.string().trim().regex(/^\d{6}$/),
    newPassword,
  })),
  async (c) => {
    const b = c.req.valid("json");
    const isp = await findIsp(c.get("deps"), b.isp);
    const ok = await tenantTx(c.get("deps").sql, { tenantId: isp.tenant_id }, async (tx) => {
      const [cl] = await findLogins(tx, b.identifier);
      if (!cl) return false;
      const [otp] = await tx<{ id: string; code_hash: string }[]>`
        UPDATE customer_app_otps SET attempts = attempts + 1
        WHERE id = (SELECT id FROM customer_app_otps WHERE client_id = ${cl.id} AND used_at IS NULL AND expires_at > now()
                    ORDER BY created_at DESC LIMIT 1) AND attempts < 5
        RETURNING id, code_hash`;
      if (!otp || otp.code_hash !== sha256Hex(`${cl.id}:${b.code}`)) return false;
      await tx`UPDATE customer_app_otps SET used_at = now() WHERE id = ${otp.id}`;
      await setAppPassword(tx, isp.tenant_id, cl.id, b.newPassword, null);
      return true;
    });
    if (!ok) throw E.otp();
    return c.json({ ok: true });
  },
);

async function setAppPassword(tx: Tx, tenantId: string, clientId: string, password: string, keepSession: string | null) {
  const hash = await hashPassword(password);
  await tx`
    INSERT INTO customer_app_accounts (client_id, tenant_id, password_hash) VALUES (${clientId}, ${tenantId}, ${hash})
    ON CONFLICT (client_id) DO UPDATE SET password_hash = ${hash}, failed_attempts = 0, locked_until = NULL, updated_at = now()`;
  await tx`DELETE FROM customer_app_sessions WHERE ${clientId}::uuid = ANY(client_ids) AND id IS DISTINCT FROM ${keepSession}::uuid`;
  await appendActivity(tx, tenantId, { actorId: null, action: "customer_app.password_changed", entity: "client", entityId: clientId, diff: {} });
}

/* ───────── Signed in ───────── */

const me = new Hono<CustomerEnv>();
me.onError((err) => { throw err; });
me.use("*", createMiddleware<CustomerEnv>(async (c, next) => {
  const h = c.req.header("authorization");
  if (!h?.startsWith("Bearer ")) throw E.auth();
  const [s] = await c.get("deps").sql<{ session_id: string; tenant_id: string; client_ids: string[] }[]>`
    SELECT * FROM customer_app_session(${sha256Hex(h.slice(7))})`;
  if (!s) throw E.auth();
  const wanted = c.req.header("x-connection-id");
  if (wanted && !s.client_ids.includes(wanted)) throw E.notFound();
  c.set("me", { sessionId: s.session_id, tenantId: s.tenant_id, clientIds: s.client_ids, clientId: wanted ?? s.client_ids[0]! });
  c.header("Cache-Control", "no-store");
  await next();
}));

const run = <T>(c: { get(k: "deps"): Deps; get(k: "me"): CustomerEnv["Variables"]["me"] }, fn: (tx: Tx) => Promise<T>) =>
  tenantTx(c.get("deps").sql, { tenantId: c.get("me").tenantId }, fn);
const need = async (tx: Tx, key: Exclude<keyof Awaited<ReturnType<typeof features>>, "ftpUrl">) => {
  if (!(await features(tx))[key]) throw E.off();
};

function connections(tx: Tx, ids: string[]) {
  return tx`
    SELECT c.id, c.code, c.name, c.pppoe_username::text AS "pppoeUsername", pk.name AS "packageName", c.address
    FROM clients c JOIN packages pk ON pk.id = c.package_id
    WHERE c.id = ANY(${ids}::uuid[]) AND c.deleted_at IS NULL ORDER BY c.created_at`;
}

me.post("/logout", async (c) => {
  await run(c, (tx) => tx`DELETE FROM customer_app_sessions WHERE id = ${c.get("me").sessionId}`);
  return c.json({ ok: true });
});

me.get("/connections", async (c) => c.json({ items: await run(c, (tx) => connections(tx, c.get("me").clientIds)) }));

me.get("/summary", async (c) => {
  const { clientId } = c.get("me");
  const out = await run(c, async (tx) => {
    const today = dhakaToday();
    const [r] = await tx<Record<string, any>[]>`
      SELECT c.id, c.code, c.name, c.phone, c.address, c.email, c.pppoe_username::text AS pppoe, c.status, c.client_type, c.is_blocked,
             c.is_inactive, c.due_paisa, c.advance_paisa, c.discount_paisa, to_char(c.expires_on, 'YYYY-MM-DD') AS expires_on,
             (c.expires_on - ${today}::date) AS days_left,
             c.expires_on > (date_trunc('month', ${today}::date) + interval '1 month - 1 day')::date AS past_month_end,
             pk.id AS package_id, pk.name AS package_name, pk.price_paisa, pk.display_speed_mbps,
             t.partial_due_cap_paisa, COALESCE(mp.vat_enabled, false) AS vat_enabled, COALESCE(mp.vat_percent, 0)::float AS vat_percent
      FROM clients c JOIN packages pk ON pk.id = c.package_id JOIN tenants t ON t.id = c.tenant_id
      LEFT JOIN merchant_profiles mp ON mp.tenant_id = c.tenant_id
      WHERE c.id = ${clientId} AND c.deleted_at IS NULL`;
    if (!r) throw E.auth();
    const [live] = await tx<Record<string, any>[]>`
      SELECT started_at, last_seen_at, rx_bps, tx_bps, host(assigned_ip) AS ip FROM open_sessions
      WHERE client_id = ${clientId} ORDER BY last_seen_at DESC LIMIT 1`;
    const [router] = await tx<{ poll_reachable: boolean | null }[]>`
      SELECT r.poll_reachable FROM routers r JOIN clients c ON c.router_id = r.id WHERE c.id = ${clientId}`;
    const [onu] = await tx<{ rx_power_dbm: number | null; status: string }[]>`
      SELECT rx_power_dbm, status FROM olt_onus WHERE client_id = ${clientId} ORDER BY updated_at DESC LIMIT 1`;
    const [use] = await tx<{ down: string; up: string }[]>`
      SELECT download_bytes::text AS down, upload_bytes::text AS up FROM bandwidth_daily_aggregates WHERE client_id = ${clientId} AND day = ${today}::date`;
    const [paid] = await tx`
      SELECT 1 FROM payments WHERE client_id = ${clientId} AND billing_month = ${today.slice(0, 7)} AND NOT COALESCE(is_reversed, false) LIMIT 1`;

    // Same formula as rechargeClientV2: Payable = (Bill − Discount) + VAT − Advance.
    const bill = Number(r.price_paisa);
    const discount = Math.min(bill, Number(r.discount_paisa));
    const vat = r.vat_enabled && r.vat_percent > 0 ? Math.round(((bill - discount) * r.vat_percent) / 100) : 0;
    const advance = Number(r.advance_paisa);
    const noBill = r.client_type === "free";
    return {
      connectionId: r.id, code: r.code, name: r.name, phone: r.phone, address: r.address, email: r.email, pppoeUsername: r.pppoe,
      lineStatus: r.is_blocked || r.status === "blocked" ? "blocked" : r.is_inactive || ["inactive", "disabled", "left"].includes(r.status) ? "inactive" : r.status === "expired" ? "expired" : "active",
      clientType: r.client_type,
      // No poll from the ISP's router means unknown, never "offline".
      online: live ? true : router?.poll_reachable ? false : null,
      onlineSince: live?.started_at ?? null,
      ip: live?.ip ?? null,
      // open_sessions is written from the customer's side: rx = their download, tx = their upload.
      downloadBps: live?.rx_bps != null ? Number(live.rx_bps) : null,
      uploadBps: live?.tx_bps != null ? Number(live.tx_bps) : null,
      speedAt: live?.last_seen_at ?? null,
      onuRxDbm: onu?.rx_power_dbm ?? null,
      onuStatus: onu?.status ?? null,
      todayDownBytes: use ? Number(use.down) : null,
      todayUpBytes: use ? Number(use.up) : null,
      packageId: r.package_id, packageName: r.package_name, speedMbps: r.display_speed_mbps,
      billPaisa: noBill ? 0 : bill, discountPaisa: noBill ? 0 : discount, vatPaisa: noBill ? 0 : vat, advancePaisa: advance,
      duePaisa: Number(r.due_paisa),
      payablePaisa: noBill ? 0 : Math.max(0, bill - discount + vat - advance),
      partialDueCapPaisa: Number(r.partial_due_cap_paisa),
      paidThisMonth: Boolean(paid),
      // Rule 6 in rechargeClientV2: the line already runs past this month, so up to one bill goes to Advance.
      monthCovered: !paid && r.status === "active" && Number(r.due_paisa) === 0 && r.past_month_end === true,
      expiresOn: r.expires_on, daysLeft: r.days_left,
      features: await features(tx),
      connectionCount: c.get("me").clientIds.length,
      serverTime: new Date().toISOString(),
    };
  });
  return c.json(out);
});

/** Fresh reading from the ISP's MikroTik, at most once every 4 seconds per connection. */
const sampledAt = new Map<string, number>();
me.get("/live", async (c) => {
  const { tenantId, clientId } = c.get("me");
  const now = Date.now();
  if (now - (sampledAt.get(clientId) ?? 0) >= 4000) {
    if (sampledAt.size > 5000) sampledAt.clear();
    sampledAt.set(clientId, now);
    await run(c, (tx) => sampleClientLiveTraffic(tx, tenantId, clientId, c.get("deps").kek)).catch(() => {});
  }
  const row = await run(c, async (tx) => {
    await need(tx, "usage");
    const [r] = await tx<{ down: string | null; up: string | null; at: string }[]>`
      SELECT rx_bps::text AS down, tx_bps::text AS up, last_seen_at AS at FROM open_sessions WHERE client_id = ${clientId} ORDER BY last_seen_at DESC LIMIT 1`;
    if (r) return { ...r, online: true };
    const [router] = await tx<{ poll_reachable: boolean | null }[]>`
      SELECT r.poll_reachable FROM routers r JOIN clients c ON c.router_id = r.id WHERE c.id = ${clientId}`;
    // An unreachable router means we do not know, never "offline".
    return { down: null, up: null, at: null, online: router?.poll_reachable ? false : null };
  });
  return c.json({ online: row.online, downloadBps: row?.down != null ? Number(row.down) : null, uploadBps: row?.up != null ? Number(row.up) : null, at: row?.at ?? null });
});

me.get("/usage", async (c) => {
  const id = c.get("me").clientId;
  return c.json(await run(c, async (tx) => {
    await need(tx, "usage");
    const daily = await tx<{ day: string; down: string; up: string }[]>`
      SELECT to_char(day, 'YYYY-MM-DD') AS day, download_bytes::text AS down, upload_bytes::text AS up
      FROM bandwidth_daily_aggregates WHERE client_id = ${id} AND day > ${dhakaToday()}::date - 31 ORDER BY day`;
    const monthly = await tx<{ month: string; down: string; up: string }[]>`
      SELECT to_char(day, 'YYYY-MM') AS month, SUM(download_bytes)::text AS down, SUM(upload_bytes)::text AS up
      FROM bandwidth_daily_aggregates WHERE client_id = ${id} AND day > ${dhakaToday()}::date - 366 GROUP BY 1 ORDER BY 1`;
    const sessions = await tx<{ start: string; end: string | null; ip: string; down: string; up: string }[]>`
      SELECT started_at AS start, NULL::timestamptz AS end, host(assigned_ip) AS ip, download_bytes::text AS down, upload_bytes::text AS up
      FROM open_sessions WHERE client_id = ${id}
      UNION ALL
      SELECT * FROM (SELECT started_at, ended_at, host(assigned_ip), download_bytes::text, upload_bytes::text
                     FROM ip_sessions WHERE client_id = ${id} AND ended_at IS NOT NULL ORDER BY started_at DESC LIMIT 40) h
      ORDER BY start DESC`;
    const n = <T extends { down: string; up: string }>(r: T) => ({ ...r, down: Number(r.down), up: Number(r.up) });
    return { daily: daily.map(n), monthly: monthly.map(n), sessions: sessions.map(n) };
  }));
});

/* ───────── Money ───────── */

me.get("/payments", async (c) => {
  const id = c.get("me").clientId;
  return c.json(await run(c, async (tx) => {
    await need(tx, "paymentHistory");
    const items = await tx`
      SELECT id, amount_paisa::float8 AS "amountPaisa", discount_paisa::float8 AS "discountPaisa", vat_paisa::float8 AS "vatPaisa", method,
             trx_id AS "trxId", receipt_no AS "receiptNo", billing_month AS "billingMonth", received_at AS "paidAt",
             COALESCE(is_reversed, false) AS reversed
      FROM payments WHERE client_id = ${id} ORDER BY received_at DESC LIMIT 60`;
    const claims = claimEngine()
      ? await tx`
          SELECT id, provider AS method, trx_id AS "trxId", claimed_amount_paisa::float8 AS "amountPaisa", pay_mode AS "payMode", status,
                 review_note AS note, created_at AS "createdAt"
          FROM portal_payment_claims WHERE client_id = ${id} AND status IN ('pending', 'rejected') ORDER BY created_at DESC LIMIT 20`
      : [];
    return { items, claims };
  }));
});

me.get("/payments/:id", async (c) => {
  const { clientId } = c.get("me");
  return c.json(await run(c, async (tx) => {
    await need(tx, "invoices");
    const [p] = await tx`
      SELECT p.id, p.amount_paisa::float8 AS "amountPaisa", p.discount_paisa::float8 AS "discountPaisa", p.vat_paisa::float8 AS "vatPaisa",
             p.method, p.trx_id AS "trxId", p.receipt_no AS "receiptNo", p.billing_month AS "billingMonth", p.received_at AS "paidAt",
             COALESCE(p.is_reversed, false) AS reversed, c.name AS "clientName", c.code AS "clientCode", c.pppoe_username::text AS "pppoeUsername",
             c.phone, c.address, pk.name AS "packageName",
             COALESCE(NULLIF(mp.company_name, ''), t.name) AS "ispName", mp.business_address AS "ispAddress", mp.support_phone AS "ispPhone",
             mp.invoice_footer_note AS "footer"
      FROM payments p JOIN clients c ON c.id = p.client_id JOIN packages pk ON pk.id = c.package_id JOIN tenants t ON t.id = p.tenant_id
      LEFT JOIN merchant_profiles mp ON mp.tenant_id = t.id
      WHERE p.id = ${uuid(c.req.param("id"))} AND p.client_id = ${clientId}`;
    if (!p) throw E.notFound();
    return p;
  }));
});

me.get("/pay/options", async (c) => c.json(await run(c, async (tx) => {
  await need(tx, "onlinePayment");
  const numbers = claimEngine()
    ? await tx`
        SELECT provider, phone_number AS "phoneNumber", label FROM send_money_numbers
        WHERE active AND provider IN ('bkash', 'nagad') ORDER BY provider, created_at`
    : [];
  return { numbers };
})));

me.post(
  "/pay/claim",
  json(z.object({
    provider: z.enum(["bkash", "nagad"]),
    trxId: z.string().trim().regex(/^[A-Za-z0-9]{6,32}$/),
    senderNumber: z.string().trim().max(20).optional(),
    payMode: z.enum(["recharge", "due"]),
    amountPaisa: z.number().int().min(100).max(1_000_000_000),
  })),
  async (c) => {
    const b = c.req.valid("json");
    const submit = claimEngine();
    if (!submit) throw E.off();
    const sender = b.senderNumber ? normalizeBdPhone(b.senderNumber) : null;
    if (b.senderNumber && !sender) throw new AppError(400, "BAD_PHONE", "মোবাইল নম্বরটি সঠিক নয়", "That mobile number is not valid");
    const { tenantId, clientId } = c.get("me");
    const res = await run(c, async (tx) => {
      await need(tx, "onlinePayment");
      return submit(tx, { tenantId, clientId, provider: b.provider, trxId: b.trxId, senderNumber: sender, payMode: b.payMode, amountPaisa: b.amountPaisa });
    }).catch((e: unknown) => {
      const code = (e as { code?: string }).code;
      if (code === "duplicate" || code === "23505") throw new AppError(409, "TRX_USED", "এই TrxID আগেই ব্যবহার হয়েছে", "This TrxID has already been used");
      if (code === "too_many") throw new AppError(429, "TOO_MANY", "আগের পেমেন্টগুলো যাচাই হচ্ছে। অফিসে যোগাযোগ করুন", "Your earlier payments are still being checked. Please contact the office");
      throw e;
    });
    return c.json({ status: res.status }, 201);
  },
);

me.post("/voucher/check", json(z.object({ code: z.string().trim().min(3).max(32) })), async (c) => {
  const { tenantId, clientId } = c.get("me");
  const r = await run(c, async (tx) => {
    const [cl] = await tx<{ bill: number }[]>`
      SELECT GREATEST(0, pk.price_paisa - c.discount_paisa)::float8 AS bill FROM clients c JOIN packages pk ON pk.id = c.package_id WHERE c.id = ${clientId}`;
    return redeemOfferVoucher(tx, { tenantId, clientId, code: c.req.valid("json").code, billPaisa: cl?.bill ?? 0, door: "client_app", commitRedeem: false });
  });
  if (!r.ok) {
    if (r.locked) throw new AppError(423, "VOUCHER_LOCKED", "৩ বার ভুল হওয়ায় ভাউচার লক হয়েছে। অফিসে যোগাযোগ করুন", "Vouchers are locked after 3 wrong tries. Please contact the office");
    if (/1 offer voucher/.test(r.error)) throw new AppError(409, "VOUCHER_MONTH", "এক মাসে একটি ভাউচারই ব্যবহার করা যায়", "Only one voucher can be used per month");
    throw new AppError(400, "VOUCHER_BAD", "ভাউচারটি ভুল, ব্যবহৃত বা মেয়াদোত্তীর্ণ", "This voucher is wrong, used or expired");
  }
  return c.json({ discountPaisa: r.discountPaisa });
});

/* ───────── Support tickets ───────── */

const ticketCols = (tx: Tx) => tx`
  tk.id, tk.ticket_no AS "ticketNo", tk.subject, tk.status, tp.name AS topic, tk.created_at AS "createdAt", tk.closed_at AS "closedAt"`;

me.get("/tickets", async (c) => c.json(await run(c, async (tx) => {
  await need(tx, "tickets");
  const topics = await tx`SELECT id, name FROM ticket_topics WHERE NOT COALESCE(is_new_connection, false) ORDER BY name`;
  const items = await tx`
    SELECT ${ticketCols(tx)} FROM tickets tk JOIN ticket_topics tp ON tp.id = tk.topic_id
    WHERE tk.client_id = ${c.get("me").clientId} AND tk.deleted_at IS NULL ORDER BY tk.created_at DESC LIMIT 50`;
  return { topics, items };
})));

me.post(
  "/tickets",
  json(z.object({ topicId: z.string().uuid(), body: z.string().trim().min(3).max(2000) })),
  async (c) => {
    const b = c.req.valid("json");
    const { tenantId, clientId } = c.get("me");
    const id = await run(c, async (tx) => {
      await need(tx, "tickets");
      const [topic] = await tx<{ name: string }[]>`SELECT name FROM ticket_topics WHERE id = ${b.topicId}`;
      if (!topic) throw E.notFound();
      const [open] = await tx<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM tickets WHERE client_id = ${clientId} AND status NOT IN ('resolved', 'closed') AND deleted_at IS NULL`;
      if (open!.n >= 5) throw new AppError(429, "TOO_MANY_TICKETS", "আপনার ৫টি টিকেট খোলা আছে। আগে সেগুলোর উত্তর দেখুন", "You already have 5 open tickets. Please check those first");
      const t = await createTicket(tx, tenantId, null, { clientId, topicId: b.topicId, subject: b.body.split("\n")[0]!.slice(0, 120), ticketSource: "portal", body: b.body });
      return t.id;
    });
    return c.json({ id }, 201);
  },
);

const ownTicket = async (tx: Tx, id: string, clientId: string) => {
  const [t] = await tx<Record<string, unknown>[]>`
    SELECT ${ticketCols(tx)}, COALESCE(tk.close_comment, tk.resolution_note) AS "closeNote"
    FROM tickets tk JOIN ticket_topics tp ON tp.id = tk.topic_id
    WHERE tk.id = ${uuid(id)} AND tk.client_id = ${clientId} AND tk.deleted_at IS NULL`;
  if (!t) throw E.notFound();
  return t;
};

me.get("/tickets/:id", async (c) => c.json(await run(c, async (tx) => {
  await need(tx, "tickets");
  const t = await ownTicket(tx, c.req.param("id"), c.get("me").clientId);
  // Internal staff notes are never selected here.
  const messages = await tx`
    SELECT m.id, m.body, m.created_at AS "createdAt", (m.author_id IS NOT NULL) AS "fromStaff", u.name AS "authorName"
    FROM ticket_messages m LEFT JOIN users u ON u.id = m.author_id
    WHERE m.ticket_id = ${t["id"] as string} AND m.kind = 'reply' ORDER BY m.created_at`;
  return { ...t, messages };
})));

const closedTicket = () => new AppError(409, "TICKET_CLOSED", "টিকেটটি বন্ধ হয়ে গেছে", "This ticket is closed");

me.post("/tickets/:id/reply", json(z.object({ body: z.string().trim().min(1).max(2000) })), async (c) => {
  await run(c, async (tx) => {
    await need(tx, "tickets");
    const t = await ownTicket(tx, c.req.param("id"), c.get("me").clientId);
    if (t["status"] === "closed") throw closedTicket();
    await addTicketMessage(tx, c.get("me").tenantId, null, t["id"] as string, "reply", c.req.valid("json").body);
  });
  return c.json({ ok: true }, 201);
});

me.post("/tickets/:id/close", json(z.object({ comment: z.string().trim().min(1).max(500) })), async (c) => {
  await run(c, async (tx) => {
    const t = await ownTicket(tx, c.req.param("id"), c.get("me").clientId);
    if (t["status"] === "closed") throw closedTicket();
    await setTicketStatus(tx, c.get("me").tenantId, null, t["id"] as string, "closed", `Closed by customer: ${c.req.valid("json").comment}`);
  });
  return c.json({ ok: true });
});

/* ───────── Packages, notices, offers, referrals, profile ───────── */

me.get("/packages", async (c) => c.json(await run(c, async (tx) => {
  await need(tx, "packageList");
  const { tenantId, clientId } = c.get("me");
  const list = await getEligiblePackagesForClient(tx, tenantId, clientId);
  const [pending] = await tx`
    SELECT r.id, p.name AS "packageName", r.created_at AS "createdAt" FROM package_change_requests r JOIN packages p ON p.id = r.to_package_id
    WHERE r.client_id = ${clientId} AND r.status = 'pending' ORDER BY r.created_at DESC LIMIT 1`;
  return {
    items: list.filter((p) => p.active).map((p) => ({ id: p.id, name: p.name, pricePaisa: Number(p.pricePaisa), speedMbps: p.displaySpeedMbps, bdixMbps: p.bdixSpeedMbps })),
    pending: pending ?? null,
  };
})));

me.post("/packages/request", json(z.object({ packageId: z.string().uuid() })), async (c) => {
  const { tenantId, clientId } = c.get("me");
  const to = c.req.valid("json").packageId;
  await run(c, async (tx) => {
    await need(tx, "packageChange");
    const [cl] = await tx<{ package_id: string }[]>`SELECT package_id FROM clients WHERE id = ${clientId} FOR UPDATE`;
    if (cl?.package_id === to) throw new AppError(409, "SAME_PACKAGE", "আপনি এই প্যাকেজেই আছেন", "You are already on this package");
    if (!(await getEligiblePackagesForClient(tx, tenantId, clientId)).some((p) => p.id === to && p.active)) throw E.notFound();
    const [dup] = await tx`SELECT 1 FROM package_change_requests WHERE client_id = ${clientId} AND status = 'pending'`;
    if (dup) throw new AppError(409, "REQUEST_PENDING", "আগের অনুরোধটি এখনো দেখা হচ্ছে", "Your earlier request is still being reviewed");
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO package_change_requests (tenant_id, client_id, from_package_id, to_package_id)
      VALUES (${tenantId}, ${clientId}, ${cl!.package_id}, ${to}) RETURNING id`;
    await appendActivity(tx, tenantId, { actorId: null, action: "portal.package_change_requested", entity: "package_change_request", entityId: r!.id, diff: { clientId, toPackageId: to } });
  });
  return c.json({ ok: true }, 201);
});

me.get("/feed", async (c) => c.json(await run(c, async (tx) => {
  const f = await features(tx);
  const notices = f.notices ? await tx`SELECT id, title, body, created_at AS "createdAt" FROM portal_bulletins WHERE active ORDER BY created_at DESC LIMIT 30` : [];
  const offers = f.offers
    ? await tx`SELECT id, title, description, price_paisa::float8 AS "pricePaisa", package_id AS "packageId" FROM portal_offers WHERE active ORDER BY created_at DESC LIMIT 20`
    : [];
  return { notices, offers };
})));

me.get("/referrals", async (c) => c.json(await run(c, async (tx) => {
  const id = c.get("me").clientId;
  const [cl] = await tx<{ code: string }[]>`SELECT code FROM clients WHERE id = ${id}`;
  const items = await tx<{ earnedPaisa: number }[]>`
    SELECT r.id, split_part(c.name, ' ', 1) AS name, r.status, r.awarded_bonus_paisa::float8 AS "earnedPaisa", r.created_at AS "createdAt"
    FROM referral_links r JOIN clients c ON c.id = r.referred_client_id WHERE r.referrer_client_id = ${id} ORDER BY r.created_at DESC LIMIT 50`;
  return { code: cl!.code, earnedPaisa: items.reduce((s, r) => s + r.earnedPaisa, 0), items };
})));

me.patch(
  "/profile",
  json(z.object({ email: z.union([z.literal(""), z.string().trim().email().max(120)]).optional(), altPhone: z.string().trim().max(20).optional() })),
  async (c) => {
    const b = c.req.valid("json");
    const alt = b.altPhone ? normalizeBdPhone(b.altPhone) : null;
    if (b.altPhone && !alt) throw new AppError(400, "BAD_PHONE", "মোবাইল নম্বরটি সঠিক নয়", "That mobile number is not valid");
    const { tenantId, clientId } = c.get("me");
    await run(c, async (tx) => {
      await need(tx, "profileEdit");
      await tx`
        UPDATE clients SET email = CASE WHEN ${b.email !== undefined} THEN ${b.email || null} ELSE email END,
               alt_phone = CASE WHEN ${b.altPhone !== undefined} THEN ${alt} ELSE alt_phone END, version = version + 1
        WHERE id = ${clientId}`;
      await appendActivity(tx, tenantId, { actorId: null, action: "customer_app.profile_updated", entity: "client", entityId: clientId, diff: { fields: Object.keys(b) } });
    });
    return c.json({ ok: true });
  },
);

me.get("/profile", async (c) => c.json(await run(c, async (tx) => {
  const [p] = await tx`
    SELECT code, name, phone, alt_phone AS "altPhone", email, address, pppoe_username::text AS "pppoeUsername" FROM clients WHERE id = ${c.get("me").clientId}`;
  return p!;
})));

me.post("/password", json(z.object({ currentPassword: z.string().min(1).max(128), newPassword })), async (c) => {
  const b = c.req.valid("json");
  const { tenantId, clientId, sessionId } = c.get("me");
  const out = await run(c, async (tx) => {
    await need(tx, "passwordChange");
    const [a] = await tx<LoginRow[]>`
      SELECT c.id, c.phone, a.password_hash, COALESCE(a.locked_until > now(), false) AS locked
      FROM clients c LEFT JOIN customer_app_accounts a ON a.client_id = c.id WHERE c.id = ${clientId}`;
    let ok = false;
    if (a?.password_hash) ok = await verifyPassword(b.currentPassword, a.password_hash);
    else {
      const [s] = await tx<{ pppoe_password_enc: Buffer }[]>`SELECT pppoe_password_enc FROM client_secrets WHERE client_id = ${clientId}`;
      ok = Boolean(s) && decrypt(s!.pppoe_password_enc, await tenantDek(tx, tenantId, c.get("deps").kek)).toString("utf8") === b.currentPassword;
    }
    if (!ok) return false;
    await setAppPassword(tx, tenantId, clientId, b.newPassword, sessionId);
    return true;
  });
  if (!out) throw new AppError(403, "WRONG_PASSWORD", "বর্তমান পাসওয়ার্ড সঠিক নয়", "Your current password is wrong");
  return c.json({ ok: true });
});

/* ───────── Speed test: real bytes between this phone and the ISP's server ───────── */

const CHUNK = new Uint8Array(64 * 1024);
for (let i = 0; i < CHUNK.length; i += 65_536) crypto.getRandomValues(CHUNK.subarray(i, i + 65_536));

me.get("/speedtest/down", (c) => {
  let left = Math.min(Math.max(Number(c.req.query("bytes")) || 0, 65_536), 50_000_000);
  return new Response(
    new ReadableStream({
      pull(ctrl) {
        const n = Math.min(left, CHUNK.length);
        ctrl.enqueue(CHUNK.slice(0, n));
        left -= n;
        if (left <= 0) ctrl.close();
      },
    }),
    { headers: { "content-type": "application/octet-stream", "cache-control": "no-store", "content-encoding": "identity" } },
  );
});
me.post("/speedtest/up", async (c) => {
  let bytes = 0;
  const reader = c.req.raw.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > 50_000_000) {
      await reader.cancel();
      break;
    }
  }
  return c.json({ bytes });
});

/* ───────── Remote router: the customer's side of consent ───────── */

interface RemoteRow { id: string; status: string; agent_token: string; expires_at: Date }
const remoteCols = (tx: Tx) => tx`
  s.id, s.status, s.requested_by_name AS "staffName", s.requested_by_role AS "staffRole", s.reason, s.ttl_minutes AS "ttlMinutes",
  s.gateway_ip AS "gatewayIp", s.router_brand AS "routerBrand", s.created_at AS "createdAt", s.started_at AS "startedAt",
  s.ended_at AS "endedAt", s.ended_by AS "endedBy", s.expires_at AS "expiresAt",
  COALESCE(NULLIF(mp.company_name, ''), t.name) AS "ispName"`;

me.get("/remote", async (c) => {
  const { clientId } = c.get("me");
  const items = await run(c, async (tx) => {
    await tx`
      UPDATE remote_router_sessions SET status = 'expired', ended_at = COALESCE(ended_at, expires_at), ended_by = COALESCE(ended_by, 'expired')
      WHERE client_id = ${clientId} AND status IN ('pending', 'allowed', 'active') AND expires_at <= now()`;
    return tx<{ id: string; status: string }[]>`
      SELECT ${remoteCols(tx)} FROM remote_router_sessions s JOIN tenants t ON t.id = s.tenant_id LEFT JOIN merchant_profiles mp ON mp.tenant_id = t.id
      WHERE s.client_id = ${clientId} ORDER BY s.created_at DESC LIMIT 20`;
  });
  const current = items.find((s) => ["pending", "allowed", "active"].includes(s.status)) ?? null;
  return c.json({
    current: current ? { ...current, connected: hasTunnelAgent(current.id) } : null,
    history: items.filter((s) => s !== current),
    serverTime: new Date().toISOString(),
  });
});

const PRIVATE_IP = /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/;

const ownSession = async (tx: Tx, id: string, clientId: string) => {
  const [s] = await tx<RemoteRow[]>`
    SELECT id, status, agent_token, expires_at FROM remote_router_sessions WHERE id = ${uuid(id)} AND client_id = ${clientId} FOR UPDATE`;
  if (!s) throw E.notFound();
  return s;
};

/** Only this call hands out the tunnel key, and only to the signed-in customer who pressed Allow. */
me.post(
  "/remote/:id/allow",
  json(z.object({
    gatewayIp: z.string().trim().regex(PRIVATE_IP).refine((v) => v.split(".").every((o) => Number(o) <= 255)),
    routerBrand: z.string().trim().max(60).optional(),
  })),
  async (c) => {
    const b = c.req.valid("json");
    const { tenantId, clientId } = c.get("me");
    const s = await run(c, async (tx) => {
      const s = await ownSession(tx, c.req.param("id"), clientId);
      if (!["pending", "allowed", "active"].includes(s.status) || s.expires_at.getTime() <= Date.now()) throw E.sessionOver();
      await tx`
        UPDATE remote_router_sessions SET status = CASE WHEN status = 'pending' THEN 'allowed' ELSE status END,
               allowed_at = COALESCE(allowed_at, now()), gateway_ip = ${b.gatewayIp}, router_brand = COALESCE(${b.routerBrand ?? null}, router_brand)
        WHERE id = ${s.id}`;
      await appendActivity(tx, tenantId, { actorId: null, action: "remote_router.allowed", entity: "client", entityId: clientId, diff: { sessionId: s.id, gatewayIp: b.gatewayIp, routerBrand: b.routerBrand ?? null, via: "customer_app" } });
      return s;
    });
    return c.json({ agentToken: s.agent_token, expiresAt: s.expires_at, serverTime: new Date().toISOString() });
  },
);

for (const [path, status, action] of [["deny", "denied", "remote_router.denied"], ["stop", "ended", "remote_router.customer_stopped"]] as const) {
  me.post(`/remote/:id/${path}`, async (c) => {
    const { tenantId, clientId } = c.get("me");
    const id = await run(c, async (tx) => {
      const s = await ownSession(tx, c.req.param("id"), clientId);
      if (["pending", "allowed", "active"].includes(s.status)) {
        await tx`UPDATE remote_router_sessions SET status = ${status}, ended_at = now(), ended_by = 'customer' WHERE id = ${s.id}`;
        await appendActivity(tx, tenantId, { actorId: null, action, entity: "client", entityId: clientId, diff: { sessionId: s.id, via: "customer_app" } });
      }
      return s.id;
    });
    closeTunnelSession(id);
    return c.json({ ok: true });
  });
}

customerApp.route("/me", me);

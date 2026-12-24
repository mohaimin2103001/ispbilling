import { createHmac, timingSafeEqual } from "node:crypto";
import { decrypt } from "@isp/crypto";
import {
  addTicketMessage,
  cancelOwnStoreOrder,
  ClaimError,
  createTicket,
  customerStoreOrders,
  customerStoreProducts,
  placeStoreOrder,
  pushClientSecretLive,
  rechargeClientV2,
  redeemOfferVoucher,
  storeIsOpen,
  submitPortalClaim,
  tenantTx,
} from "@isp/db";
import { dhakaToday, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv, Deps } from "../context.js";
import { clearHits, hit, rateLimit } from "../lib/rate-limit.js";
import { tenantDek } from "../secrets.js";

/**
 * Subscriber self-care portal (hosted expire page).
 * - Knowing a PPPoE username shows the bill only.
 * - Tickets and payment history need the connection password.
 * - Nothing here can extend a line without proof of money or a valid voucher.
 */
export const publicPortal = new Hono<AppEnv>();

const PORTAL_SESSION_MS = 30 * 60_000;
const LOGIN_TRIES = 5;
const LOGIN_WINDOW_MS = 15 * 60_000;

const Who = {
  pppoe: z.string().trim().min(1).max(64),
  slug: z.string().trim().max(80).optional(),
};

async function findClient(deps: Deps, pppoe: string, slug: string | undefined) {
  const rows = await deps.sql<{ client_id: string; tenant_id: string; slug: string; client_name: string; allow_tickets: boolean }[]>`
    SELECT * FROM public_find_client(${pppoe}, ${slug || null})`;
  if (!rows[0]) throw new HTTPException(404, { message: "Subscriber not found" });
  if (rows.length > 1) {
    throw new HTTPException(409, { message: "More than one ISP has this username. Open the link your own ISP gave you" });
  }
  return rows[0];
}

/* ───────── Short portal session: signed, not stored, bound to one subscriber ───────── */

const portalKey = (kek: Buffer) => createHmac("sha256", kek).update("portal-session-v1").digest();
const sign = (kek: Buffer, body: string) => createHmac("sha256", portalKey(kek)).update(body).digest("base64url");

function issuePortalToken(kek: Buffer, tenantId: string, clientId: string) {
  const expiresAt = Date.now() + PORTAL_SESSION_MS;
  const body = `${tenantId}.${clientId}.${expiresAt}`;
  return { token: `${body}.${sign(kek, body)}`, expiresAt: new Date(expiresAt).toISOString() };
}

function portalUser(c: Context<AppEnv>): { tenantId: string; clientId: string } {
  const raw = c.req.header("x-portal-token") ?? "";
  const cut = raw.lastIndexOf(".");
  const body = raw.slice(0, cut);
  const given = Buffer.from(raw.slice(cut + 1));
  const want = Buffer.from(sign(c.get("deps").kek, body));
  const [tenantId, clientId, exp] = body.split(".");
  if (cut < 1 || given.length !== want.length || !timingSafeEqual(given, want) || !tenantId || !clientId || Number(exp) < Date.now()) {
    throw new HTTPException(401, { message: "Please sign in with your connection password" });
  }
  return { tenantId, clientId };
}

/* ───────── Bill lookup and payment (no password) ───────── */

publicPortal.get("/expire-lookup", rateLimit("portal-lookup", 60, 60_000), async (c) => {
  const pppoe = (c.req.query("pppoe") ?? "").trim();
  if (!pppoe) throw new HTTPException(400, { message: "pppoe username required" });
  const deps = c.get("deps");
  const who = await findClient(deps, pppoe, c.req.query("slug")?.trim());
  return c.json(await snapshot(deps, pppoe, who));
});

async function snapshot(deps: Deps, pppoe: string, who: { slug: string; tenant_id: string; client_id: string }) {
  const [row] = await deps.sql`SELECT * FROM public_expire_lookup(${pppoe}, ${who.slug})`;
  const { tenantId: _t, clientId: _c, ...safe } = (row ?? {}) as Record<string, unknown>;
  const extra = await tenantTx(deps.sql, { tenantId: who.tenant_id }, async (tx) => ({
    payTo: await tx`
      SELECT provider, phone_number AS "phoneNumber", label FROM send_money_numbers
      WHERE active AND provider IN ('bkash', 'nagad') ORDER BY provider, created_at`,
    // Paid by hand and checked by the office: the portal shows where to pay, it cannot confirm these.
    otherWays: await tx`
      SELECT provider, phone_number AS "number", label AS name, NULL AS instructions, NULL AS qr FROM send_money_numbers WHERE active AND provider = 'rocket'
      UNION ALL
      SELECT provider, account_number, account_name, instructions, qr_data_url FROM payment_gateways
      WHERE enabled AND provider IN ('rocket', 'upay', 'bangla_qr') ORDER BY 1`,
    pendingClaims: (await tx<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM portal_payment_claims WHERE client_id = ${who.client_id} AND status = 'pending'`)[0]?.n ?? 0,
  }));
  return { ...safe, slug: who.slug, ...extra };
}

publicPortal.post(
  "/expire-pay",
  rateLimit("portal-pay", 12, 60_000),
  zValidator("json", z.object({
    ...Who,
    payMode: z.enum(["recharge", "due"]).default("recharge"),
    method: z.enum(["bkash", "nagad", "voucher"]),
    trxId: z.string().trim().regex(/^[A-Za-z0-9]{6,32}$/, "TrxID must be 6 to 32 letters and digits").optional(),
    senderNumber: z.string().trim().regex(/^(\+?88)?01[3-9]\d{8}$/, "Enter a valid Bangladesh mobile number").optional(),
    amountTaka: z.number().positive().max(1_000_000).optional(),
    voucherCode: z.string().trim().min(4).max(32).optional(),
  })),
  async (c) => {
    const b = c.req.valid("json");
    const deps = c.get("deps");
    const who = await findClient(deps, b.pppoe, b.slug);
    const ctx = { tenantId: who.tenant_id };

    if (b.method === "voucher") {
      if (!b.voucherCode) throw new HTTPException(400, { message: "Enter the voucher code" });
      const paid = await payByVoucher(deps, who.tenant_id, who.client_id, b.voucherCode);
      return c.json({ status: "paid", payment: paid, snapshot: await snapshot(deps, b.pppoe, who) }, 201);
    }

    if (!b.trxId) throw new HTTPException(400, { message: "Enter the TrxID from your payment message" });
    if (!b.senderNumber) throw new HTTPException(400, { message: "Enter the number you sent the money from" });
    if (!b.amountTaka) throw new HTTPException(400, { message: "Enter the amount you sent" });
    if (b.payMode === "due" && Number(((await snapshot(deps, b.pppoe, who)) as { duePaisa?: string }).duePaisa ?? 0) <= 0) {
      throw new HTTPException(409, { message: "Nothing is due on this connection. Choose recharge instead" });
    }
    const out = await tenantTx(deps.sql, ctx, (tx) =>
      submitPortalClaim(tx, {
        tenantId: who.tenant_id,
        clientId: who.client_id,
        provider: b.method as "bkash" | "nagad",
        trxId: b.trxId!,
        senderNumber: b.senderNumber!,
        payMode: b.payMode,
        amountPaisa: takaToPaisa(b.amountTaka!),
      })).catch((e: unknown) => {
      if (e instanceof ClaimError) throw new HTTPException(e.code === "too_many" ? 429 : 409, { message: e.message });
      throw e;
    });
    if (out.status === "paid" && out.payment.reactivated) await reconnect(deps, who.tenant_id, who.client_id);
    return c.json({ ...out, snapshot: await snapshot(deps, b.pppoe, who) }, out.status === "paid" ? 201 : 202);
  },
);

/** Best effort: the reconnect job is already queued in the same transaction as the payment. */
const reconnect = (deps: Deps, tenantId: string, clientId: string) =>
  tenantTx(deps.sql, { tenantId }, (tx) => pushClientSecretLive(tx, tenantId, clientId, deps.kek)).catch(() => {});

async function payByVoucher(deps: Deps, tenantId: string, clientId: string, code: string) {
  // First check on its own, so a wrong code is counted and committed. Three wrong codes lock the subscriber.
  const check = await tenantTx(deps.sql, { tenantId }, async (tx) => {
    const [cl] = await tx<{ bill: string }[]>`
      SELECT GREATEST(0, p.price_paisa - c.discount_paisa)::text AS bill
      FROM clients c JOIN packages p ON p.id = c.package_id WHERE c.id = ${clientId}`;
    const billPaisa = Number(cl?.bill ?? 0);
    const r = await redeemOfferVoucher(tx, { tenantId, clientId, code, billPaisa, door: "portal", commitRedeem: false });
    return { r, billPaisa };
  });
  if (!check.r.ok) throw new HTTPException(check.r.locked ? 423 : 400, { message: check.r.error });
  if (check.r.discountPaisa < check.billPaisa) {
    throw new HTTPException(400, { message: "This voucher covers only part of the bill. Use it at the office together with your payment" });
  }
  const today = dhakaToday();
  const r = (await tenantTx(deps.sql, { tenantId }, async (tx) => {
    const [owner] = await tx<{ id: string }[]>`
      SELECT id FROM users WHERE role = 'merchant' AND active ORDER BY created_at LIMIT 1`;
    if (!owner) throw new HTTPException(500, { message: "Merchant owner not configured" });
    return rechargeClientV2(tx, {
      tenantId,
      clientId,
      collectorId: owner.id,
      billingMonth: today.slice(0, 7),
      paymentMethodUi: "cash",
      paidAmountPaisa: 0,
      voucherCode: code,
      voucherDoor: "portal",
      paymentDate: today,
      idempotencyKey: `portal-voucher:${clientId}:${crypto.randomUUID()}`,
    });
  }).catch((e: unknown) => {
    if (e instanceof HTTPException) throw e;
    if (e instanceof Error && /positive/.test(e.message)) {
      throw new HTTPException(409, { message: "This month is already paid. Keep the voucher for next month" });
    }
    if (e instanceof Error && !("code" in e)) throw new HTTPException(400, { message: e.message });
    throw e;
  })) as { paymentId: string; totalCollectedPaisa: number; newExpiresOn: string | null; newDuePaisa: number; reactivated: boolean };
  if (r.reactivated) await reconnect(deps, tenantId, clientId);
  return {
    paymentId: r.paymentId,
    amountPaidPaisa: r.totalCollectedPaisa,
    newExpiresOn: r.newExpiresOn,
    newDuePaisa: r.newDuePaisa,
    reactivated: r.reactivated,
  };
}

/* ───────── Account area (connection password) ───────── */

publicPortal.post(
  "/portal-login",
  rateLimit("portal-verify", 20, 60_000),
  zValidator("json", z.object({ ...Who, password: z.string().min(1).max(128) })),
  async (c) => {
    const b = c.req.valid("json");
    const deps = c.get("deps");
    const who = await findClient(deps, b.pppoe, b.slug);
    const key = `portal-login:${who.client_id}`;
    const wait = hit(deps, key, LOGIN_TRIES, LOGIN_WINDOW_MS);
    if (wait) throw new HTTPException(429, { message: `Too many wrong passwords. Try again in ${Math.ceil(wait / 60)} minute(s)` });
    const ok = await tenantTx(deps.sql, { tenantId: who.tenant_id }, async (tx) => {
      const [s] = await tx<{ pppoe_password_enc: Buffer }[]>`
        SELECT pppoe_password_enc FROM client_secrets WHERE client_id = ${who.client_id}`;
      if (!s) return false;
      const stored = decrypt(s.pppoe_password_enc, await tenantDek(tx, who.tenant_id, deps.kek));
      const digest = (v: string | Buffer) => createHmac("sha256", portalKey(deps.kek)).update(v).digest();
      return stored.length > 0 && timingSafeEqual(digest(stored), digest(b.password));
    });
    if (!ok) throw new HTTPException(403, { message: "Wrong connection password" });
    clearHits(deps, key);
    c.header("Cache-Control", "no-store");
    return c.json({ ...issuePortalToken(deps.kek, who.tenant_id, who.client_id), clientName: who.client_name });
  },
);

publicPortal.get("/portal-account", async (c) => {
  const u = portalUser(c);
  const out = await tenantTx(c.get("deps").sql, { tenantId: u.tenantId }, async (tx) => {
    const [cl] = await tx<{ allow_tickets: boolean }[]>`
      SELECT COALESCE((SELECT allow_tickets FROM portal_feature_settings WHERE tenant_id = c.tenant_id), true) AS allow_tickets
      FROM clients c WHERE c.id = ${u.clientId} AND c.deleted_at IS NULL`;
    if (!cl) throw new HTTPException(404, { message: "Subscriber not found" });
    const payments = await tx`
      SELECT id, receipt_no AS "receiptNo", amount_paisa AS "amountPaisa", method, trx_id AS "trxId",
             received_at AS "receivedAt", is_reversed AS "isReversed"
      FROM payments WHERE client_id = ${u.clientId} ORDER BY received_at DESC LIMIT 24`;
    const claims = await tx`
      SELECT id, provider, trx_id AS "trxId", claimed_amount_paisa AS "claimedAmountPaisa", status,
             review_note AS "reviewNote", created_at AS "createdAt"
      FROM portal_payment_claims WHERE client_id = ${u.clientId} ORDER BY created_at DESC LIMIT 10`;
    const topics = cl.allow_tickets
      ? await tx`SELECT id, name, team, sla_hours AS "slaHours" FROM ticket_topics WHERE COALESCE(is_new_connection, false) = false ORDER BY name`
      : [];
    const tickets = cl.allow_tickets
      ? await tx`
          SELECT tk.id, tk.ticket_no AS "ticketNo", tk.subject, tk.status, tp.name AS topic,
                 COALESCE(tk.team, tp.team) AS team, tk.created_at AS "createdAt",
                 COALESCE((SELECT jsonb_agg(jsonb_build_object('id', m.id, 'body', m.body, 'createdAt', m.created_at,
                                            'fromStaff', m.author_id IS NOT NULL) ORDER BY m.created_at)
                           FROM ticket_messages m WHERE m.ticket_id = tk.id AND m.kind = 'reply'), '[]'::jsonb) AS messages
          FROM tickets tk LEFT JOIN ticket_topics tp ON tp.id = tk.topic_id
          WHERE tk.client_id = ${u.clientId} AND tk.deleted_at IS NULL
          ORDER BY tk.created_at DESC LIMIT 30`
      : [];
    return { allowTickets: cl.allow_tickets, payments, claims, topics, tickets };
  });
  c.header("Cache-Control", "no-store");
  return c.json(out);
});

async function assertTicketsAllowed(deps: Deps, tenantId: string) {
  const [s] = await tenantTx(deps.sql, { tenantId }, (tx) => tx<{ allow_tickets: boolean }[]>`
    SELECT allow_tickets FROM portal_feature_settings WHERE tenant_id = ${tenantId}`);
  if (s && !s.allow_tickets) throw new HTTPException(403, { message: "Portal tickets are turned off by your ISP" });
}

publicPortal.post(
  "/portal-tickets",
  rateLimit("portal-ticket", 10, 10 * 60_000),
  zValidator("json", z.object({
    topicId: z.string().uuid(),
    subject: z.string().trim().min(3).max(200),
    body: z.string().trim().max(4000).optional(),
  })),
  async (c) => {
    const u = portalUser(c);
    const b = c.req.valid("json");
    await assertTicketsAllowed(c.get("deps"), u.tenantId);
    const created = await tenantTx(c.get("deps").sql, { tenantId: u.tenantId }, (tx) =>
      createTicket(tx, u.tenantId, null, {
        clientId: u.clientId,
        topicId: b.topicId,
        subject: b.subject,
        ticketSource: "portal",
        ...(b.body ? { body: b.body } : {}),
      }));
    return c.json(created, 201);
  },
);

publicPortal.post(
  "/portal-tickets/:id/reply",
  rateLimit("portal-ticket-reply", 30, 10 * 60_000),
  zValidator("param", z.object({ id: z.string().uuid() })),
  zValidator("json", z.object({ body: z.string().trim().min(1).max(4000) })),
  async (c) => {
    const u = portalUser(c);
    const { id } = c.req.valid("param");
    await assertTicketsAllowed(c.get("deps"), u.tenantId);
    await tenantTx(c.get("deps").sql, { tenantId: u.tenantId }, async (tx) => {
      const [own] = await tx`SELECT 1 FROM tickets WHERE id = ${id} AND client_id = ${u.clientId} AND deleted_at IS NULL`;
      if (!own) throw new HTTPException(404, { message: "Ticket not found" });
      await addTicketMessage(tx, u.tenantId, null, id, "reply", c.req.valid("json").body);
    });
    return c.json({ ok: true }, 201);
  },
);

/* ───────── Store ───────── */

publicPortal.get("/portal-store", async (c) => {
  const u = portalUser(c);
  const out = await tenantTx(c.get("deps").sql, { tenantId: u.tenantId }, async (tx) => {
    const open = await storeIsOpen(tx, u.tenantId);
    return { open, products: open ? await customerStoreProducts(tx, u.tenantId) : [], orders: await customerStoreOrders(tx, u.clientId) };
  });
  c.header("Cache-Control", "no-store");
  return c.json(out);
});

publicPortal.post(
  "/portal-store/orders",
  rateLimit("portal-order", 10, 10 * 60_000),
  zValidator("json", z.object({
    lines: z.array(z.object({ productId: z.string().uuid(), qty: z.number().int().min(1).max(50) })).min(1).max(30),
    note: z.string().trim().max(300).optional(),
  })),
  async (c) => {
    const u = portalUser(c);
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, { tenantId: u.tenantId }, (tx) =>
      placeStoreOrder(tx, { ...u, lines: b.lines, note: b.note ?? null, idempotencyKey: c.req.header("idempotency-key")?.slice(0, 80) ?? null }));
    return c.json(out, 201);
  },
);

publicPortal.post(
  "/portal-store/orders/:id/cancel",
  zValidator("param", z.object({ id: z.string().uuid() })),
  async (c) => {
    const u = portalUser(c);
    await tenantTx(c.get("deps").sql, { tenantId: u.tenantId }, (tx) => cancelOwnStoreOrder(tx, u.tenantId, u.clientId, c.req.valid("param").id));
    return c.json({ ok: true });
  },
);

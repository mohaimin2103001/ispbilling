import { addTicketMessage, collectPaymentV2, createTicket, pushClientSecretLive, rechargeClientV2, tenantTx } from "@isp/db";
import { dhakaToday, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import type { AppEnv, Deps } from "./context.js";
import { csrfOriginCheck, isAllowedWebOrigin, requireAuth } from "./middleware.js";
import { auth } from "./routes/auth.js";
import { billing } from "./routes/billing.js";
import { clearedBilling } from "./routes/cleared-billing.js";
import { clients } from "./routes/clients.js";
import { clientsV2 } from "./routes/clients-v2.js";
import { cti } from "./routes/cti.js";
import { customerApp } from "./routes/customer-app.js";
import { dec14Modules } from "./routes/dec14-modules.js";
import { hooks } from "./routes/hooks.js";
import { mikrotik } from "./routes/mikrotik.js";
import { network } from "./routes/network.js";
import { online } from "./routes/online.js";
import { activity, trash } from "./routes/ops.js";
import { employees } from "./routes/employees.js";
import { accounts, inventory, sms } from "./routes/ops2.js";
import { bankAccounts } from "./routes/bank-accounts.js";
import { alerts } from "./routes/alerts.js";
import { packages } from "./routes/packages.js";
import { payments } from "./routes/payments.js";
import { platformOps } from "./routes/platform-ops.js";
import { profileSettings } from "./routes/profile-settings.js";
import { remoteTunnelMerchant, remoteTunnelPublic } from "./routes/remote-tunnel.js";
import { reports } from "./routes/reports.js";
import { resellers } from "./routes/resellers.js";
import { tickets } from "./routes/tickets.js";

export function createApp(deps: Deps) {
  const app = new Hono<AppEnv>();

  app.use("*", secureHeaders());
  app.use(
    "*",
    cors({
      origin: (origin) => (isAllowedWebOrigin(origin, deps.webOrigin) ? origin : null),
      credentials: true,
      allowHeaders: ["content-type", "authorization", "idempotency-key", "x-device-id", "x-super-admin-key"],
    }),
  );
  app.use("*", async (c, next) => {
    c.set("deps", deps);
    c.header("x-request-id", c.req.header("x-request-id") ?? crypto.randomUUID());
    await next();
  });
  app.use("*", csrfOriginCheck);

  app.get("/health", async (c) => {
    await deps.sql`SELECT 1`;
    return c.json({ ok: true });
  });

  app.route("/v1/auth", auth);

  const merchant = new Hono<AppEnv>();
  merchant.use("*", requireAuth);
  merchant.route("/clients", clientsV2);
  merchant.route("/clients", clients);
  merchant.route("/packages", packages);
  merchant.route("/billing", billing);
  merchant.route("/billing", clearedBilling);
  merchant.route("/", mikrotik);
  merchant.route("/alerts", alerts);
  merchant.route("/online", online);
  merchant.route("/", network);
  merchant.route("/payments", payments);
  merchant.route("/tickets", tickets);
  merchant.route("/trash", trash);
  merchant.route("/activity", activity);
  merchant.route("/employees", employees);
  merchant.route("/inventory", inventory);
  merchant.route("/accounts", accounts);
  merchant.route("/accounts", bankAccounts);
  merchant.route("/sms", sms);
  merchant.route("/", profileSettings);
  merchant.route("/reports", reports);
  merchant.route("/resellers", resellers);
  merchant.route("/cti", cti);
  merchant.route("/", dec14Modules);
  merchant.route("/", platformOps);
  merchant.route("/remote-tunnel", remoteTunnelMerchant);
  app.route("/v1/merchant", merchant);
  app.route("/v1/public/remote-tunnel", remoteTunnelPublic);
  app.route("/v1/customer", customerApp);

  // §17 Hosted Expire Page public subscriber lookup + Quick Pay (scoped by PPPoE username + tenant slug)
  app.get("/v1/public/expire-lookup", async (c) => {
    const pppoe = (c.req.query("pppoe") ?? "").trim();
    const slug = (c.req.query("slug") ?? "").trim();
    if (!pppoe) throw new HTTPException(400, { message: "pppoe username required" });
    const rows = await deps.sql<{
      clientId: string;
      tenantId: string;
      clientName: string;
      status: string;
      duePaisa: string;
      monthlyBillPaisa: string;
      expiresOn: string | null;
      companyName: string | null;
      supportPhone: string | null;
      brandColor: string | null;
      defaultLang: string | null;
    }[]>`SELECT * FROM public_expire_lookup(${pppoe}, ${slug || null})`;
    if (!rows[0]) throw new HTTPException(404, { message: "Subscriber not found" });
    const { tenantId: _t, clientId: _c, ...safe } = rows[0];
    return c.json(safe);
  });

  app.post(
    "/v1/public/expire-pay",
    zValidator("json", z.object({
      pppoe: z.string().trim().min(1).max(64),
      slug: z.string().trim().max(80).optional(),
      method: z.enum(["bkash_personal", "nagad_personal", "gateway"]).default("bkash_personal"),
      payMode: z.enum(["recharge", "due"]).default("recharge"),
      amountTaka: z.number().positive().max(10_000_000).optional(),
      voucherCode: z.string().trim().max(16).nullable().optional(),
      trxId: z.string().trim().max(64).nullable().optional(),
    })),
    async (c) => {
      const b = c.req.valid("json");
      const rows = await deps.sql<{
        clientId: string;
        tenantId: string;
        clientName: string;
        status: string;
        duePaisa: string;
        monthlyBillPaisa: string;
      }[]>`SELECT * FROM public_expire_lookup(${b.pppoe}, ${b.slug || null})`;
      const target = rows[0];
      if (!target) throw new HTTPException(404, { message: "Subscriber not found" });

      const today = dhakaToday();
      const out = await tenantTx(deps.sql, { tenantId: target.tenantId }, async (tx) => {
        const [owner] = await tx<{ id: string }[]>`
          SELECT id FROM users WHERE role = 'merchant' AND active = true ORDER BY created_at ASC LIMIT 1`;
        if (!owner) throw new HTTPException(500, { message: "Merchant owner not configured" });

        if (b.payMode === "due") {
          const amtPaisa = b.amountTaka !== undefined ? takaToPaisa(b.amountTaka) : Number(target.duePaisa);
          if (amtPaisa <= 0) throw new HTTPException(400, { message: "No due balance to pay" });
          const res = await collectPaymentV2(tx, {
            tenantId: target.tenantId,
            clientId: target.clientId,
            amountPaisa: amtPaisa,
            method: b.method === "nagad_personal" ? "nagad" : b.method === "gateway" ? "gateway" : "bkash",
            channel: b.method === "gateway" ? "gateway" : "pay_system",
            collectorId: owner.id,
            trxId: b.trxId ?? `EXP-${Date.now().toString().slice(-6)}`,
            paymentDate: today,
            idempotencyKey: `exp-due:${target.clientId}:${crypto.randomUUID()}`,
            mode: "due",
          });
          return {
            paymentId: res.paymentId,
            amountPaidPaisa: amtPaisa,
            newExpiresOn: res.newExpiresOn,
            newDuePaisa: res.remainingDuePaisa,
            reactivated: res.reactivated,
          };
        }

        const billPaisa = Math.max(0, Number(target.monthlyBillPaisa));
        const paidPaisa = b.amountTaka !== undefined ? takaToPaisa(b.amountTaka) : billPaisa;
        const r = await rechargeClientV2(tx, {
          tenantId: target.tenantId,
          clientId: target.clientId,
          collectorId: owner.id,
          billingMonth: today.slice(0, 7),
          paymentMethodUi: b.method,
          paidAmountPaisa: paidPaisa,
          voucherCode: b.voucherCode ?? null,
          voucherDoor: "portal",
          trxId: b.trxId ?? `EXP-${Date.now().toString().slice(-6)}`,
          paymentDate: today,
          idempotencyKey: `exp-rch:${target.clientId}:${crypto.randomUUID()}`,
        });
        if ((r as any).reactivated) {
          try { await pushClientSecretLive(tx, target.tenantId, target.clientId, deps.kek); } catch { /* outbox */ }
        }
        return {
          paymentId: (r as any).paymentId,
          amountPaidPaisa: (r as any).totalCollectedPaisa,
          newExpiresOn: (r as any).newExpiresOn,
          newDuePaisa: (r as any).newDuePaisa,
          reactivated: Boolean((r as any).reactivated),
        };
      });

      const refreshed = await deps.sql`SELECT * FROM public_expire_lookup(${b.pppoe}, ${b.slug || null})`;
      const { tenantId: _t, clientId: _c, ...safeSnapshot } = (refreshed[0] ?? {}) as Record<string, unknown>;
      return c.json({ ok: true, ...out, snapshot: safeSnapshot }, 201);
    },
  );

  /* ── Public Customer Portal Tickets (Item 4.6: auto-assign Team by Topic + public thread only) ── */
  app.get("/v1/public/portal-tickets", async (c) => {
    const pppoe = (c.req.query("pppoe") ?? "").trim();
    if (!pppoe) throw new HTTPException(400, { message: "pppoe is required" });
    const rows = await deps.sql<{
      id: string | null;
      tenantId: string;
      clientId: string;
      allowTickets: boolean;
      ticketNo: string | null;
      subject: string | null;
      status: string | null;
      topic: string | null;
      team: string | null;
      createdAt: string | null;
    }[]>`SELECT * FROM portal_client_tickets(${pppoe})`;
    if (!rows.length) throw new HTTPException(404, { message: "Subscriber not found" });
    const meta = rows[0]!;
    if (!meta.allowTickets) throw new HTTPException(403, { message: "Portal tickets disabled for this ISP" });
    const topics = await tenantTx(deps.sql, { tenantId: meta.tenantId }, (tx) =>
      tx`SELECT id, name, team, sla_hours AS "slaHours" FROM ticket_topics WHERE COALESCE(is_new_connection, false) = false ORDER BY name`);
    const ticketsOut = await Promise.all(
      rows
        .filter((r) => r.id !== null)
        .map(async (r) => {
          const msgs = await tenantTx(deps.sql, { tenantId: meta.tenantId }, (tx) => tx`
            SELECT id, body, created_at AS "createdAt"
            FROM ticket_messages
            WHERE ticket_id = ${r.id!} AND kind = 'reply'
            ORDER BY created_at ASC`);
          return { ...r, messages: msgs };
        }),
    );
    return c.json({ allowTickets: meta.allowTickets, topics, items: ticketsOut });
  });

  app.post(
    "/v1/public/portal-tickets",
    zValidator("json", z.object({
      pppoe: z.string().trim().min(1).max(64),
      topicId: z.string().uuid(),
      subject: z.string().trim().min(3).max(200),
      body: z.string().trim().max(4000).optional(),
    })),
    async (c) => {
      const b = c.req.valid("json");
      const rows = await deps.sql<{ tenantId: string; clientId: string; allowTickets: boolean }[]>`
        SELECT DISTINCT "tenantId", "clientId", "allowTickets" FROM portal_client_tickets(${b.pppoe}) LIMIT 1`;
      const meta = rows[0];
      if (!meta) throw new HTTPException(404, { message: "Subscriber not found" });
      if (!meta.allowTickets) throw new HTTPException(403, { message: "Portal tickets disabled" });
      const created = await tenantTx(deps.sql, { tenantId: meta.tenantId }, (tx) =>
        createTicket(tx, meta.tenantId, null, {
          clientId: meta.clientId,
          topicId: b.topicId,
          subject: b.subject,
          ticketSource: "portal",
          ...(b.body ? { body: b.body } : {}),
        }),
      );
      return c.json(created, 201);
    },
  );

  app.post(
    "/v1/public/portal-tickets/:id/reply",
    zValidator("json", z.object({
      pppoe: z.string().trim().min(1).max(64),
      body: z.string().trim().min(1).max(4000),
    })),
    async (c) => {
      const ticketId = c.req.param("id");
      const b = c.req.valid("json");
      const rows = await deps.sql<{ tenantId: string; clientId: string }[]>`
        SELECT DISTINCT "tenantId", "clientId" FROM portal_client_tickets(${b.pppoe}) WHERE id = ${ticketId} LIMIT 1`;
      const meta = rows[0];
      if (!meta) throw new HTTPException(404, { message: "Ticket not found for subscriber" });
      await tenantTx(deps.sql, { tenantId: meta.tenantId }, (tx) =>
        addTicketMessage(tx, meta.tenantId, null, ticketId, "reply", b.body),
      );
      return c.json({ ok: true }, 201);
    },
  );

  // Machine-to-machine, authenticated by HMAC signature instead of a session.
  app.route("/v1/hooks", hooks);

  // RFC 9457 problem+json; never leak internals.
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return c.json({ type: "about:blank", title: err.message, status: err.status }, err.status);
    }
    console.error(err);
    return c.json({ type: "about:blank", title: "internal error", status: 500 }, 500);
  });
  app.notFound((c) => c.json({ type: "about:blank", title: "not found", status: 404 }, 404));

  return app;
}

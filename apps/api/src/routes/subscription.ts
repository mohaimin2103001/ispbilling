import { appendActivity, getEntitlements, listPlans, PlatformError, quotePlan, tenantTx } from "@isp/db";
import { normalizeBdMobile, planCyclePaisa, planMonthlyPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { CodedError } from "../lib/errors.js";
import { requirePermission } from "../middleware.js";

/** A merchant's own plan, payments to AutoNovaQ, notices and support requests. */
export const subscription = new Hono<AppEnv>();

const ownerOnly = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get("user").role !== "merchant") throw new CodedError(403, "owner_only", "Only the merchant owner can open this");
  await next();
});

subscription.get("/subscription", ownerOnly, async (c) => {
  const user = c.get("user");
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const ent = (await getEntitlements(tx, user.tenantId))!;
    const plans = await listPlans(tx);
    const [t] = await tx<{ plan_capacity: number | null; billing_cycle: string }[]>`SELECT plan_capacity, billing_cycle FROM tenants WHERE id = ${user.tenantId}`;
    const [usage] = await tx`
      SELECT (SELECT count(*)::int FROM clients WHERE deleted_at IS NULL) AS clients,
             (SELECT count(*)::int FROM users WHERE active AND role NOT IN ('merchant', 'reseller', 'sub_reseller', 'retailer')) AS staff,
             (SELECT count(*)::int FROM users WHERE active AND role IN ('reseller', 'sub_reseller', 'retailer')) AS resellers,
             (SELECT count(*)::int FROM branches) AS branches,
             (SELECT count(*)::int FROM routers) AS routers`;
    const payments = await tx`
      SELECT id, description, kind, amount_paisa::float8 AS "amountPaisa", status, method, trx_id AS "trxId", created_at AS "createdAt",
             paid_at AS "paidAt", period_end AS "periodEnd", review_note AS "reviewNote"
      FROM platform_payments ORDER BY created_at DESC LIMIT 30`;
    const [s] = await tx`
      SELECT bkash_number AS "bkashNumber", nagad_number AS "nagadNumber", bank_details AS "bankDetails",
             support_phone AS "supportPhone", support_whatsapp AS "supportWhatsapp", support_email AS "supportEmail" FROM platform_settings`;
    const chosen = plans.find((p) => p.code === ent.chosenPlanCode);
    const [packs] = await tx<{ paisa: number }[]>`
      SELECT COALESCE(SUM(c.price_paisa * s.quantity), 0)::float8 AS paisa
      FROM merchant_extra_services s JOIN extra_services_catalog c ON c.code = s.service_code
      WHERE s.tenant_id = ${user.tenantId} AND s.active AND c.billing_cycle = 'monthly'`;
    return {
      ...ent,
      planCapacity: t!.plan_capacity,
      billingCycle: t!.billing_cycle,
      monthlyPaisa: chosen ? planMonthlyPaisa(chosen, t!.plan_capacity) : null,
      packsMonthlyPaisa: packs!.paisa,
      usage,
      payments,
      payTo: s,
      plans: plans.filter((p) => p.isPublic),
    };
  });
  return c.json(out);
});

const Payment = z.object({
  method: z.enum(["bkash", "nagad", "bank"]),
  trxId: z.string().trim().min(4).max(40).regex(/^[A-Za-z0-9-]+$/),
  senderNumber: z.string().trim().max(20).optional(),
});
const Request = z.discriminatedUnion("kind", [
  Payment.extend({ kind: z.literal("plan"), planCode: z.string().max(30), capacity: z.number().int().min(1).max(50_000).optional(), cycle: z.enum(["monthly", "yearly"]) }),
  Payment.extend({ kind: z.literal("service"), serviceCode: z.string().max(40), quantity: z.number().int().min(1).max(100).default(1) }),
  Payment.extend({ kind: z.literal("sms"), amountTaka: z.number().int().min(100).max(500_000) }),
]);

/** "I have paid": the amount always comes from our own prices, and nothing is switched on until we confirm the money. */
subscription.post("/subscription/payments", ownerOnly, requirePermission("settings.manage"), zValidator("json", Request), async (c) => {
  const user = c.get("user");
  const b = c.req.valid("json");
  const sender = b.senderNumber ? normalizeBdMobile(b.senderNumber) : null;
  if (b.method !== "bank" && !sender) throw new CodedError(400, "phone_invalid", "Enter the mobile number the money was sent from");
  const trx = b.trxId.toUpperCase();
  try {
    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [open] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM platform_payments WHERE status = 'pending'`;
      if (open!.n >= 5) throw new CodedError(409, "too_many", "You already have payments waiting to be checked");
      let amount: number;
      let description: string;
      let extra: { plan?: string; capacity?: number | null; cycle?: string; service?: string; quantity?: number } = {};
      if (b.kind === "plan") {
        const plan = (await listPlans(tx, true)).find((p) => p.code === b.planCode);
        if (!plan) throw new CodedError(404, "plan_unknown", "Unknown plan");
        const quote = quotePlan(plan, b.capacity ?? null, b.cycle);
        const [used] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM clients WHERE deleted_at IS NULL`;
        if (quote.capacity !== null && used!.n > quote.capacity) {
          throw new CodedError(409, "capacity_too_small", `You have ${used!.n} clients; this plan holds ${quote.capacity}`);
        }
        // Packs billed by the month are renewed together with the plan.
        const [packs] = await tx<{ paisa: number }[]>`
          SELECT COALESCE(SUM(c.price_paisa * s.quantity), 0)::float8 AS paisa
          FROM merchant_extra_services s JOIN extra_services_catalog c ON c.code = s.service_code
          WHERE s.tenant_id = ${user.tenantId} AND s.active AND c.billing_cycle = 'monthly'`;
        amount = quote.totalPaisa + planCyclePaisa(packs!.paisa, b.cycle);
        description = `${plan.name} plan, ${b.cycle}${plan.pricing === "sliding" ? `, ${quote.capacity} clients` : ""}`;
        extra = { plan: plan.code, capacity: quote.capacity, cycle: b.cycle };
      } else if (b.kind === "service") {
        const [cat] = await tx<{ name: string; price_paisa: string; stackable: boolean }[]>`
          SELECT name, price_paisa, stackable FROM extra_services_catalog WHERE code = ${b.serviceCode} AND active`;
        if (!cat || Number(cat.price_paisa) <= 0) throw new CodedError(404, "service_unknown", "Unknown service");
        const qty = cat.stackable ? b.quantity : 1;
        amount = Number(cat.price_paisa) * qty;
        description = `${cat.name}${qty > 1 ? ` x${qty}` : ""}`;
        extra = { service: b.serviceCode, quantity: qty };
      } else {
        amount = b.amountTaka * 100;
        description = "SMS balance";
      }
      const [r] = await tx<{ id: string }[]>`
        INSERT INTO platform_payments (tenant_id, amount_paisa, description, status, kind, plan_code, capacity, billing_cycle, service_code, quantity, method, trx_id, sender_number, requested_by)
        VALUES (${user.tenantId}, ${amount}, ${description}, 'pending', ${b.kind}, ${extra.plan ?? null}, ${extra.capacity ?? null}, ${extra.cycle ?? null},
                ${extra.service ?? null}, ${extra.quantity ?? null}, ${b.method}, ${trx}, ${sender}, ${user.userId}) RETURNING id`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId, action: "subscription.payment_sent", entity: "platform_payment", entityId: r!.id, diff: { description, amountPaisa: amount, method: b.method, trxId: trx },
      });
      return { id: r!.id, amountPaisa: amount, status: "pending" };
    });
    return c.json(row, 201);
  } catch (e) {
    if (e instanceof PlatformError) throw new CodedError(400, "not_for_sale", e.message);
    if ((e as { code?: string }).code === "23505") throw new CodedError(409, "trx_used", "This transaction ID was already sent");
    throw e;
  }
});

/** Notices from AutoNovaQ for this merchant's plan. */
subscription.get("/announcements", async (c) => {
  const user = c.get("user");
  const items = await c.get("deps").sql`
    SELECT id, title_en AS "titleEn", title_bn AS "titleBn", body_en AS "bodyEn", body_bn AS "bodyBn", level
    FROM announcements
    WHERE starts_at <= now() AND (ends_at IS NULL OR ends_at > now()) AND (plan_codes IS NULL OR ${user.entitlements.planCode} = ANY (plan_codes))
    ORDER BY (level = 'critical') DESC, starts_at DESC LIMIT 3`;
  return c.json({ items });
});

subscription.get("/platform-support", ownerOnly, async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const tickets = await tx<{ id: string }[]>`
      SELECT id, subject, priority, status, created_at AS "createdAt", updated_at AS "updatedAt" FROM platform_tickets ORDER BY updated_at DESC LIMIT 50`;
    const messages = await tx<{ ticketId: string }[]>`
      SELECT id, ticket_id AS "ticketId", from_platform AS "fromPlatform", author_name AS "authorName", body, created_at AS "createdAt"
      FROM platform_ticket_messages WHERE ticket_id = ANY (${tickets.map((t) => t.id)}::uuid[]) ORDER BY id`;
    return tickets.map((t) => ({ ...t, messages: messages.filter((m) => m.ticketId === t.id) }));
  });
  return c.json({ items });
});

subscription.post(
  "/platform-support",
  ownerOnly,
  zValidator("json", z.object({ subject: z.string().trim().min(3).max(150), body: z.string().trim().min(3).max(5000), priority: z.enum(["normal", "urgent"]).default("normal") })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const id = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [n] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM platform_tickets WHERE status <> 'closed'`;
      if (n!.n >= 20) throw new CodedError(409, "too_many", "Please close a finished request first");
      const [t] = await tx<{ id: string }[]>`
        INSERT INTO platform_tickets (tenant_id, subject, priority, created_by) VALUES (${user.tenantId}, ${b.subject}, ${b.priority}, ${user.userId}) RETURNING id`;
      await tx`INSERT INTO platform_ticket_messages (tenant_id, ticket_id, author_name, body) VALUES (${user.tenantId}, ${t!.id}, ${user.name}, ${b.body})`;
      return t!.id;
    });
    return c.json({ id }, 201);
  },
);

subscription.post(
  "/platform-support/:id/reply",
  ownerOnly,
  zValidator("json", z.object({ body: z.string().trim().min(1).max(5000) })),
  async (c) => {
    const user = c.get("user");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const r = await tx`UPDATE platform_tickets SET status = 'open', updated_at = now() WHERE id = ${c.req.param("id")}`;
      if (!r.count) throw new CodedError(404, "not_found", "Not found");
      await tx`INSERT INTO platform_ticket_messages (tenant_id, ticket_id, author_name, body) VALUES (${user.tenantId}, ${c.req.param("id")}, ${user.name}, ${c.req.valid("json").body})`;
    });
    return c.json({ ok: true });
  },
);

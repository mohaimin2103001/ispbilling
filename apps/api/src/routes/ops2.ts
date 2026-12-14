import { addExpense, createItemType, DEFAULT_SMS_TEMPLATES, expenseMonth, getCashBalancePaisa, markSmsFailed, monthlyProfitReport, monthSummary, moveStock, profitByType, queueSms, sendTemplated, SMS_TEMPLATE_VARIABLES, stockReport, tenantTx, walletBalance } from "@isp/db";
import { renderTemplate, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";

const dup = (e: unknown) => {
  if (e && typeof e === "object" && "code" in e && e.code === "23505") throw new HTTPException(409, { message: "already exists" });
  throw e;
};
const fail = (e: Error): never => {
  if (/insufficient/.test(e.message)) throw new HTTPException(422, { message: e.message });
  if (/not found|invalid|2 levels|empty/.test(e.message)) throw new HTTPException(422, { message: e.message });
  throw e;
};

/* ───────── Inventory ───────── */
export const inventory = new Hono<AppEnv>();

inventory.get("/stock", requirePermission("inventory.view"), async (c) =>
  c.json({ items: await tenantTx(c.get("deps").sql, c.get("user"), (tx) => stockReport(tx)) }));

inventory.post("/types", requirePermission("inventory.manage"), zValidator("json", z.object({
  name: z.string().trim().min(1).max(80),
  unit: z.enum(["pcs", "meter", "packet", "box"]),
  parentId: z.string().uuid().optional(),
  lowStockAt: z.number().nonnegative().optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const id = await tenantTx(c.get("deps").sql, u, (tx) =>
    createItemType(tx, u.tenantId, { name: b.name, unit: b.unit, ...(b.parentId ? { parentId: b.parentId } : {}), ...(b.lowStockAt !== undefined ? { lowStockAt: b.lowStockAt } : {}) }),
  ).catch((e: Error) => (e.message.includes("2 levels") ? fail(e) : dup(e)));
  return c.json({ id }, 201);
});

inventory.post("/move", requirePermission("inventory.manage"), zValidator("json", z.object({
  itemTypeId: z.string().uuid(),
  qty: z.number().positive(),
  reason: z.enum(["purchase", "issue", "sell", "return", "adjust"]),
  unitCostTaka: z.number().nonnegative().optional(),
  sellPriceTaka: z.number().nonnegative().optional(),
  clientId: z.string().uuid().optional(),
  note: z.string().max(200).optional(), // e.g. ONU MAC
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const out = await tenantTx(c.get("deps").sql, u, (tx) => moveStock(tx, u.tenantId, u.userId, {
    itemTypeId: b.itemTypeId, qty: b.qty, reason: b.reason,
    ...(b.unitCostTaka !== undefined ? { unitCostPaisa: takaToPaisa(b.unitCostTaka) } : {}),
    ...(b.sellPriceTaka !== undefined ? { sellPricePaisa: takaToPaisa(b.sellPriceTaka) } : {}),
    ...(b.clientId ? { clientId: b.clientId } : {}), ...(b.note ? { note: b.note } : {}),
  })).catch(fail);
  return c.json(out, 201);
});

inventory.get("/profit", requirePermission("inventory.manage"), async (c) =>
  c.json({ items: await tenantTx(c.get("deps").sql, c.get("user"), (tx) => profitByType(tx)) }));

/* ───────── Accounts ───────── */
export const accounts = new Hono<AppEnv>();
const month = z.string().regex(/^\d{4}-\d{2}$/);

accounts.get("/categories", requirePermission("accounts.view"), async (c) =>
  c.json({ items: await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`SELECT id, name FROM expense_categories ORDER BY name`) }));

accounts.post("/categories", requirePermission("accounts.manage"), zValidator("json", z.object({ name: z.string().trim().min(1).max(60) })), async (c) => {
  const u = c.get("user");
  const [r] = await tenantTx(c.get("deps").sql, u, (tx) => tx<{ id: string }[]>`
    INSERT INTO expense_categories (tenant_id, name) VALUES (${u.tenantId}, ${c.req.valid("json").name}) RETURNING id`).catch(dup);
  return c.json(r, 201);
});

accounts.post("/expenses", requirePermission("accounts.manage"), zValidator("json", z.object({
  categoryId: z.string().uuid(),
  amountTaka: z.number().positive().max(100_000_000),
  spentOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  note: z.string().max(300).optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const id = await tenantTx(c.get("deps").sql, u, (tx) => addExpense(tx, u.tenantId, u.userId, { categoryId: b.categoryId, amountPaisa: takaToPaisa(b.amountTaka), spentOn: b.spentOn, ...(b.note ? { note: b.note } : {}) }));
  return c.json({ id }, 201);
});

accounts.get("/expenses", requirePermission("accounts.view"), zValidator("query", z.object({
  month,
  createdBy: z.string().uuid().optional(),
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  categoryId: z.string().uuid().optional(),
})), async (c) => {
  const q = c.req.valid("query");
  return c.json(await tenantTx(c.get("deps").sql, c.get("user"), (tx) =>
    expenseMonth(tx, q.month, {
      createdBy: q.createdBy ?? null,
      dateFrom: q.dateFrom ?? null,
      dateTo: q.dateTo ?? null,
      categoryId: q.categoryId ?? null,
    }),
  ));
});

accounts.get("/profit", requirePermission("accounts.view"), async (c) => {
  const months = Math.min(36, Math.max(1, Number(c.req.query("months") ?? 12)));
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => monthlyProfitReport(tx, months));
  return c.json({ items });
});

accounts.get("/summary", requirePermission("accounts.view"), zValidator("query", z.object({ month })), async (c) => {
  const u = c.get("user");
  const out = await tenantTx(c.get("deps").sql, u, async (tx) => {
    const sum = await monthSummary(tx, c.req.valid("query").month);
    const cashBalancePaisa = await getCashBalancePaisa(tx, u.tenantId);
    return { ...sum, cashBalancePaisa };
  });
  return c.json(out);
});

/* ───────── SMS ───────── */
export const sms = new Hono<AppEnv>();

sms.get("/wallet", requirePermission("sms.view"), async (c) =>
  c.json(await tenantTx(c.get("deps").sql, c.get("user"), (tx) => walletBalance(tx))));

sms.get("/messages", requirePermission("sms.view"), async (c) =>
  c.json({ items: await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, to_phone AS "to", body, encoding, segments, cost_paisa AS "costPaisa", status, created_at AS "createdAt"
    FROM sms_messages ORDER BY created_at DESC LIMIT 100`) }));

sms.get("/templates", requirePermission("sms.view"), async (c) => {
  const saved = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx<{ key: string; body: string }[]>`
    SELECT key, body FROM sms_templates ORDER BY key ASC`);
  const map = new Map(saved.map((x) => [x.key, x.body]));
  const items = Object.entries(DEFAULT_SMS_TEMPLATES).map(([key, def]) => ({
    key,
    body: map.get(key) ?? def,
    isDefault: !map.has(key),
  }));
  return c.json({ items, variables: SMS_TEMPLATE_VARIABLES });
});

sms.post(
  "/preview",
  requirePermission("sms.view"),
  zValidator("json", z.object({ body: z.string().min(1).max(1000) })),
  async (c) => {
    const sampleVars: Record<string, string | number> = {};
    for (const v of SMS_TEMPLATE_VARIABLES) sampleVars[v.key] = v.sample;
    const rendered = renderTemplate(c.req.valid("json").body, sampleVars);
    return c.json({ rendered });
  },
);

sms.put("/templates/:key", requirePermission("sms.manage"), zValidator("json", z.object({ body: z.string().trim().min(1).max(1000) })), async (c) => {
  const u = c.get("user");
  const key = c.req.param("key");
  if (!/^[a-z_]{3,40}$/.test(key)) throw new HTTPException(400, { message: "invalid template key" });
  await tenantTx(c.get("deps").sql, u, (tx) => tx`
    INSERT INTO sms_templates (tenant_id, key, body) VALUES (${u.tenantId}, ${key}, ${c.req.valid("json").body})
    ON CONFLICT (tenant_id, key) DO UPDATE SET body = EXCLUDED.body`);
  return c.json({ ok: true });
});

sms.post("/send", requirePermission("sms.send"), zValidator("json", z.object({
  to: z.string().max(20),
  body: z.string().trim().min(1).max(1000),
  clientId: z.string().uuid().optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const out = await tenantTx(c.get("deps").sql, u, (tx) => queueSms(tx, u.tenantId, { to: b.to, body: b.body, clientId: b.clientId ?? null })).catch(fail);
  return c.json(out, 201);
});

sms.post("/send-template", requirePermission("sms.send"), zValidator("json", z.object({
  key: z.string().regex(/^[a-z_]{3,40}$/),
  clientId: z.string().uuid(),
  vars: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const out = await tenantTx(c.get("deps").sql, u, (tx) => sendTemplated(tx, u.tenantId, b.key, b.clientId, b.vars)).catch(fail);
  return c.json(out, 201);
});

/** Delivery-report callback target (called by our SMS provider adapter); refunds a failed message once. */
export async function smsDeliveryFailed(sql: Parameters<typeof tenantTx>[0], tenantId: string, messageId: string) {
  return tenantTx(sql, { tenantId }, (tx) => markSmsFailed(tx, tenantId, messageId));
}

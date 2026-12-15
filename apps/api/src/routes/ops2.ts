import { addExpense, appendActivity, createItemType, DEFAULT_SMS_TEMPLATES, expenseMonth, getCashBalancePaisa, markSmsFailed, monthlyProfitReport, monthSummary, moveStock, profitByType, queueSms, sendTemplated, SMS_TEMPLATE_VARIABLES, stockReport, tenantTx, walletBalance } from "@isp/db";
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

inventory.get("/ledger", requirePermission("inventory.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT l.id, t.name AS "itemName", t.unit, l.qty::text, l.reason,
           l.unit_cost_paisa::text AS "unitCostPaisa", l.location_label AS "locationLabel",
           c.name AS "clientName", tech.name AS "technicianName", l.expense_id AS "expenseId",
           l.note, l.created_at AS "createdAt"
    FROM stock_ledger l
    JOIN item_types t ON t.id = l.item_type_id
    LEFT JOIN clients c ON c.id = l.client_id
    LEFT JOIN users tech ON tech.id = l.technician_id
    ORDER BY l.created_at DESC LIMIT 120`);
  return c.json({ items });
});

inventory.post("/types", requirePermission("inventory.manage"), zValidator("json", z.object({
  name: z.string().trim().min(1).max(80),
  unit: z.enum(["pcs", "meter", "packet", "box"]),
  parentId: z.string().uuid().optional(),
  lowStockAt: z.number().nonnegative().optional(),
  categoryKind: z.enum(["general", "fiber", "tj_box", "splitter", "onu", "router"]).optional(),
  tjPorts: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(10), z.literal(12)]).nullable().optional(),
  splitterRatio: z.enum(["1:2", "1:4", "1:8", "1:16"]).nullable().optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const id = await tenantTx(c.get("deps").sql, u, (tx) =>
    createItemType(tx, u.tenantId, {
      name: b.name,
      unit: b.unit,
      ...(b.parentId ? { parentId: b.parentId } : {}),
      ...(b.lowStockAt !== undefined ? { lowStockAt: b.lowStockAt } : {}),
      ...(b.categoryKind ? { categoryKind: b.categoryKind } : {}),
      ...(b.tjPorts !== undefined ? { tjPorts: b.tjPorts } : {}),
      ...(b.splitterRatio !== undefined ? { splitterRatio: b.splitterRatio } : {}),
    }),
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
  technicianId: z.string().uuid().optional(),
  locationLabel: z.string().max(160).optional(),
  ticketId: z.string().uuid().optional(),
  note: z.string().max(200).optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const out = await tenantTx(c.get("deps").sql, u, (tx) => moveStock(tx, u.tenantId, u.userId, {
    itemTypeId: b.itemTypeId, qty: b.qty, reason: b.reason,
    ...(b.unitCostTaka !== undefined ? { unitCostPaisa: takaToPaisa(b.unitCostTaka) } : {}),
    ...(b.sellPriceTaka !== undefined ? { sellPricePaisa: takaToPaisa(b.sellPriceTaka) } : {}),
    ...(b.clientId ? { clientId: b.clientId } : {}),
    ...(b.technicianId ? { technicianId: b.technicianId } : {}),
    ...(b.locationLabel ? { locationLabel: b.locationLabel } : {}),
    ...(b.ticketId ? { ticketId: b.ticketId } : {}),
    ...(b.note ? { note: b.note } : {}),
  })).catch(fail);
  return c.json(out, 201);
});

/* ─── TJ Box & Multi-Splitter Tracking ─── */
inventory.get("/tj-boxes", requirePermission("inventory.view"), async (c) => {
  const data = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const boxes = await tx`
      SELECT b.id, b.box_code AS "boxCode", b.name, b.tj_ports AS "tjPorts",
             b.location_label AS "locationLabel", b.custodian_user_id AS "custodianUserId",
             u.name AS "custodianName", b.notes, b.created_at AS "createdAt"
      FROM inventory_tj_boxes b
      LEFT JOIN users u ON u.id = b.custodian_user_id
      ORDER BY b.created_at DESC`;
    const splitters = await tx`
      SELECT id, tj_box_id AS "tjBoxId", splitter_ratio AS "splitterRatio",
             label, used_ports AS "usedPorts", notes
      FROM inventory_tj_splitters
      ORDER BY created_at ASC`;
    return { boxes, splitters };
  });
  return c.json(data);
});

inventory.post("/tj-boxes", requirePermission("inventory.manage"), zValidator("json", z.object({
  boxCode: z.string().trim().min(1).max(40),
  name: z.string().trim().min(1).max(120),
  tjPorts: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(10), z.literal(12)]),
  locationLabel: z.string().max(160).optional(),
  custodianUserId: z.string().uuid().nullable().optional(),
  notes: z.string().max(300).optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const [row] = await tenantTx(c.get("deps").sql, u, async (tx) => {
    const ins = await tx<{ id: string }[]>`
      INSERT INTO inventory_tj_boxes (tenant_id, box_code, name, tj_ports, location_label, custodian_user_id, notes)
      VALUES (${u.tenantId}, ${b.boxCode}, ${b.name}, ${b.tjPorts}, ${b.locationLabel ?? null}, ${b.custodianUserId ?? null}, ${b.notes ?? null})
      RETURNING id`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "inventory.tj_box_created", entity: "tj_box", entityId: ins[0]!.id, diff: b });
    return ins;
  }).catch(dup);
  return c.json(row, 201);
});

inventory.post("/tj-boxes/:id/splitters", requirePermission("inventory.manage"), zValidator("json", z.object({
  splitterRatio: z.enum(["1:2", "1:4", "1:8", "1:16"]),
  label: z.string().trim().min(1).max(60),
  usedPorts: z.number().int().min(0).max(16).default(0),
  notes: z.string().max(200).optional(),
})), async (c) => {
  const u = c.get("user");
  const tjBoxId = c.req.param("id");
  const b = c.req.valid("json");
  const [row] = await tenantTx(c.get("deps").sql, u, async (tx) => {
    const ins = await tx<{ id: string }[]>`
      INSERT INTO inventory_tj_splitters (tenant_id, tj_box_id, splitter_ratio, label, used_ports, notes)
      VALUES (${u.tenantId}, ${tjBoxId}, ${b.splitterRatio}, ${b.label}, ${b.usedPorts}, ${b.notes ?? null})
      RETURNING id`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "inventory.tj_splitter_added", entity: "tj_box", entityId: tjBoxId, diff: b });
    return ins;
  });
  return c.json(row, 201);
});

/* ─── Serial / MAC Registry + Custodian + Damaged ONU Section ─── */
inventory.get("/devices", requirePermission("inventory.view"), async (c) => {
  const condition = c.req.query("condition") || null;
  const kind = c.req.query("kind") || null;
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT d.id, d.device_kind AS "deviceKind", d.serial_number AS "serialNumber",
           d.mac_address AS "macAddress", d.vendor_model AS "vendorModel",
           d.custodian_user_id AS "custodianUserId", u.name AS "custodianName",
           d.client_id AS "clientId", cl.name AS "clientName", cl.pppoe_username AS "pppoeUsername",
           d.location_label AS "locationLabel", d.condition,
           d.damaged_reason AS "damagedReason", d.damaged_at AS "damagedAt",
           d.notes, d.created_at AS "createdAt"
    FROM inventory_devices d
    LEFT JOIN users u ON u.id = d.custodian_user_id
    LEFT JOIN clients cl ON cl.id = d.client_id
    WHERE (${condition}::text IS NULL OR d.condition = ${condition})
      AND (${kind}::text IS NULL OR d.device_kind = ${kind})
    ORDER BY d.created_at DESC LIMIT 300`);
  return c.json({ items });
});

inventory.post("/devices", requirePermission("inventory.manage"), zValidator("json", z.object({
  deviceKind: z.enum(["onu", "router", "fiber_drum", "splitter", "tj_box", "other"]),
  serialNumber: z.string().max(80).optional(),
  macAddress: z.string().max(32).optional(),
  vendorModel: z.string().max(120).optional(),
  custodianUserId: z.string().uuid().nullable().optional(),
  clientId: z.string().uuid().nullable().optional(),
  locationLabel: z.string().max(160).optional(),
  condition: z.enum(["new", "good", "issued", "damaged", "scrapped"]).default("good"),
  damagedReason: z.string().max(250).optional(),
  notes: z.string().max(300).optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const [row] = await tenantTx(c.get("deps").sql, u, async (tx) => {
    const ins = await tx<{ id: string }[]>`
      INSERT INTO inventory_devices (
        tenant_id, device_kind, serial_number, mac_address, vendor_model,
        custodian_user_id, client_id, location_label, condition, damaged_reason, damaged_at, notes
      )
      VALUES (
        ${u.tenantId}, ${b.deviceKind}, ${b.serialNumber ?? null}, ${b.macAddress ?? null}, ${b.vendorModel ?? null},
        ${b.custodianUserId ?? null}, ${b.clientId ?? null}, ${b.locationLabel ?? null},
        ${b.condition}, ${b.damagedReason ?? null}, ${b.condition === "damaged" ? new Date() : null}, ${b.notes ?? null}
      )
      RETURNING id`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "inventory.device_registered", entity: "inventory_device", entityId: ins[0]!.id, diff: b });
    return ins;
  });
  return c.json(row, 201);
});

inventory.patch("/devices/:id", requirePermission("inventory.manage"), zValidator("json", z.object({
  condition: z.enum(["new", "good", "issued", "damaged", "scrapped"]).optional(),
  custodianUserId: z.string().uuid().nullable().optional(),
  clientId: z.string().uuid().nullable().optional(),
  locationLabel: z.string().max(160).nullable().optional(),
  damagedReason: z.string().max(250).nullable().optional(),
})), async (c) => {
  const u = c.get("user");
  const id = c.req.param("id");
  const b = c.req.valid("json");
  await tenantTx(c.get("deps").sql, u, async (tx) => {
    await tx`
      UPDATE inventory_devices
      SET condition = COALESCE(${b.condition ?? null}, condition),
          custodian_user_id = CASE WHEN ${b.custodianUserId !== undefined} THEN ${b.custodianUserId ?? null}::uuid ELSE custodian_user_id END,
          client_id = CASE WHEN ${b.clientId !== undefined} THEN ${b.clientId ?? null}::uuid ELSE client_id END,
          location_label = CASE WHEN ${b.locationLabel !== undefined} THEN ${b.locationLabel ?? null} ELSE location_label END,
          damaged_reason = COALESCE(${b.damagedReason ?? null}, damaged_reason),
          damaged_at = CASE WHEN ${b.condition === "damaged"} THEN now() ELSE damaged_at END
      WHERE id = ${id}`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "inventory.device_updated", entity: "inventory_device", entityId: id, diff: b });
  });
  return c.json({ ok: true });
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

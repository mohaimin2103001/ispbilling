import { bankBalances, keepDeleted, addExpense, appendActivity, audioSeconds, createItemType, DEFAULT_SMS_TEMPLATES, expenseMonth, getCashBalancePaisa, markSmsFailed, MessageError, messageRoute, monthlyProfitReport, monthSummary, moveClientItem, moveStock, profitByType, queueSms, queueVoiceSms, sendTemplated, SMS_TEMPLATE_VARIABLES, sellItem, StockError, stockReport, UNITS, tenantTx, walletBalance, type Tx } from "@isp/db";
import { renderTemplate, takaToPaisa } from "@isp/domain";
import { randomBytes } from "node:crypto";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { CodedError } from "../lib/errors.js";
import { publicApiBase } from "../lib/message-gateways.js";
import { messageFail } from "./messaging.js";
import { assertClientInScope, requirePermission } from "../middleware.js";

const dup = (e: unknown) => {
  if (e && typeof e === "object" && "code" in e && e.code === "23505") throw new HTTPException(409, { message: "already exists" });
  throw e;
};
const fail = (e: Error): never => {
  if (e instanceof StockError) throw e; // carries its own code and numbers
  if (/insufficient|disabled/.test(e.message)) throw new HTTPException(422, { message: e.message });
  if (/not found|invalid|2 levels|empty/.test(e.message)) throw new HTTPException(422, { message: e.message });
  throw e;
};

/* ───────── Inventory ───────── */
export const inventory = new Hono<AppEnv>();

inventory.get("/stock", requirePermission("inventory.view"), async (c) =>
  c.json({ items: await tenantTx(c.get("deps").sql, c.get("user"), (tx) => stockReport(tx)) }));

const blank = (v: unknown) => (v === "" ? undefined : v);
inventory.get("/ledger", requirePermission("inventory.view"), zValidator("query", z.object({
  itemId: z.preprocess(blank, z.string().uuid().optional()),
  reason: z.preprocess(blank, z.enum(["purchase", "issue", "sell", "return", "adjust"]).optional()),
  from: z.preprocess(blank, z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()),
  to: z.preprocess(blank, z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()),
})), async (c) => {
  const f = c.req.valid("query");
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT l.id, t.name AS "itemName", p.name AS "parentName", t.unit, l.qty::text, l.reason, by.name AS "byName", s.sale_no AS "saleNo",
           l.unit_cost_paisa::text AS "unitCostPaisa", l.location_label AS "locationLabel",
           c.name AS "clientName", tech.name AS "technicianName", l.expense_id AS "expenseId",
           l.note, l.created_at AS "createdAt"
    FROM stock_ledger l
    JOIN item_types t ON t.id = l.item_type_id
    LEFT JOIN clients c ON c.id = l.client_id
    LEFT JOIN users tech ON tech.id = l.technician_id
    LEFT JOIN item_types p ON p.id = t.parent_id
    LEFT JOIN users by ON by.id = l.created_by
    LEFT JOIN inventory_sales s ON s.id = l.sale_id
    WHERE (${f.itemId ?? null}::uuid IS NULL OR t.id = ${f.itemId ?? null}::uuid OR t.parent_id = ${f.itemId ?? null}::uuid)
      AND (${f.reason ?? null}::text IS NULL OR l.reason = ${f.reason ?? null})
      AND (${f.from ?? null}::date IS NULL OR l.created_at >= ${f.from ?? null}::date::timestamp AT TIME ZONE 'Asia/Dhaka')
      AND (${f.to ?? null}::date IS NULL OR l.created_at < (${f.to ?? null}::date + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')
    ORDER BY l.created_at DESC, l.id DESC LIMIT 5000`);
  return c.json({ items });
});

inventory.post("/types", requirePermission("inventory.manage"), zValidator("json", z.object({
  name: z.string().trim().min(1).max(80),
  unit: z.enum(UNITS),
  parentId: z.string().uuid().optional(),
  lowStockAt: z.number().nonnegative().optional(),
  sellPriceTaka: z.number().nonnegative().nullable().optional(),
  categoryKind: z.enum(["general", "fiber", "tj_box", "splitter", "onu", "router"]).optional(),
  tjPorts: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(10), z.literal(12)]).nullable().optional(),
  splitterRatio: z.enum(["1:2", "1:4", "1:8", "1:16"]).nullable().optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const id = await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [hidden] = await tx`
      SELECT 1 FROM item_types WHERE archived_at IS NOT NULL AND name = ${b.name} AND parent_id IS NOT DISTINCT FROM ${b.parentId ?? null}::uuid`;
    if (hidden) throw new StockError("item_in_trash", "An item with this name is in the trash. Restore it");
    const made = await createItemType(tx, u.tenantId, {
      name: b.name,
      unit: b.unit,
      ...(b.parentId ? { parentId: b.parentId } : {}),
      ...(b.lowStockAt !== undefined ? { lowStockAt: b.lowStockAt } : {}),
      ...(b.categoryKind ? { categoryKind: b.categoryKind } : {}),
      ...(b.tjPorts !== undefined ? { tjPorts: b.tjPorts } : {}),
      ...(b.splitterRatio !== undefined ? { splitterRatio: b.splitterRatio } : {}),
      ...(b.sellPriceTaka != null ? { sellPricePaisa: takaToPaisa(b.sellPriceTaka) } : {}),
    });
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "inventory.item_added", entity: "item_type", entityId: made, diff: b });
    return made;
  }).catch((e: Error) => (e.message.includes("2 levels") ? fail(e) : dup(e)));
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
  const out = await tenantTx(c.get("deps").sql, u, async (tx) => {
    if (b.clientId) await assertClientInScope(tx, u, b.clientId);
    // Money taken is always a row in the sales report, whichever door it came through.
    if (b.reason === "sell") {
      return sellItem(tx, u.tenantId, u.userId, {
        itemTypeId: b.itemTypeId, qty: b.qty, unitPricePaisa: takaToPaisa(b.sellPriceTaka ?? 0), method: "cash", clientId: b.clientId ?? null, note: b.note ?? null,
      });
    }
    // Fiber handed to a client also changes the metres on the profile.
    if (b.clientId && (b.reason === "issue" || b.reason === "return")) {
      return moveClientItem(tx, u.tenantId, u.userId, {
        clientId: b.clientId, itemTypeId: b.itemTypeId, qty: b.qty, reason: b.reason,
        technicianId: b.technicianId ?? null, locationLabel: b.locationLabel ?? null, note: b.note ?? null,
      });
    }
    return moveStock(tx, u.tenantId, u.userId, {
    itemTypeId: b.itemTypeId, qty: b.qty, reason: b.reason,
    ...(b.unitCostTaka !== undefined ? { unitCostPaisa: takaToPaisa(b.unitCostTaka) } : {}),
    ...(b.sellPriceTaka !== undefined ? { sellPricePaisa: takaToPaisa(b.sellPriceTaka) } : {}),
    ...(b.clientId ? { clientId: b.clientId } : {}),
    ...(b.technicianId ? { technicianId: b.technicianId } : {}),
    ...(b.locationLabel ? { locationLabel: b.locationLabel } : {}),
    ...(b.ticketId ? { ticketId: b.ticketId } : {}),
    ...(b.note ? { note: b.note } : {}),
    });
  }).catch(fail);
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
    ORDER BY d.created_at DESC LIMIT 5000`);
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
  c.json({ items: await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT c.id, c.name, (SELECT COUNT(*)::int FROM expenses e WHERE e.category_id = c.id) AS used
    FROM expense_categories c ORDER BY c.name`) }));

accounts.patch("/categories/:id", requirePermission("accounts.manage"), zValidator("json", z.object({ name: z.string().trim().min(1).max(60) })), async (c) => {
  const u = c.get("user");
  const id = c.req.param("id");
  const { name } = c.req.valid("json");
  await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [old] = await tx<{ name: string }[]>`SELECT name FROM expense_categories WHERE id = ${id} FOR UPDATE`;
    if (!old) throw new HTTPException(404, { message: "category not found" });
    await tx`UPDATE expense_categories SET name = ${name} WHERE id = ${id}`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "expense_category.renamed", entity: "expense_category", entityId: id, diff: { from: old.name, to: name } });
  }).catch(dup);
  return c.json({ ok: true });
});

accounts.delete("/categories/:id", requirePermission("accounts.manage"), async (c) => {
  const u = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [cat] = await tx<{ name: string; used: number }[]>`
      SELECT name, (SELECT COUNT(*)::int FROM expenses e WHERE e.category_id = c.id) AS used FROM expense_categories c WHERE id = ${id}`;
    if (!cat) throw new HTTPException(404, { message: "category not found" });
    if (cat.used) throw new CodedError(409, "category_in_use", "This category has expenses, so it stays");
    await keepDeleted(tx, u.tenantId, u.userId, { section: "accounts", table: "expense_categories", id, name: cat.name });
    await tx`DELETE FROM expense_categories WHERE id = ${id}`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "expense_category.deleted", entity: "expense_category", entityId: id, diff: { name: cat.name } });
  });
  return c.json({ ok: true });
});

/** Cash in hand, what is in each bank, and the money of one month. */
accounts.get("/overview", requirePermission("accounts.view"), zValidator("query", z.object({ month })), async (c) => {
  const u = c.get("user");
  const out = await tenantTx(c.get("deps").sql, u, async (tx) => {
    const banks = await bankBalances(tx, u.tenantId);
    return {
      ...(await monthSummary(tx, c.req.valid("query").month)),
      cashPaisa: await getCashBalancePaisa(tx, u.tenantId),
      bankPaisa: banks.reduce((s, b) => s + b.balancePaisa, 0),
      banks,
    };
  });
  return c.json(out);
});

const CashEntry = z.object({
  kind: z.enum(["income", "owner_in", "owner_out"]),
  amountTaka: z.number().positive().max(1_000_000_000),
  source: z.string().trim().max(120).optional(),
  note: z.string().trim().max(300).optional(),
  occurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

accounts.get("/cash-entries", requirePermission("accounts.view"), zValidator("query", z.object({ month })), async (c) => {
  const m = c.req.valid("query").month;
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT * FROM (
      SELECT e.id, 'cash' AS place, e.kind, NULL AS "bankName", e.amount_paisa::float8 AS "amountPaisa", e.source, e.note,
             to_char(e.occurred_on, 'YYYY-MM-DD') AS "occurredOn", u.name AS "actorName", e.created_at AS "createdAt"
      FROM cash_entries e LEFT JOIN users u ON u.id = e.actor_id
      UNION ALL
      SELECT t.id, 'bank', t.kind, b.bank_name, t.amount_paisa::float8, t.reference, t.note,
             to_char(t.occurred_on, 'YYYY-MM-DD'), u.name, t.created_at
      FROM bank_transactions t JOIN bank_accounts b ON b.id = t.bank_account_id LEFT JOIN users u ON u.id = t.actor_id
    ) x WHERE left(x."occurredOn", 7) = ${m} ORDER BY x."occurredOn" DESC, x."createdAt" DESC LIMIT 5000`);
  return c.json({ items });
});

accounts.post("/cash-entries", requirePermission("accounts.manage"), zValidator("json", CashEntry), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const amount = takaToPaisa(b.amountTaka);
  const id = await tenantTx(c.get("deps").sql, u, async (tx) => {
    if (b.kind === "owner_out") await needCash(tx, u.tenantId, amount);
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO cash_entries (tenant_id, kind, amount_paisa, source, note, occurred_on, actor_id)
      VALUES (${u.tenantId}, ${b.kind}, ${amount}, ${b.source || null}, ${b.note || null}, ${b.occurredOn}, ${u.userId}) RETURNING id`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: `accounts.cash_${b.kind}`, entity: "cash_entry", entityId: r!.id, diff: { amountPaisa: amount, source: b.source ?? null } });
    return r!.id;
  });
  return c.json({ id }, 201);
});

async function needCash(tx: Tx, tenantId: string, amountPaisa: number) {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${"cash:" + tenantId}))`;
  if ((await getCashBalancePaisa(tx, tenantId)) < amountPaisa) throw new CodedError(409, "not_enough_cash", "There is not that much cash in hand");
}

/** Cash put into a bank, or taken out of one. */
accounts.post("/bank-moves", requirePermission("accounts.manage"), zValidator("json", z.object({
  bankAccountId: z.string().uuid(),
  direction: z.enum(["deposit", "withdraw"]),
  amountTaka: z.number().positive().max(1_000_000_000),
  note: z.string().trim().max(300).optional(),
  occurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const amount = takaToPaisa(b.amountTaka);
  const id = await tenantTx(c.get("deps").sql, u, async (tx) => {
    if (b.direction === "deposit") await needCash(tx, u.tenantId, amount);
    const bank = await lockBank(tx, u.tenantId, b.bankAccountId, b.direction === "withdraw" ? amount : 0);
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO bank_transactions (tenant_id, bank_account_id, kind, amount_paisa, note, actor_id, occurred_on)
      VALUES (${u.tenantId}, ${b.bankAccountId}, ${b.direction}, ${amount}, ${b.note || null}, ${u.userId}, ${b.occurredOn}) RETURNING id`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: `accounts.bank_${b.direction}`, entity: "bank_account", entityId: b.bankAccountId, diff: { bank: bank.bankName, amountPaisa: amount } });
    return r!.id;
  });
  return c.json({ id }, 201);
});

async function lockBank(tx: Tx, tenantId: string, id: string, needPaisa: number) {
  await tx`SELECT id FROM bank_accounts WHERE id = ${id} FOR UPDATE`;
  const bank = (await bankBalances(tx, tenantId)).find((x) => x.id === id && x.status === "active");
  if (!bank) throw new HTTPException(404, { message: "Bank account not found" });
  if (bank.balancePaisa < needPaisa) throw new CodedError(409, "not_enough_bank", "There is not that much money in this bank");
  return bank;
}

/** A wrong entry goes to the trash; the balances follow by themselves. */
accounts.delete("/entries/:place/:id", requirePermission("accounts.manage"), async (c) => {
  const u = c.get("user");
  const { place, id } = c.req.param();
  await tenantTx(c.get("deps").sql, u, async (tx) => {
    if (place === "expense") {
      const [e] = await tx<{ name: string; payroll_id: string | null; bank_transaction_id: string | null; amount_paisa: string }[]>`
        SELECT c.name, e.payroll_id, e.bank_transaction_id, e.amount_paisa FROM expenses e JOIN expense_categories c ON c.id = e.category_id WHERE e.id = ${id}`;
      if (!e) throw new HTTPException(404, { message: "expense not found" });
      if (e.payroll_id) throw new CodedError(409, "salary_expense", "This is a paid salary, so it cannot be deleted here");
      const bankIds = e.bank_transaction_id ? [e.bank_transaction_id] : [];
      await keepDeleted(tx, u.tenantId, u.userId, { section: "accounts", table: "expenses", id, name: `${e.name} ৳${Number(e.amount_paisa) / 100}`, also: [{ table: "bank_transactions", ids: bankIds }] });
      await tx`DELETE FROM expenses WHERE id = ${id}`;
      if (bankIds.length) await tx`DELETE FROM bank_transactions WHERE id = ${bankIds[0]!}`;
    } else if (place === "cash" || place === "bank") {
      const table = place === "cash" ? "cash_entries" : "bank_transactions";
      const [e] = await tx.unsafe<{ kind: string; amount_paisa: string }[]>(`SELECT kind, amount_paisa FROM ${table} WHERE id = $1::uuid`, [id]);
      if (!e) throw new HTTPException(404, { message: "entry not found" });
      // An expense and both halves of a transfer belong together, so they are not taken apart here.
      if (["expense", "transfer_in", "transfer_out"].includes(e.kind)) throw new CodedError(409, "entry_linked", "This entry belongs to an expense or a transfer");
      await keepDeleted(tx, u.tenantId, u.userId, { section: "accounts", table, id, name: `${e.kind} ৳${Number(e.amount_paisa) / 100}` });
      await tx.unsafe(`DELETE FROM ${table} WHERE id = $1::uuid`, [id]);
    } else throw new HTTPException(404, { message: "entry not found" });
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "accounts.entry_deleted", entity: place, entityId: id });
  });
  return c.json({ ok: true });
});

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
  /** paid from this bank; without it the money came out of the cash in hand */
  bankAccountId: z.string().uuid().nullable().optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const amountPaisa = takaToPaisa(b.amountTaka);
  const id = await tenantTx(c.get("deps").sql, u, async (tx) => {
    let bankTransactionId: string | null = null;
    if (b.bankAccountId) {
      await lockBank(tx, u.tenantId, b.bankAccountId, amountPaisa);
      const [bt] = await tx<{ id: string }[]>`
        INSERT INTO bank_transactions (tenant_id, bank_account_id, kind, amount_paisa, note, actor_id, occurred_on)
        VALUES (${u.tenantId}, ${b.bankAccountId}, 'expense', ${amountPaisa}, ${b.note || null}, ${u.userId}, ${b.spentOn}) RETURNING id`;
      bankTransactionId = bt!.id;
    }
    return addExpense(tx, u.tenantId, u.userId, {
      categoryId: b.categoryId, amountPaisa, spentOn: b.spentOn, ...(b.note ? { note: b.note } : {}),
      accountType: b.bankAccountId ? "bank" : "cash", bankAccountId: b.bankAccountId ?? null, bankTransactionId,
    });
  });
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

sms.get("/wallet", requirePermission("sms.view"), async (c) => {
  const w = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => walletBalance(tx));
  return c.json({ balancePaisa: w.balancePaisa, ratePaisa: w.ratePaisa });
});

sms.get("/wallet/summary", requirePermission("sms.view"), async (c) =>
  c.json(await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const [text, voice] = [await messageRoute(tx, c.get("user").tenantId, "sms"), await messageRoute(tx, c.get("user").tenantId, "voice")];
    return { ...(await walletBalance(tx)), sms: { source: text.source, name: text.name, ready: text.ready }, voice: { source: voice.source, name: voice.name, ready: voice.ready } };
  })));

sms.get("/messages", requirePermission("sms.view"), async (c) =>
  c.json({ items: await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, to_phone AS "to", body, encoding, segments, cost_paisa AS "costPaisa", status, created_at AS "createdAt",
           gateway_source AS "source", fail_reason AS "failReason", (batch_id IS NOT NULL) AS bulk
    FROM sms_messages ORDER BY created_at DESC LIMIT 5000`) }));

sms.get("/templates", requirePermission("sms.view"), async (c) => {
  const saved = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx<{ key: string; body: string; title: string | null }[]>`
    SELECT key, body, title FROM sms_templates ORDER BY title, key`);
  const map = new Map(saved.map((x) => [x.key, x.body]));
  const items = Object.entries(DEFAULT_SMS_TEMPLATES).map(([key, def]) => ({
    key,
    body: map.get(key) ?? def,
    isDefault: !map.has(key),
    title: null as string | null,
    own: false,
  }));
  for (const x of saved) if (!(x.key in DEFAULT_SMS_TEMPLATES)) items.push({ key: x.key, body: x.body, isDefault: false, title: x.title, own: true });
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
  await tenantTx(c.get("deps").sql, u, async (tx) => {
    await tx`
      INSERT INTO sms_templates (tenant_id, key, body) VALUES (${u.tenantId}, ${key}, ${c.req.valid("json").body})
      ON CONFLICT (tenant_id, key) DO UPDATE SET body = EXCLUDED.body`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "sms.template_changed", entity: "sms_template", entityId: key });
  });
  return c.json({ ok: true });
});

sms.post("/send", requirePermission("sms.send"), zValidator("json", z.object({
  to: z.string().max(20),
  body: z.string().trim().min(1).max(1000),
  clientId: z.string().uuid().optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const out = await tenantTx(c.get("deps").sql, u, async (tx) => {
    const r = await queueSms(tx, u.tenantId, { to: b.to, body: b.body, clientId: b.clientId ?? null, createdBy: u.userId });
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "sms.queued", entity: "sms", entityId: r.id, diff: { to: b.to, segments: r.segments, costPaisa: r.costPaisa, gateway: r.source } });
    return r;
  }).catch(messageFail);
  return c.json(out, 201);
});

sms.post("/send-template", requirePermission("sms.send"), zValidator("json", z.object({
  key: z.string().regex(/^[a-z_]{3,40}$/),
  clientId: z.string().uuid(),
  vars: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const out = await tenantTx(c.get("deps").sql, u, (tx) => sendTemplated(tx, u.tenantId, b.key, b.clientId, b.vars, u.userId)).catch(messageFail).catch(fail);
  return c.json(out, 201);
});

/** Delivery-report callback target (called by our SMS provider adapter); refunds a failed message once. */
export async function smsDeliveryFailed(sql: Parameters<typeof tenantTx>[0], tenantId: string, messageId: string) {
  return tenantTx(sql, { tenantId }, (tx) => markSmsFailed(tx, tenantId, messageId));
}

/* ─── Voice SMS (Item 3) ─── */
sms.get("/voice/config", requirePermission("sms.view"), async (c) => {
  const row = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const [r] = await tx`
      SELECT voice_enabled AS "voiceEnabled", voice_rate_paisa AS "voiceRatePaisa",
             audio_mode AS "audioMode", audio_filename AS "audioFilename", audio_ref AS "audioRef", audio_duration_sec AS "audioDurationSec",
             audio_mime AS "audioMime", audio_data_url AS "audioDataUrl",
             remind_before_expiry AS "remindBeforeExpiry", before_days AS "beforeDays",
             remind_after_expiry AS "remindAfterExpiry", after_days AS "afterDays",
             due_voice_enabled AS "dueVoiceEnabled", reseller_voice_enabled AS "resellerVoiceEnabled"
      FROM sms_voice_configs`;
    return r ?? {
      voiceEnabled: false,
      voiceRatePaisa: 60,
      audioMode: "system_default",
      audioFilename: null,
      audioMime: null,
      audioDataUrl: null,
      audioRef: null,
      audioDurationSec: null,
      remindBeforeExpiry: true,
      beforeDays: 3,
      remindAfterExpiry: false,
      afterDays: 2,
      dueVoiceEnabled: false,
      resellerVoiceEnabled: false,
    };
  });
  return c.json(row);
});

sms.put(
  "/voice/config",
  requirePermission("sms.manage"),
  zValidator("json", z.object({
    voiceEnabled: z.boolean(),
    audioMode: z.enum(["system_default", "uploaded", "link"]).default("system_default"),
    /** A link, or the recording's id at the merchant's own voice company. */
    audioRef: z.string().trim().max(300).nullable().optional(),
    audioFilename: z.string().max(120).nullable().optional(),
    audioMime: z.string().max(60).nullable().optional(),
    audioDataUrl: z.string().max(1_500_000).nullable().optional(),
    remindBeforeExpiry: z.boolean().default(true),
    beforeDays: z.number().int().min(1).max(7).default(3),
    remindAfterExpiry: z.boolean().default(false),
    afterDays: z.number().int().min(1).max(7).default(2),
    dueVoiceEnabled: z.boolean().default(false),
    resellerVoiceEnabled: z.boolean().default(false),
  })),
  async (c) => {
    const u = c.get("user");
    const b = c.req.valid("json");
    let seconds: number | null = null;
    if (b.audioDataUrl) {
      seconds = audioSeconds(Buffer.from(b.audioDataUrl.slice(b.audioDataUrl.indexOf(",") + 1), "base64"));
      if (!seconds) throw new CodedError(400, "voice_audio_type", "Upload a WAV or MP3 recording");
      seconds = Math.max(1, Math.ceil(seconds));
    }
    const token = b.audioDataUrl ? randomBytes(32).toString("base64url") : null;
    await tenantTx(c.get("deps").sql, u, async (tx) => {
      // The same file is sent back on every save: only a new one gets a new address.
      const [had] = await tx<{ same: boolean }[]>`SELECT audio_token IS NOT NULL AND audio_data_url IS NOT DISTINCT FROM ${b.audioDataUrl ?? null} AS same FROM sms_voice_configs WHERE tenant_id = ${u.tenantId}`;
      await tx`
        INSERT INTO sms_voice_configs (
          tenant_id, voice_enabled, audio_duration_sec, audio_token, audio_base, audio_ref, audio_mode, audio_filename, audio_mime, audio_data_url,
          remind_before_expiry, before_days, remind_after_expiry, after_days, due_voice_enabled, reseller_voice_enabled, updated_at
        )
        VALUES (
          ${u.tenantId}, ${b.voiceEnabled}, ${seconds}, ${had?.same ? null : token}, ${publicApiBase(c)}, ${b.audioRef || null}, ${b.audioMode},
          ${b.audioFilename ?? null}, ${b.audioMime ?? null}, ${b.audioDataUrl ?? null},
          ${b.remindBeforeExpiry}, ${b.beforeDays}, ${b.remindAfterExpiry}, ${b.afterDays},
          ${b.dueVoiceEnabled}, ${b.resellerVoiceEnabled}, now()
        )
        ON CONFLICT (tenant_id) DO UPDATE SET
          voice_enabled = EXCLUDED.voice_enabled,
          audio_duration_sec = COALESCE(EXCLUDED.audio_duration_sec, sms_voice_configs.audio_duration_sec),
          audio_token = COALESCE(EXCLUDED.audio_token, sms_voice_configs.audio_token),
          audio_base = EXCLUDED.audio_base,
          audio_ref = EXCLUDED.audio_ref,
          audio_mode = EXCLUDED.audio_mode,
          audio_filename = COALESCE(EXCLUDED.audio_filename, sms_voice_configs.audio_filename),
          audio_mime = COALESCE(EXCLUDED.audio_mime, sms_voice_configs.audio_mime),
          audio_data_url = COALESCE(EXCLUDED.audio_data_url, sms_voice_configs.audio_data_url),
          remind_before_expiry = EXCLUDED.remind_before_expiry,
          before_days = EXCLUDED.before_days,
          remind_after_expiry = EXCLUDED.remind_after_expiry,
          after_days = EXCLUDED.after_days,
          due_voice_enabled = EXCLUDED.due_voice_enabled,
          reseller_voice_enabled = EXCLUDED.reseller_voice_enabled,
          updated_at = now()`;
      await appendActivity(tx, u.tenantId, {
        actorId: u.userId,
        action: "sms.voice_config_updated",
        entity: "sms_voice_config",
        entityId: u.tenantId,
        diff: { voiceEnabled: b.voiceEnabled, beforeDays: b.beforeDays, afterDays: b.afterDays, audioMode: b.audioMode },
      });
    });
    return c.json({ ok: true });
  },
);

sms.get("/voice/logs", requirePermission("sms.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, to_phone AS "toPhone", recipient_name AS "recipientName", trigger_type AS "triggerType",
           audio_source AS "audioSource", duration_sec AS "durationSec", pulses, gateway_source AS "source", fail_reason AS "failReason", cost_paisa AS "costPaisa",
           status, created_at AS "createdAt"
    FROM sms_voice_logs ORDER BY created_at DESC LIMIT 5000`);
  return c.json({ items });
});

sms.post(
  "/voice/send",
  requirePermission("sms.send"),
  zValidator("json", z.object({
    to: z.string().max(20),
    recipientName: z.string().max(100).optional(),
    triggerType: z.enum(["manual", "before_expiry", "after_expiry", "due_voice", "reseller_voice"]).default("manual"),
    targetRole: z.enum(["client", "reseller", "employee", "bill_confirmation"]).optional(),
  })),
  async (c) => {
    const u = c.get("user");
    const b = c.req.valid("json");
    if (b.targetRole === "employee" || b.targetRole === "bill_confirmation") {
      throw new HTTPException(400, { message: "Voice calls are never sent for bill confirmation or employees" });
    }
    const out = await tenantTx(c.get("deps").sql, u, (tx) =>
      queueVoiceSms(tx, u.tenantId, u.userId, {
        to: b.to,
        recipientName: b.recipientName ?? null,
        triggerType: b.triggerType,
      }),
    ).catch(messageFail);
    return c.json(out, 201);
  },
);

sms.post("/voice/run-reminders", requirePermission("sms.send"), async (c) => {
  const u = c.get("user");
  const out = await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [vc] = await tx<{
      voice_enabled: boolean;
      remind_before_expiry: boolean;
      before_days: number;
      remind_after_expiry: boolean;
      after_days: number;
      due_voice_enabled: boolean;
      reseller_voice_enabled: boolean;
    }[]>`SELECT voice_enabled, remind_before_expiry, before_days, remind_after_expiry, after_days, due_voice_enabled, reseller_voice_enabled FROM sms_voice_configs WHERE tenant_id = ${u.tenantId}`;
    if (!vc?.voice_enabled) return { sent: 0, stoppedReason: "voice_disabled", stoppedCode: "voice_off" };

    let sent = 0;
    let stoppedReason: string | null = null;
    let stoppedCode: string | null = null; // the screen has its own words for each code
    if (vc.remind_before_expiry) {
      const beforeClients = await tx<{ id: string; name: string; phone: string }[]>`
        SELECT id, name, phone FROM clients
        WHERE deleted_at IS NULL AND client_type <> 'free' AND expires_on = ((now() AT TIME ZONE 'Asia/Dhaka')::date + ${vc.before_days}::int)
        LIMIT 25`;
      for (const cl of beforeClients) {
        try {
          await queueVoiceSms(tx, u.tenantId, u.userId, { to: cl.phone, recipientName: cl.name, clientId: cl.id, triggerType: "before_expiry" });
          sent++;
        } catch (ex) {
          if (ex instanceof MessageError && ex.code === "sms_bad_number") continue; // one wrong number must not stop the others
          stoppedCode = ex instanceof MessageError ? ex.code : null;
          stoppedReason = ex instanceof Error ? ex.message : "insufficient voice balance";
          break;
        }
      }
    }
    if (!stoppedReason && vc.remind_after_expiry) {
      const afterClients = await tx<{ id: string; name: string; phone: string }[]>`
        SELECT id, name, phone FROM clients
        WHERE deleted_at IS NULL AND client_type <> 'free' AND expires_on = ((now() AT TIME ZONE 'Asia/Dhaka')::date - ${vc.after_days}::int)
        LIMIT 25`;
      for (const cl of afterClients) {
        try {
          await queueVoiceSms(tx, u.tenantId, u.userId, { to: cl.phone, recipientName: cl.name, clientId: cl.id, triggerType: "after_expiry" });
          sent++;
        } catch (ex) {
          if (ex instanceof MessageError && ex.code === "sms_bad_number") continue; // one wrong number must not stop the others
          stoppedCode = ex instanceof MessageError ? ex.code : null;
          stoppedReason = ex instanceof Error ? ex.message : "insufficient voice balance";
          break;
        }
      }
    }
    if (!stoppedReason && vc.due_voice_enabled) {
      const dueClients = await tx<{ id: string; name: string; phone: string }[]>`
        SELECT id, name, phone FROM clients
        WHERE deleted_at IS NULL AND client_type <> 'free' AND due_paisa > 0
        LIMIT 25`;
      for (const cl of dueClients) {
        try {
          await queueVoiceSms(tx, u.tenantId, u.userId, { to: cl.phone, recipientName: cl.name, clientId: cl.id, triggerType: "due_voice" });
          sent++;
        } catch (ex) {
          if (ex instanceof MessageError && ex.code === "sms_bad_number") continue; // one wrong number must not stop the others
          stoppedCode = ex instanceof MessageError ? ex.code : null;
          stoppedReason = ex instanceof Error ? ex.message : "insufficient voice balance";
          break;
        }
      }
    }
    if (!stoppedReason && vc.reseller_voice_enabled) {
      const resellersDue = await tx<{ id: string; name: string; phone: string | null }[]>`
        SELECT u2.id, u2.name, u2.phone FROM users u2
        JOIN reseller_profiles rp ON rp.user_id = u2.id
        WHERE u2.active = true AND u2.phone IS NOT NULL AND rp.due_paisa > 0
        LIMIT 25`;
      for (const rs of resellersDue) {
        if (!rs.phone) continue;
        try {
          await queueVoiceSms(tx, u.tenantId, u.userId, { to: rs.phone, recipientName: rs.name, resellerId: rs.id, triggerType: "reseller_voice" });
          sent++;
        } catch (ex) {
          if (ex instanceof MessageError && ex.code === "sms_bad_number") continue; // one wrong number must not stop the others
          stoppedCode = ex instanceof MessageError ? ex.code : null;
          stoppedReason = ex instanceof Error ? ex.message : "insufficient voice balance";
          break;
        }
      }
    }
    return { sent, stoppedReason, stoppedCode };
  });
  return c.json(out);
});

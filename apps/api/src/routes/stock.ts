import {
  addFromCatalog,
  appendActivity,
  cancelSale,
  catalogWithState,
  clientItems,
  keepDeleted,
  moveClientItem,
  moveStock,
  ORDER_STATUSES,
  SALE_METHODS,
  salesReport,
  sellItem,
  setStoreOrderStatus,
  stockBalance,
  StockError,
  storeIsOpen,
  storeOrders,
  tenantTx,
  UNITS,
} from "@isp/db";
import { dhakaToday, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { assertClientInScope, requirePermission } from "../middleware.js";

/** Inventory beyond plain stock moves: items, the ready ISP list, sales, and what a client holds. Mounted on /inventory. */
export const stock = new Hono<AppEnv>();

const Id = z.object({ id: z.string().uuid() });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess((v) => (v === "" ? undefined : v), s.optional());
const isDup = (e: unknown) => Boolean(e && typeof e === "object" && "code" in e && e.code === "23505");

/* ───────── Ready list ───────── */

stock.get("/catalog", requirePermission("inventory.view"), async (c) =>
  c.json({ categories: await tenantTx(c.get("deps").sql, c.get("user"), (tx) => catalogWithState(tx)) }));

stock.post("/catalog", requirePermission("inventory.manage"), zValidator("json", z.object({ keys: z.array(z.string().max(60)).min(1).max(200) })), async (c) => {
  const u = c.get("user");
  return c.json(await tenantTx(c.get("deps").sql, u, (tx) => addFromCatalog(tx, u.tenantId, u.userId, c.req.valid("json").keys)), 201);
});

/* ───────── One item or category ───────── */

stock.patch("/types/:id", requirePermission("inventory.manage"), zValidator("param", Id), zValidator("json", z.object({
  name: z.string().trim().min(1).max(80).optional(),
  unit: z.enum(UNITS).optional(),
  parentId: z.string().uuid().nullable().optional(),
  lowStockAt: z.number().nonnegative().max(1e9).optional(),
  sellPriceTaka: z.number().nonnegative().max(1e8).nullable().optional(),
})), async (c) => {
  const u = c.get("user");
  const { id } = c.req.valid("param");
  const b = c.req.valid("json");
  await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [cur] = await tx<{ name: string; unit: string; parent_id: string | null; low: string; price: string | null; used: boolean; subs: boolean }[]>`
      SELECT name, unit, parent_id, low_stock_at::text AS low, sell_price_paisa::text AS price,
             EXISTS (SELECT 1 FROM stock_ledger WHERE item_type_id = t.id) AS used,
             EXISTS (SELECT 1 FROM item_types s WHERE s.parent_id = t.id) AS subs
      FROM item_types t WHERE id = ${id} FOR UPDATE`;
    if (!cur) throw new StockError("item_missing", "item type not found", 404);
    if (b.unit && b.unit !== cur.unit && cur.used) throw new StockError("item_unit_fixed", "The unit cannot change after stock has moved");
    if (b.parentId && b.parentId !== cur.parent_id) {
      const [p] = await tx<{ parent_id: string | null }[]>`SELECT parent_id FROM item_types WHERE id = ${b.parentId}`;
      if (!p || p.parent_id || cur.subs || b.parentId === id) throw new StockError("item_two_levels", "A sub-category cannot hold another one", 422);
    }
    await tx`
      UPDATE item_types SET
        name = COALESCE(${b.name ?? null}, name),
        unit = COALESCE(${b.unit ?? null}, unit),
        parent_id = CASE WHEN ${b.parentId !== undefined} THEN ${b.parentId ?? null}::uuid ELSE parent_id END,
        low_stock_at = COALESCE(${b.lowStockAt ?? null}::numeric, low_stock_at),
        sell_price_paisa = CASE WHEN ${b.sellPriceTaka !== undefined} THEN ${b.sellPriceTaka == null ? null : takaToPaisa(b.sellPriceTaka)}::bigint ELSE sell_price_paisa END
      WHERE id = ${id}`;
    await appendActivity(tx, u.tenantId, {
      actorId: u.userId, action: "inventory.item_edited", entity: "item_type", entityId: id,
      diff: { before: { name: cur.name, unit: cur.unit, lowStockAt: Number(cur.low), sellPricePaisa: cur.price === null ? null : Number(cur.price) }, after: b },
    });
  }).catch((e: unknown) => {
    throw isDup(e) ? new StockError("item_name_taken", "An item with this name already exists") : e;
  });
  return c.json({ ok: true });
});

/** An item that never moved is deleted; one with history is only hidden, so old sales and movements keep their name. Both come back from the trash. */
stock.delete("/types/:id", requirePermission("inventory.manage"), zValidator("param", Id), async (c) => {
  const u = c.get("user");
  const { id } = c.req.valid("param");
  await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [cur] = await tx<{ name: string; open_subs: number; kept: boolean }[]>`
      SELECT COALESCE((SELECT p.name || ' / ' FROM item_types p WHERE p.id = t.parent_id), '') || t.name AS name,
             (SELECT COUNT(*)::int FROM item_types s WHERE s.parent_id = t.id AND s.archived_at IS NULL) AS open_subs,
             EXISTS (SELECT 1 FROM item_types s WHERE s.parent_id = t.id) OR EXISTS (SELECT 1 FROM stock_ledger WHERE item_type_id = t.id)
               OR EXISTS (SELECT 1 FROM inventory_sales WHERE item_type_id = t.id) OR EXISTS (SELECT 1 FROM store_products WHERE item_type_id = t.id)
               OR EXISTS (SELECT 1 FROM store_order_lines WHERE item_type_id = t.id) OR EXISTS (SELECT 1 FROM inventory_devices WHERE item_type_id = t.id) AS kept
      FROM item_types t WHERE id = ${id} AND archived_at IS NULL FOR UPDATE`;
    if (!cur) throw new StockError("item_missing", "item type not found", 404);
    if (cur.open_subs > 0) throw new StockError("item_has_subs", "Delete its sub-categories first");
    if ((await stockBalance(tx, id)) > 0) throw new StockError("item_has_stock", "This item still has stock");
    await keepDeleted(tx, u.tenantId, u.userId, { section: "inventory", table: "item_types", id, name: cur.name, ...(cur.kept ? { reset: { archived_at: null } } : {}) });
    if (cur.kept) await tx`UPDATE item_types SET archived_at = now() WHERE id = ${id}`;
    else await tx`DELETE FROM item_types WHERE id = ${id}`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "inventory.item_deleted", entity: "item_type", entityId: id, diff: { name: cur.name } });
  });
  return c.json({ ok: true });
});

/** "I counted the shelf": the difference is written as a correction. */
stock.post("/types/:id/count", requirePermission("inventory.manage"), zValidator("param", Id), zValidator("json", z.object({
  counted: z.number().nonnegative().max(1e9),
  note: z.string().trim().max(200).optional(),
})), async (c) => {
  const u = c.get("user");
  const { id } = c.req.valid("param");
  const b = c.req.valid("json");
  const balance = await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [it] = await tx`SELECT 1 FROM item_types WHERE id = ${id} FOR UPDATE`;
    if (!it) throw new StockError("item_missing", "item type not found", 404);
    const diff = Number((b.counted - (await stockBalance(tx, id))).toFixed(3));
    if (diff !== 0) await moveStock(tx, u.tenantId, u.userId, { itemTypeId: id, qty: Math.abs(diff), out: diff < 0, reason: "adjust", note: b.note || null });
    return b.counted;
  });
  return c.json({ balance });
});

/* ───────── Sales ───────── */

stock.get("/sales", requirePermission("inventory.view"), zValidator("query", z.object({
  from: opt(day), to: opt(day), categoryId: opt(z.string().uuid()), clientId: opt(z.string().uuid()),
  buyer: opt(z.string().max(80)), soldBy: opt(z.string().uuid()), method: opt(z.enum(SALE_METHODS)),
})), async (c) => c.json(await tenantTx(c.get("deps").sql, c.get("user"), (tx) => salesReport(tx, c.req.valid("query")))));

stock.get("/sellers", requirePermission("inventory.view"), async (c) =>
  c.json({ items: await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT u.id, u.name FROM users u WHERE EXISTS (SELECT 1 FROM inventory_sales s WHERE s.sold_by = u.id) ORDER BY u.name`) }));

stock.post("/sales", requirePermission("inventory.manage"), zValidator("json", z.object({
  itemTypeId: z.string().uuid(),
  qty: z.number().positive().max(1e6),
  unitPriceTaka: z.number().nonnegative().max(1e8),
  method: z.enum(SALE_METHODS),
  clientId: z.string().uuid().nullable().optional(),
  buyerName: z.string().trim().max(120).optional(),
  buyerPhone: z.string().trim().max(20).optional(),
  soldOn: day.optional(),
  note: z.string().trim().max(200).optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  if (!b.clientId && !b.buyerName) throw new StockError("buyer_missing", "Say who bought it", 422);
  if (b.soldOn && b.soldOn > dhakaToday()) throw new StockError("sale_in_future", "The sale date is in the future", 422);
  const out = await tenantTx(c.get("deps").sql, u, async (tx) => {
    if (b.clientId) await assertClientInScope(tx, u, b.clientId);
    return sellItem(tx, u.tenantId, u.userId, {
      itemTypeId: b.itemTypeId, qty: b.qty, unitPricePaisa: takaToPaisa(b.unitPriceTaka), method: b.method,
      clientId: b.clientId ?? null, buyerName: b.buyerName || null, buyerPhone: b.buyerPhone || null,
      soldOn: b.soldOn && b.soldOn !== dhakaToday() ? b.soldOn : null, note: b.note || null,
      idempotencyKey: c.req.header("idempotency-key")?.slice(0, 80) ?? null,
    });
  });
  return c.json(out, 201);
});

stock.post("/sales/:id/cancel", requirePermission("inventory.manage"), zValidator("param", Id), zValidator("json", z.object({ reason: z.string().trim().min(2).max(200) })), async (c) => {
  const u = c.get("user");
  await tenantTx(c.get("deps").sql, u, (tx) => cancelSale(tx, u.tenantId, u.userId, c.req.valid("param").id, c.req.valid("json").reason));
  return c.json({ ok: true });
});

/* ───────── What one client holds ───────── */

stock.get("/clients/:id", requirePermission("inventory.view"), async (c) => {
  const u = c.get("user");
  return c.json(await tenantTx(c.get("deps").sql, u, async (tx) => {
    await assertClientInScope(tx, u, c.req.param("id"));
    return clientItems(tx, c.req.param("id"));
  }));
});

stock.post("/clients/:id/:way{give|return}", requirePermission("inventory.manage"), zValidator("json", z.object({
  itemTypeId: z.string().uuid(),
  qty: z.number().positive().max(1e6),
  note: z.string().trim().max(200).optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const clientId = c.req.param("id");
  const out = await tenantTx(c.get("deps").sql, u, async (tx) => {
    await assertClientInScope(tx, u, clientId);
    return moveClientItem(tx, u.tenantId, u.userId, { clientId, itemTypeId: b.itemTypeId, qty: b.qty, reason: c.req.param("way") === "give" ? "issue" : "return", note: b.note || null });
  });
  return c.json(out, 201);
});

/* ───────── Store of the customer app. Mounted on /store ───────── */
export const store = new Hono<AppEnv>();

const photo = z.string().max(400_000).regex(/^(https:\/\/|data:image\/(png|jpeg|webp);base64,)/, "Photo must be an https link or a picture").nullable();
const Product = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable(),
  priceTaka: z.number().nonnegative().max(1e7),
  photoUrl: photo,
  itemTypeId: z.string().uuid().nullable(),
  visible: z.boolean(),
});

store.get("/products", requirePermission("inventory.view"), async (c) => {
  const u = c.get("user");
  return c.json(await tenantTx(c.get("deps").sql, u, async (tx) => ({
    open: await storeIsOpen(tx, u.tenantId),
    items: await tx`
      SELECT p.id, p.name, p.description, p.price_paisa::text AS "pricePaisa", p.photo_url AS "photoUrl", p.visible,
             p.item_type_id AS "itemTypeId", COALESCE(par.name || ' / ', '') || t.name AS "itemName", t.unit,
             CASE WHEN p.item_type_id IS NULL THEN NULL
                  ELSE COALESCE((SELECT SUM(l.qty) FROM stock_ledger l WHERE l.item_type_id = p.item_type_id), 0)::float8 END AS balance
      FROM store_products p LEFT JOIN item_types t ON t.id = p.item_type_id LEFT JOIN item_types par ON par.id = t.parent_id
      ORDER BY p.name`,
  })));
});

const productError = (e: unknown): never => {
  if (isDup(e)) throw new StockError("product_name_taken", "A product with this name already exists");
  if (e && typeof e === "object" && "code" in e && e.code === "23503") throw new StockError("item_missing", "item type not found", 404);
  throw e;
};

store.post("/products", requirePermission("inventory.manage"), zValidator("json", Product.partial({ description: true, photoUrl: true, itemTypeId: true, visible: true })), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const id = await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO store_products (tenant_id, name, description, price_paisa, photo_url, item_type_id, visible)
      SELECT ${u.tenantId}, ${b.name}, ${b.description || null}, ${takaToPaisa(b.priceTaka)}, ${b.photoUrl ?? null}, ${b.itemTypeId ?? null}::uuid, ${b.visible ?? true}
      WHERE ${b.itemTypeId ?? null}::uuid IS NULL OR EXISTS (SELECT 1 FROM item_types WHERE id = ${b.itemTypeId ?? null}::uuid)
      RETURNING id`;
    if (!r) throw new StockError("item_missing", "item type not found", 404);
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "store.product_added", entity: "store_product", entityId: r.id, diff: { name: b.name, priceTaka: b.priceTaka, visible: b.visible ?? true } });
    return r.id;
  }).catch(productError);
  return c.json({ id }, 201);
});

store.patch("/products/:id", requirePermission("inventory.manage"), zValidator("param", Id), zValidator("json", Product.partial()), async (c) => {
  const u = c.get("user");
  const { id } = c.req.valid("param");
  const b = c.req.valid("json");
  await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [cur] = await tx<{ name: string; price: string; visible: boolean }[]>`SELECT name, price_paisa::text AS price, visible FROM store_products WHERE id = ${id} FOR UPDATE`;
    if (!cur) throw new StockError("product_missing", "product not found", 404);
    if (b.itemTypeId && !(await tx`SELECT 1 FROM item_types WHERE id = ${b.itemTypeId}`).length) throw new StockError("item_missing", "item type not found", 404);
    await tx`
      UPDATE store_products SET
        name = COALESCE(${b.name ?? null}, name),
        description = CASE WHEN ${b.description !== undefined} THEN ${b.description || null} ELSE description END,
        price_paisa = COALESCE(${b.priceTaka === undefined ? null : takaToPaisa(b.priceTaka)}::bigint, price_paisa),
        photo_url = CASE WHEN ${b.photoUrl !== undefined} THEN ${b.photoUrl ?? null} ELSE photo_url END,
        item_type_id = CASE WHEN ${b.itemTypeId !== undefined} THEN ${b.itemTypeId ?? null}::uuid ELSE item_type_id END,
        visible = COALESCE(${b.visible ?? null}::boolean, visible)
      WHERE id = ${id}`;
    await appendActivity(tx, u.tenantId, {
      actorId: u.userId, action: "store.product_edited", entity: "store_product", entityId: id,
      diff: { before: { name: cur.name, pricePaisa: Number(cur.price), visible: cur.visible }, after: { ...b, ...(b.photoUrl ? { photoUrl: "[picture]" } : {}) } },
    });
  }).catch(productError);
  return c.json({ ok: true });
});

store.delete("/products/:id", requirePermission("inventory.manage"), zValidator("param", Id), async (c) => {
  const u = c.get("user");
  const { id } = c.req.valid("param");
  await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [cur] = await tx<{ name: string }[]>`SELECT name FROM store_products WHERE id = ${id} FOR UPDATE`;
    if (!cur) throw new StockError("product_missing", "product not found", 404);
    await keepDeleted(tx, u.tenantId, u.userId, { section: "inventory", table: "store_products", id, name: cur.name });
    await tx`DELETE FROM store_products WHERE id = ${id}`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "store.product_deleted", entity: "store_product", entityId: id, diff: { name: cur.name } });
  });
  return c.json({ ok: true });
});

store.get("/orders", requirePermission("inventory.view"), zValidator("query", z.object({ status: opt(z.enum(ORDER_STATUSES)), from: opt(day), to: opt(day) })), async (c) =>
  c.json(await tenantTx(c.get("deps").sql, c.get("user"), (tx) => storeOrders(tx, c.req.valid("query")))));

store.patch("/orders/:id", requirePermission("inventory.manage"), zValidator("param", Id), zValidator("json", z.object({
  status: z.enum(["confirmed", "delivered", "cancelled"]),
  method: z.enum(SALE_METHODS).optional(),
  note: z.string().trim().max(300).optional(),
})), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  await tenantTx(c.get("deps").sql, u, (tx) =>
    setStoreOrderStatus(tx, u.tenantId, u.userId, c.req.valid("param").id, { status: b.status, note: b.note || null, ...(b.method ? { method: b.method } : {}) }));
  return c.json({ ok: true });
});

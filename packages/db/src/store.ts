import { appendActivity, enqueue } from "./ledger.js";
import { moveStock, StockError } from "./inventory.js";
import type { Tx } from "./tenant.js";

export const SALE_METHODS = ["cash", "bkash", "nagad", "rocket", "bank", "card", "other"] as const;
export type SaleMethod = (typeof SALE_METHODS)[number];
export const ORDER_STATUSES = ["new", "confirmed", "delivered", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

async function nextNo(tx: Tx, tenantId: string, name: string): Promise<number> {
  const [n] = await tx<{ value: string }[]>`
    INSERT INTO counters (tenant_id, name, value) VALUES (${tenantId}, ${name}, 1)
    ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1 RETURNING value`;
  return Number(n!.value);
}

/* ───────── Sales ───────── */

export interface SaleInput {
  /** null = a store product that is not kept in Inventory */
  itemTypeId: string | null;
  itemName?: string;
  qty: number;
  unitPricePaisa: number;
  method: SaleMethod;
  clientId?: string | null;
  buyerName?: string | null;
  buyerPhone?: string | null;
  note?: string | null;
  /** YYYY-MM-DD; today when left out */
  soldOn?: string | null;
  orderLineId?: string | null;
  idempotencyKey?: string | null;
}

/** One sale = one row in inventory_sales and at most one line out of stock. The same key never sells twice. */
export async function sellItem(tx: Tx, tenantId: string, actorId: string | null, s: SaleInput) {
  let name = s.itemName ?? "";
  let unit: string | null = null;
  if (s.itemTypeId) {
    const [it] = await tx<{ name: string; unit: string }[]>`
      SELECT COALESCE(p.name || ' / ', '') || t.name AS name, t.unit
      FROM item_types t LEFT JOIN item_types p ON p.id = t.parent_id WHERE t.id = ${s.itemTypeId}`;
    if (!it) throw new StockError("item_missing", "item type not found", 404);
    name ||= it.name;
    unit = it.unit;
  }
  let { buyerName = null, buyerPhone = null } = s;
  if (s.clientId) {
    const [cl] = await tx<{ name: string; phone: string | null }[]>`SELECT name, phone FROM clients WHERE id = ${s.clientId}`;
    if (!cl) throw new StockError("buyer_missing", "client not found", 404);
    buyerName = cl.name;
    buyerPhone ??= cl.phone;
  }
  const amountPaisa = Math.round(s.qty * s.unitPricePaisa);
  const key = s.idempotencyKey || null;
  const same = key
    ? (await tx<{ id: string; saleNo: number }[]>`SELECT id, sale_no AS "saleNo" FROM inventory_sales WHERE idempotency_key = ${key}`)[0]
    : undefined;
  if (same) return { ...same, repeated: true, balance: null, lowStock: false };

  const saleNo = await nextNo(tx, tenantId, "inventory_sale");
  const [sale] = await tx<{ id: string }[]>`
    INSERT INTO inventory_sales (
      tenant_id, sale_no, source, order_line_id, item_type_id, item_name, unit, qty, unit_price_paisa, amount_paisa, method,
      client_id, buyer_name, buyer_phone, note, sold_by, received_at, idempotency_key
    ) VALUES (
      ${tenantId}, ${saleNo}, ${s.orderLineId ? "store" : "counter"}, ${s.orderLineId ?? null}, ${s.itemTypeId}, ${name}, ${unit}, ${s.qty},
      ${s.unitPricePaisa}, ${amountPaisa}, ${s.method}, ${s.clientId ?? null}, ${buyerName}, ${buyerPhone}, ${s.note ?? null}, ${actorId},
      COALESCE((${s.soldOn ?? null}::date + (now() AT TIME ZONE 'Asia/Dhaka')::time) AT TIME ZONE 'Asia/Dhaka', now()), ${key}
    )
    ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
    RETURNING id`;
  if (!sale) {
    // The same press arrived twice at the same moment: the other one made the sale.
    const [other] = await tx<{ id: string; saleNo: number }[]>`SELECT id, sale_no AS "saleNo" FROM inventory_sales WHERE idempotency_key = ${key}`;
    return { ...other!, repeated: true, balance: null, lowStock: false };
  }
  const moved = s.itemTypeId
    ? await moveStock(tx, tenantId, actorId, {
        itemTypeId: s.itemTypeId, qty: s.qty, reason: "sell", sellPricePaisa: s.unitPricePaisa, clientId: s.clientId ?? null, saleId: sale.id, note: `Sale #${saleNo}`,
      })
    : null;
  await appendActivity(tx, tenantId, {
    actorId, action: "inventory.sold", entity: "inventory_sale", entityId: sale.id,
    diff: { saleNo, item: name, qty: s.qty, amountPaisa, method: s.method, buyer: buyerName },
  });
  return { id: sale.id, saleNo, repeated: false, balance: moved?.balance ?? null, lowStock: moved?.lowStock ?? false };
}

/** Gives the stock back once and marks the money as returned. A store sale is undone from its order. */
export async function cancelSale(tx: Tx, tenantId: string, actorId: string | null, saleId: string, reason: string, fromOrder = false) {
  const [s] = await tx<{ sale_no: number; source: string; item_type_id: string | null; item_name: string; qty: string; client_id: string | null; amount_paisa: string; cancelled_at: Date | null }[]>`
    SELECT sale_no, source, item_type_id, item_name, qty::text, client_id, amount_paisa::text, cancelled_at FROM inventory_sales WHERE id = ${saleId} FOR UPDATE`;
  if (!s) throw new StockError("sale_missing", "sale not found", 404);
  if (s.cancelled_at) throw new StockError("sale_cancelled_already", "This sale is already cancelled");
  if (s.source === "store" && !fromOrder) throw new StockError("sale_from_order", "This sale came from a store order. Cancel the order");
  await tx`UPDATE inventory_sales SET cancelled_at = now(), cancelled_by = ${actorId}, cancel_reason = ${reason} WHERE id = ${saleId}`;
  if (s.item_type_id) {
    await moveStock(tx, tenantId, actorId, {
      itemTypeId: s.item_type_id, qty: Number(s.qty), reason: "return", clientId: s.client_id, saleId, note: `Sale #${s.sale_no} cancelled`,
    });
  }
  await appendActivity(tx, tenantId, {
    actorId, action: "inventory.sale_cancelled", entity: "inventory_sale", entityId: saleId,
    diff: { saleNo: s.sale_no, item: s.item_name, qty: Number(s.qty), amountPaisa: Number(s.amount_paisa), reason },
  });
}

export interface SalesFilter {
  from?: string | null;
  to?: string | null;
  categoryId?: string | null;
  clientId?: string | null;
  buyer?: string | null;
  soldBy?: string | null;
  method?: string | null;
}

export async function salesReport(tx: Tx, f: SalesFilter) {
  const like = f.buyer?.trim() ? `%${f.buyer.trim().replace(/[\\%_]/g, "\\$&")}%` : null;
  const items = await tx<{ amountPaisa: string; costPaisa: string | null; cancelledAt: Date | null }[]>`
    WITH cost AS (
      SELECT item_type_id, SUM(qty * unit_cost_paisa) / NULLIF(SUM(qty), 0) AS c
      FROM stock_ledger WHERE reason = 'purchase' AND unit_cost_paisa IS NOT NULL GROUP BY item_type_id)
    SELECT s.id, s.sale_no AS "saleNo", s.source, s.item_name AS "itemName", COALESCE(p.name, t.name) AS category, s.unit, s.qty::float8 AS qty,
           s.unit_price_paisa::text AS "unitPricePaisa", s.amount_paisa::text AS "amountPaisa",
           ROUND(cost.c * s.qty)::text AS "costPaisa", s.method, s.client_id AS "clientId", s.buyer_name AS "buyerName",
           s.buyer_phone AS "buyerPhone", s.note, u.name AS "soldByName", s.received_at AS "receivedAt",
           s.cancelled_at AS "cancelledAt", s.cancel_reason AS "cancelReason"
    FROM inventory_sales s
    LEFT JOIN item_types t ON t.id = s.item_type_id
    LEFT JOIN item_types p ON p.id = t.parent_id
    LEFT JOIN cost ON cost.item_type_id = s.item_type_id
    LEFT JOIN users u ON u.id = s.sold_by
    WHERE (${f.from ?? null}::date IS NULL OR s.received_at >= ${f.from ?? null}::date::timestamp AT TIME ZONE 'Asia/Dhaka')
      AND (${f.to ?? null}::date IS NULL OR s.received_at < (${f.to ?? null}::date + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')
      AND (${f.categoryId ?? null}::uuid IS NULL OR t.id = ${f.categoryId ?? null}::uuid OR t.parent_id = ${f.categoryId ?? null}::uuid)
      AND (${f.clientId ?? null}::uuid IS NULL OR s.client_id = ${f.clientId ?? null}::uuid)
      AND (${like}::text IS NULL OR s.buyer_name ILIKE ${like} OR s.buyer_phone ILIKE ${like})
      AND (${f.soldBy ?? null}::uuid IS NULL OR s.sold_by = ${f.soldBy ?? null}::uuid)
      AND (${f.method ?? null}::text IS NULL OR s.method = ${f.method ?? null})
    ORDER BY s.received_at DESC, s.sale_no DESC LIMIT 10000`;
  const kept = items.filter((x) => !x.cancelledAt);
  const sum = (pick: (x: (typeof kept)[number]) => number) => kept.reduce((a, x) => a + pick(x), 0);
  return {
    items,
    totals: {
      count: kept.length,
      cancelled: items.length - kept.length,
      amountPaisa: sum((x) => Number(x.amountPaisa)),
      // Only what was bought in with a price has a known cost; the rest is counted so the screen can say so.
      profitPaisa: sum((x) => (x.costPaisa === null ? 0 : Number(x.amountPaisa) - Number(x.costPaisa))),
      withoutCost: kept.filter((x) => x.costPaisa === null).length,
    },
  };
}

/* ───────── Store: the customer's side. Portal and mobile app both call these. ───────── */

export async function storeIsOpen(tx: Tx, tenantId: string): Promise<boolean> {
  const [s] = await tx<{ on: boolean }[]>`SELECT allow_store AS on FROM portal_feature_settings WHERE tenant_id = ${tenantId}`;
  return Boolean(s?.on);
}
async function needOpenStore(tx: Tx, tenantId: string) {
  if (!(await storeIsOpen(tx, tenantId))) throw new StockError("store_closed", "The store is turned off by your ISP", 403);
}

/** `inStock` only says yes or no: how much the ISP holds is not the customer's business. */
export async function customerStoreProducts(tx: Tx, tenantId: string) {
  await needOpenStore(tx, tenantId);
  return tx<{ id: string; name: string; description: string | null; pricePaisa: string; photoUrl: string | null; inStock: boolean }[]>`
    SELECT p.id, p.name, p.description, p.price_paisa::text AS "pricePaisa", p.photo_url AS "photoUrl",
           (p.item_type_id IS NULL OR COALESCE((SELECT SUM(l.qty) FROM stock_ledger l WHERE l.item_type_id = p.item_type_id), 0) >= 1) AS "inStock"
    FROM store_products p WHERE p.visible ORDER BY p.name`;
}

const orderRows = (tx: Tx, where: ReturnType<Tx>, limit: number) => tx`
  SELECT o.id, o.order_no AS "orderNo", o.client_id AS "clientId", o.customer_name AS "customerName", o.customer_phone AS "customerPhone",
         o.address, o.note, o.staff_note AS "staffNote", o.amount_paisa::text AS "amountPaisa", o.status, o.cancel_reason AS "cancelReason",
         o.cancelled_by_customer AS "cancelledByCustomer", o.created_at AS "createdAt", o.confirmed_at AS "confirmedAt",
         o.delivered_at AS "deliveredAt", o.cancelled_at AS "cancelledAt", u.name AS "updatedByName",
         (SELECT jsonb_agg(jsonb_build_object('name', l.name, 'qty', l.qty, 'unitPricePaisa', l.unit_price_paisa, 'fromStock', l.item_type_id IS NOT NULL) ORDER BY l.name)
          FROM store_order_lines l WHERE l.order_id = o.id) AS lines,
         (SELECT s.method FROM inventory_sales s JOIN store_order_lines l ON l.id = s.order_line_id WHERE l.order_id = o.id LIMIT 1) AS method
  FROM store_orders o LEFT JOIN users u ON u.id = o.updated_by
  WHERE ${where} ORDER BY o.created_at DESC LIMIT ${limit}`;

/** Open while the store is off too: a customer keeps seeing what was ordered. */
export async function customerStoreOrders(tx: Tx, clientId: string) {
  const rows = await orderRows(tx, tx`o.client_id = ${clientId}`, 30);
  return rows.map(({ staffNote: _s, updatedByName: _u, clientId: _c, ...o }) => o);
}

export async function placeStoreOrder(
  tx: Tx,
  o: { tenantId: string; clientId: string; lines: { productId: string; qty: number }[]; note?: string | null; idempotencyKey?: string | null },
): Promise<{ id: string; orderNo: number; amountPaisa: number }> {
  await needOpenStore(tx, o.tenantId);
  const [cl] = await tx<{ name: string; phone: string | null; address: string | null }[]>`
    SELECT name, phone, address FROM clients WHERE id = ${o.clientId} AND deleted_at IS NULL FOR UPDATE`;
  if (!cl) throw new StockError("buyer_missing", "client not found", 404);
  const key = o.idempotencyKey || null;
  if (key) {
    const [same] = await tx<{ id: string; orderNo: number; amount: string }[]>`
      SELECT id, order_no AS "orderNo", amount_paisa::text AS amount FROM store_orders WHERE client_id = ${o.clientId} AND idempotency_key = ${key}`;
    if (same) return { id: same.id, orderNo: same.orderNo, amountPaisa: Number(same.amount) };
  }
  const [open] = await tx<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM store_orders WHERE client_id = ${o.clientId} AND status = 'new'`;
  if (open!.n >= 5) throw new StockError("too_many_orders", "Five orders are already waiting. Let your ISP answer them first");

  const qty = new Map<string, number>();
  for (const l of o.lines) qty.set(l.productId, (qty.get(l.productId) ?? 0) + l.qty);
  const products = await tx<{ id: string; name: string; price: string; item: string | null; balance: string }[]>`
    SELECT p.id, p.name, p.price_paisa::text AS price, p.item_type_id AS item,
           COALESCE((SELECT SUM(l.qty) FROM stock_ledger l WHERE l.item_type_id = p.item_type_id), 0)::text AS balance
    FROM store_products p WHERE p.visible AND p.id = ANY(${[...qty.keys()]}::uuid[])`;
  if (!qty.size || products.length !== qty.size) throw new StockError("product_gone", "One of the products is no longer sold");
  const perItem = new Map<string, number>();
  for (const p of products) {
    if (!p.item) continue;
    const need = (perItem.get(p.item) ?? 0) + qty.get(p.id)!;
    if (need > Number(p.balance)) throw new StockError("product_out_of_stock", `${p.name} is not in stock in that quantity`, 409, { item: p.name });
    perItem.set(p.item, need);
  }
  const amountPaisa = products.reduce((a, p) => a + Number(p.price) * qty.get(p.id)!, 0);
  const orderNo = await nextNo(tx, o.tenantId, "store_order");
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO store_orders (tenant_id, order_no, client_id, customer_name, customer_phone, address, note, amount_paisa, idempotency_key)
    VALUES (${o.tenantId}, ${orderNo}, ${o.clientId}, ${cl.name}, ${cl.phone}, ${cl.address}, ${o.note || null}, ${amountPaisa}, ${key})
    RETURNING id`;
  for (const p of products) {
    await tx`
      INSERT INTO store_order_lines (tenant_id, order_id, product_id, item_type_id, name, qty, unit_price_paisa)
      VALUES (${o.tenantId}, ${row!.id}, ${p.id}, ${p.item}, ${p.name}, ${qty.get(p.id)!}, ${p.price})`;
  }
  await enqueue(tx, o.tenantId, "notify.telegram", {
    event: "store_order",
    text: `New store order #${orderNo}\n${cl.name}\n${products.map((p) => `${p.name} × ${qty.get(p.id)}`).join("\n")}\nTotal: ৳${amountPaisa / 100}`,
  });
  await appendActivity(tx, o.tenantId, { action: "store.order_placed", entity: "store_order", entityId: row!.id, diff: { orderNo, customer: cl.name, amountPaisa } });
  return { id: row!.id, orderNo, amountPaisa };
}

/** The customer may take an order back only until the ISP has answered it. */
export async function cancelOwnStoreOrder(tx: Tx, tenantId: string, clientId: string, orderId: string) {
  const [o] = await tx<{ status: string; order_no: number }[]>`SELECT status, order_no FROM store_orders WHERE id = ${orderId} AND client_id = ${clientId} FOR UPDATE`;
  if (!o) throw new StockError("order_missing", "order not found", 404);
  if (o.status !== "new") throw new StockError("order_taken", "Your ISP has already taken this order. Call them to cancel it");
  await tx`UPDATE store_orders SET status = 'cancelled', cancelled_at = now(), cancelled_by_customer = true WHERE id = ${orderId}`;
  await appendActivity(tx, tenantId, { action: "store.order_cancelled", entity: "store_order", entityId: orderId, diff: { orderNo: o.order_no, byCustomer: true } });
}

/* ───────── Store: the merchant's side ───────── */

export async function storeOrders(tx: Tx, f: { status?: string | null; from?: string | null; to?: string | null }) {
  const items = await orderRows(tx, tx`
    (${f.status ?? null}::text IS NULL OR o.status = ${f.status ?? null})
    AND (${f.from ?? null}::date IS NULL OR o.created_at >= ${f.from ?? null}::date::timestamp AT TIME ZONE 'Asia/Dhaka')
    AND (${f.to ?? null}::date IS NULL OR o.created_at < (${f.to ?? null}::date + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')`, 10_000);
  const rows = await tx<{ status: OrderStatus; n: number }[]>`SELECT status, COUNT(*)::int AS n FROM store_orders GROUP BY status`;
  const counts = Object.fromEntries(ORDER_STATUSES.map((s) => [s, rows.find((r) => r.status === s)?.n ?? 0])) as Record<OrderStatus, number>;
  return { items, counts };
}

const NEXT: Record<OrderStatus, OrderStatus[]> = { new: ["confirmed", "delivered", "cancelled"], confirmed: ["delivered", "cancelled"], delivered: ["cancelled"], cancelled: [] };

/**
 * Delivered = handed over and paid: every line becomes one sale and leaves stock. Cancelling a delivered order undoes those sales.
 * The order row is locked, so two people pressing at once move the stock once.
 */
export async function setStoreOrderStatus(
  tx: Tx, tenantId: string, actorId: string | null, orderId: string,
  to: { status: Exclude<OrderStatus, "new">; method?: SaleMethod; note?: string | null },
) {
  const [o] = await tx<{ status: OrderStatus; order_no: number; client_id: string | null; customer_name: string; customer_phone: string | null; amount: string }[]>`
    SELECT status, order_no, client_id, customer_name, customer_phone, amount_paisa::text AS amount FROM store_orders WHERE id = ${orderId} FOR UPDATE`;
  if (!o) throw new StockError("order_missing", "order not found", 404);
  if (!NEXT[o.status].includes(to.status)) throw new StockError("order_step", `The order is already ${o.status}`);
  if (to.status === "delivered") {
    if (!to.method) throw new StockError("order_method", "Say how the money was paid", 422);
    const lines = await tx<{ id: string; item: string | null; name: string; qty: number; price: string }[]>`
      SELECT id, item_type_id AS item, name, qty, unit_price_paisa::text AS price FROM store_order_lines WHERE order_id = ${orderId} ORDER BY item_type_id, id`;
    for (const l of lines) {
      await sellItem(tx, tenantId, actorId, {
        itemTypeId: l.item, itemName: l.name, qty: l.qty, unitPricePaisa: Number(l.price), method: to.method,
        clientId: o.client_id, buyerName: o.customer_name, buyerPhone: o.customer_phone, note: `Store order #${o.order_no}`, orderLineId: l.id,
      });
    }
  }
  if (to.status === "cancelled" && o.status === "delivered") {
    const sales = await tx<{ id: string }[]>`
      SELECT s.id FROM inventory_sales s JOIN store_order_lines l ON l.id = s.order_line_id WHERE l.order_id = ${orderId} AND s.cancelled_at IS NULL ORDER BY s.item_type_id, s.id`;
    for (const s of sales) await cancelSale(tx, tenantId, actorId, s.id, to.note || `Store order #${o.order_no} cancelled`, true);
  }
  await tx`
    UPDATE store_orders SET
      status = ${to.status}, updated_by = ${actorId},
      confirmed_at = CASE WHEN ${to.status === "confirmed"} THEN now() ELSE confirmed_at END,
      delivered_at = CASE WHEN ${to.status === "delivered"} THEN now() ELSE delivered_at END,
      cancelled_at = CASE WHEN ${to.status === "cancelled"} THEN now() ELSE cancelled_at END,
      cancel_reason = CASE WHEN ${to.status === "cancelled"} THEN ${to.note ?? null} ELSE cancel_reason END,
      staff_note = CASE WHEN ${to.status !== "cancelled"} THEN COALESCE(${to.note ?? null}, staff_note) ELSE staff_note END
    WHERE id = ${orderId}`;
  await appendActivity(tx, tenantId, {
    actorId, action: `store.order_${to.status}`, entity: "store_order", entityId: orderId,
    diff: { orderNo: o.order_no, from: o.status, customer: o.customer_name, amountPaisa: Number(o.amount), ...(to.method ? { method: to.method } : {}), ...(to.note ? { note: to.note } : {}) },
  });
}

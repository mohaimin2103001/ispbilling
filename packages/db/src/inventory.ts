import { appendActivity, enqueue } from "./ledger.js";
import type { Tx } from "./tenant.js";

export type StockReason = "purchase" | "issue" | "sell" | "return" | "adjust";
export type Unit = "pcs" | "meter" | "packet" | "box";

export async function createItemType(tx: Tx, tenantId: string, i: { name: string; unit: Unit; parentId?: string | null; lowStockAt?: number }) {
  const [r] = await tx<{ id: string }[]>`
    INSERT INTO item_types (tenant_id, parent_id, name, unit, low_stock_at)
    VALUES (${tenantId}, ${i.parentId ?? null}, ${i.name}, ${i.unit}, ${i.lowStockAt ?? 0}) RETURNING id`;
  return r!.id;
}

export async function stockBalance(tx: Tx, itemTypeId: string): Promise<number> {
  const [r] = await tx<{ q: string }[]>`SELECT COALESCE(SUM(qty), 0) AS q FROM stock_ledger WHERE item_type_id = ${itemTypeId}`;
  return Number(r!.q);
}

export interface StockMove {
  itemTypeId: string;
  /** positive magnitude; the sign is derived from the reason */
  qty: number;
  reason: StockReason;
  unitCostPaisa?: number;
  sellPricePaisa?: number;
  clientId?: string | null;
  note?: string | null;
}

/**
 * Append a ledger line. Issues/sales are refused if they would make stock negative (the type row is
 * locked so two concurrent issues cannot both pass). Crossing the low-stock threshold queues an alert.
 */
export async function moveStock(tx: Tx, tenantId: string, actorId: string | null, m: StockMove) {
  if (!(m.qty > 0)) throw new RangeError("qty must be > 0");
  const [it] = await tx<{ low_stock_at: string; name: string }[]>`SELECT low_stock_at, name FROM item_types WHERE id = ${m.itemTypeId} FOR UPDATE`;
  if (!it) throw new Error("item type not found");
  const signed = m.reason === "issue" || m.reason === "sell" ? -m.qty : m.qty;
  const before = await stockBalance(tx, m.itemTypeId);
  if (before + signed < 0) throw new Error(`insufficient stock: have ${before}, need ${m.qty}`);
  await tx`
    INSERT INTO stock_ledger (tenant_id, item_type_id, qty, reason, unit_cost_paisa, sell_price_paisa, client_id, note, created_by)
    VALUES (${tenantId}, ${m.itemTypeId}, ${signed}, ${m.reason}, ${m.unitCostPaisa ?? null}, ${m.sellPricePaisa ?? null},
            ${m.clientId ?? null}, ${m.note ?? null}, ${actorId})`;
  const after = before + signed;
  const threshold = Number(it.low_stock_at);
  const lowNow = threshold > 0 && after <= threshold && before > threshold;
  if (lowNow) await enqueue(tx, tenantId, "notify.telegram", { event: "low_stock", itemTypeId: m.itemTypeId, name: it.name, balance: after });
  await appendActivity(tx, tenantId, { actorId, action: `stock.${m.reason}`, entity: "item_type", entityId: m.itemTypeId, diff: { qty: signed, after } });
  return { balance: after, lowStock: lowNow };
}

export async function stockReport(tx: Tx) {
  return tx<{ id: string; name: string; parent: string | null; unit: string; balance: string; lowStockAt: string; low: boolean }[]>`
    SELECT t.id, t.name, p.name AS parent, t.unit, COALESCE(SUM(l.qty), 0) AS balance, t.low_stock_at AS "lowStockAt",
           (t.low_stock_at > 0 AND COALESCE(SUM(l.qty), 0) <= t.low_stock_at) AS low
    FROM item_types t LEFT JOIN item_types p ON p.id = t.parent_id LEFT JOIN stock_ledger l ON l.item_type_id = t.id
    GROUP BY t.id, p.name ORDER BY p.name NULLS FIRST, t.name`;
}

/** Profit = sold price − purchase cost, per type (uses average purchase cost). Phase 2 report, cheap to expose now. */
export async function profitByType(tx: Tx) {
  return tx<{ id: string; name: string; soldQty: string; revenuePaisa: string; costPaisa: string; profitPaisa: string }[]>`
    WITH avg_cost AS (
      SELECT item_type_id, SUM(qty * unit_cost_paisa) / NULLIF(SUM(qty), 0) AS c
      FROM stock_ledger WHERE reason = 'purchase' AND unit_cost_paisa IS NOT NULL GROUP BY item_type_id)
    SELECT t.id, t.name, COALESCE(SUM(-l.qty), 0) AS "soldQty",
           COALESCE(SUM(-l.qty * l.sell_price_paisa), 0)::bigint AS "revenuePaisa",
           COALESCE(SUM(-l.qty * COALESCE(a.c, 0)), 0)::bigint AS "costPaisa",
           COALESCE(SUM(-l.qty * (l.sell_price_paisa - COALESCE(a.c, 0))), 0)::bigint AS "profitPaisa"
    FROM item_types t JOIN stock_ledger l ON l.item_type_id = t.id AND l.reason = 'sell'
    LEFT JOIN avg_cost a ON a.item_type_id = t.id GROUP BY t.id, t.name ORDER BY t.name`;
}

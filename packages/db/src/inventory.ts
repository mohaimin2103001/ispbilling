import { dhakaToday } from "@isp/domain";
import { addExpense } from "./accounts.js";
import { appendActivity, enqueue } from "./ledger.js";
import type { Tx } from "./tenant.js";

export type StockReason = "purchase" | "issue" | "sell" | "return" | "adjust";
export const UNITS = ["pcs", "meter", "packet", "box", "roll", "set", "bottle", "litre", "kg"] as const;
export type Unit = (typeof UNITS)[number];

/** A refusal the screens translate by its code; `info` carries the numbers for the message. */
export class StockError extends Error {
  constructor(readonly code: string, message: string, readonly status: 403 | 404 | 409 | 422 = 409, readonly info: Record<string, string | number> = {}) {
    super(message);
  }
}
export const stockShort = (item: string, unit: string, have: number, need: number) =>
  new StockError("stock_short", `insufficient stock: have ${have}, need ${need} (${item})`, 422, { item, unit, have, need });

export type ItemCategoryKind = "general" | "fiber" | "tj_box" | "splitter" | "onu" | "router";

export async function createItemType(
  tx: Tx,
  tenantId: string,
  i: {
    name: string;
    unit: Unit;
    parentId?: string | null;
    lowStockAt?: number;
    categoryKind?: ItemCategoryKind;
    tjPorts?: 2 | 4 | 8 | 10 | 12 | null;
    splitterRatio?: "1:2" | "1:4" | "1:8" | "1:16" | null;
    sellPricePaisa?: number | null;
    catalogKey?: string | null;
  },
) {
  const [r] = await tx<{ id: string }[]>`
    INSERT INTO item_types (tenant_id, parent_id, name, unit, low_stock_at, category_kind, tj_ports, splitter_ratio, sell_price_paisa, catalog_key)
    VALUES (
      ${tenantId}, ${i.parentId ?? null}, ${i.name}, ${i.unit}, ${i.lowStockAt ?? 0},
      ${i.categoryKind ?? "general"}, ${i.tjPorts ?? null}, ${i.splitterRatio ?? null},
      ${i.sellPricePaisa ?? null}, ${i.catalogKey ?? null}
    ) RETURNING id`;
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
  /** only for "adjust": the count was lower than the books */
  out?: boolean;
  saleId?: string | null;
  unitCostPaisa?: number;
  sellPricePaisa?: number;
  clientId?: string | null;
  technicianId?: string | null;
  locationLabel?: string | null;
  ticketId?: string | null;
  note?: string | null;
}

/**
 * Append a ledger line.
 * - Issues/sales refuse negative balance.
 * - Purchases with unitCostPaisa > 0 automatically create an Accounts expense in the same transaction.
 * - Crossing low-stock threshold queues an alert.
 */
export async function moveStock(tx: Tx, tenantId: string, actorId: string | null, m: StockMove) {
  if (!(m.qty > 0)) throw new RangeError("qty must be > 0");
  const [it] = await tx<{ low_stock_at: string; name: string; unit: string }[]>`
    SELECT t.low_stock_at, COALESCE(p.name || ' / ', '') || t.name AS name, t.unit
    FROM item_types t LEFT JOIN item_types p ON p.id = t.parent_id WHERE t.id = ${m.itemTypeId} FOR UPDATE OF t`;
  if (!it) throw new Error("item type not found");
  const signed = m.reason === "issue" || m.reason === "sell" || (m.reason === "adjust" && m.out) ? -m.qty : m.qty;
  const before = await stockBalance(tx, m.itemTypeId);
  if (signed < 0 && before + signed < 0) throw stockShort(it.name, it.unit, before, m.qty);

  let expenseId: string | null = null;
  const totalCostPaisa = m.reason === "purchase" && m.unitCostPaisa && m.unitCostPaisa > 0
    ? Math.round(m.qty * m.unitCostPaisa)
    : 0;
  if (totalCostPaisa > 0) {
    const [catRow] = await tx<{ id: string }[]>`
      INSERT INTO expense_categories (tenant_id, name) VALUES (${tenantId}, 'Inventory Purchase')
      ON CONFLICT (tenant_id, name) DO UPDATE SET name = expense_categories.name
      RETURNING id`;
    expenseId = await addExpense(tx, tenantId, actorId, {
      categoryId: catRow!.id,
      amountPaisa: totalCostPaisa,
      spentOn: dhakaToday(),
      note: `Stock purchase: ${it.name} × ${m.qty}${m.note ? ` (${m.note})` : ""}`,
    });
  }

  await tx`
    INSERT INTO stock_ledger (
      tenant_id, item_type_id, qty, reason, unit_cost_paisa, sell_price_paisa,
      client_id, technician_id, location_label, ticket_id, expense_id, note, sale_id, created_by
    )
    VALUES (
      ${tenantId}, ${m.itemTypeId}, ${signed}, ${m.reason}, ${m.unitCostPaisa ?? null}, ${m.sellPricePaisa ?? null},
      ${m.clientId ?? null}, ${m.technicianId ?? null}, ${m.locationLabel ?? null},
      ${m.ticketId ?? null}, ${expenseId}, ${m.note ?? null}, ${m.saleId ?? null}, ${actorId}
    )`;
  const after = Number((before + signed).toFixed(3));
  const threshold = Number(it.low_stock_at);
  const crossedLow = threshold > 0 && after <= threshold && before > threshold;
  if (crossedLow) {
    await enqueue(tx, tenantId, "notify.telegram", { event: "low_stock", itemTypeId: m.itemTypeId, name: it.name, balance: after, text: `Low stock: ${it.name} — ${after} ${it.unit} left` });
  }
  await appendActivity(tx, tenantId, {
    actorId,
    action: `stock.${m.reason}`,
    entity: "item_type",
    entityId: m.itemTypeId,
    diff: { item: it.name, qty: signed, after, expenseId, clientId: m.clientId ?? null, saleId: m.saleId ?? null, locationLabel: m.locationLabel ?? null, technicianId: m.technicianId ?? null },
  });
  return { balance: after, lowStock: crossedLow, expenseId };
}

export async function stockReport(tx: Tx, withHidden = false) {
  return tx<{
    id: string;
    name: string;
    parent: string | null;
    unit: string;
    categoryKind: string;
    tjPorts: number | null;
    splitterRatio: string | null;
    balance: string;
    lowStockAt: string;
    low: boolean;
    parentId: string | null;
    sellPricePaisa: string | null;
    hidden: boolean;
    used: boolean;
  }[]>`
    SELECT t.id, t.name, p.name AS parent, t.unit,
           COALESCE(t.category_kind, 'general') AS "categoryKind",
           t.tj_ports AS "tjPorts",
           t.splitter_ratio AS "splitterRatio",
           COALESCE(SUM(l.qty), 0) AS balance, t.low_stock_at AS "lowStockAt",
           (t.low_stock_at > 0 AND COALESCE(SUM(l.qty), 0) <= t.low_stock_at) AS low,
           t.parent_id AS "parentId", t.sell_price_paisa::text AS "sellPricePaisa",
           t.archived_at IS NOT NULL AS hidden, COUNT(l.id) > 0 AS used
    FROM item_types t LEFT JOIN item_types p ON p.id = t.parent_id LEFT JOIN stock_ledger l ON l.item_type_id = t.id
    WHERE ${withHidden} OR t.archived_at IS NULL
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
      AND NOT EXISTS (SELECT 1 FROM inventory_sales s WHERE s.id = l.sale_id AND s.cancelled_at IS NOT NULL)
    LEFT JOIN avg_cost a ON a.item_type_id = t.id GROUP BY t.id, t.name ORDER BY t.name`;
}

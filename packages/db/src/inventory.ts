import { dhakaToday } from "@isp/domain";
import { addExpense } from "./accounts.js";
import { appendActivity, enqueue } from "./ledger.js";
import type { Tx } from "./tenant.js";

export type StockReason = "purchase" | "issue" | "sell" | "return" | "adjust";
export type Unit = "pcs" | "meter" | "packet" | "box";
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
  },
) {
  const [r] = await tx<{ id: string }[]>`
    INSERT INTO item_types (tenant_id, parent_id, name, unit, low_stock_at, category_kind, tj_ports, splitter_ratio)
    VALUES (
      ${tenantId}, ${i.parentId ?? null}, ${i.name}, ${i.unit}, ${i.lowStockAt ?? 0},
      ${i.categoryKind ?? "general"}, ${i.tjPorts ?? null}, ${i.splitterRatio ?? null}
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
  const [it] = await tx<{ low_stock_at: string; name: string }[]>`
    SELECT low_stock_at, name FROM item_types WHERE id = ${m.itemTypeId} FOR UPDATE`;
  if (!it) throw new Error("item type not found");
  const signed = m.reason === "issue" || m.reason === "sell" ? -m.qty : m.qty;
  const before = await stockBalance(tx, m.itemTypeId);
  if (before + signed < 0) throw new Error(`insufficient stock: have ${before}, need ${m.qty}`);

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
      client_id, technician_id, location_label, ticket_id, expense_id, note, created_by
    )
    VALUES (
      ${tenantId}, ${m.itemTypeId}, ${signed}, ${m.reason}, ${m.unitCostPaisa ?? null}, ${m.sellPricePaisa ?? null},
      ${m.clientId ?? null}, ${m.technicianId ?? null}, ${m.locationLabel ?? null},
      ${m.ticketId ?? null}, ${expenseId}, ${m.note ?? null}, ${actorId}
    )`;
  const after = before + signed;
  const threshold = Number(it.low_stock_at);
  const crossedLow = threshold > 0 && after <= threshold && before > threshold;
  if (crossedLow) {
    await enqueue(tx, tenantId, "notify.telegram", { event: "low_stock", itemTypeId: m.itemTypeId, name: it.name, balance: after });
  }
  await appendActivity(tx, tenantId, {
    actorId,
    action: `stock.${m.reason}`,
    entity: "item_type",
    entityId: m.itemTypeId,
    diff: { qty: signed, after, expenseId, locationLabel: m.locationLabel ?? null, technicianId: m.technicianId ?? null },
  });
  return { balance: after, lowStock: crossedLow, expenseId };
}

export async function stockReport(tx: Tx) {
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
  }[]>`
    SELECT t.id, t.name, p.name AS parent, t.unit,
           COALESCE(t.category_kind, 'general') AS "categoryKind",
           t.tj_ports AS "tjPorts",
           t.splitter_ratio AS "splitterRatio",
           COALESCE(SUM(l.qty), 0) AS balance, t.low_stock_at AS "lowStockAt",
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

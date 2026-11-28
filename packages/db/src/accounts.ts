import { appendActivity } from "./ledger.js";
import type { Tx } from "./tenant.js";

export async function addExpense(
  tx: Tx, tenantId: string, actorId: string | null,
  e: { categoryId: string; amountPaisa: number; spentOn: string; note?: string },
) {
  if (!Number.isInteger(e.amountPaisa) || e.amountPaisa <= 0) throw new RangeError("amount must be a positive integer (paisa)");
  const [r] = await tx<{ id: string }[]>`
    INSERT INTO expenses (tenant_id, category_id, amount_paisa, spent_on, note, created_by)
    VALUES (${tenantId}, ${e.categoryId}, ${e.amountPaisa}, ${e.spentOn}, ${e.note ?? null}, ${actorId}) RETURNING id`;
  await appendActivity(tx, tenantId, { actorId, action: "expense.created", entity: "expense", entityId: r!.id, diff: { amountPaisa: e.amountPaisa } });
  return r!.id;
}

/** Month totals restart from zero every month by construction (grouped by month); history is never deleted. */
export async function expenseMonth(tx: Tx, month: string /* YYYY-MM */) {
  const rows = await tx<{ category: string; total: string }[]>`
    SELECT c.name AS category, SUM(e.amount_paisa) AS total
    FROM expenses e JOIN expense_categories c ON c.id = e.category_id
    WHERE to_char(e.spent_on, 'YYYY-MM') = ${month} GROUP BY c.name ORDER BY c.name`;
  const byCategory = rows.map((r) => ({ category: r.category, totalPaisa: Number(r.total) }));
  return { month, totalPaisa: byCategory.reduce((s, r) => s + r.totalPaisa, 0), byCategory };
}

/** Income vs expense for a month (collections are payments received that month, Asia/Dhaka). */
export async function monthSummary(tx: Tx, month: string) {
  const [inc] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM payments
    WHERE to_char(received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = ${month}`;
  const exp = await expenseMonth(tx, month);
  const incomePaisa = Number(inc!.t);
  return { month, incomePaisa, expensePaisa: exp.totalPaisa, netPaisa: incomePaisa - exp.totalPaisa };
}

import { appendActivity } from "./ledger.js";
import type { Tx } from "./tenant.js";

export async function getCashBalancePaisa(tx: Tx, tenantId: string): Promise<number> {
  const [pay] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM payments
    WHERE tenant_id = ${tenantId} AND method = 'cash' AND COALESCE(is_test, false) = false`;
  const [exp] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM expenses
    WHERE tenant_id = ${tenantId} AND COALESCE(account_type, 'cash') = 'cash'`;
  return Number(pay?.t ?? 0) - Number(exp?.t ?? 0);
}

export async function addExpense(
  tx: Tx, tenantId: string, actorId: string | null,
  e: {
    categoryId: string;
    amountPaisa: number;
    spentOn: string;
    note?: string;
    branchId?: string | null;
    accountType?: "cash" | "bank";
    bankAccountId?: string | null;
    payrollId?: string | null;
  },
) {
  if (!Number.isInteger(e.amountPaisa) || e.amountPaisa <= 0) throw new RangeError("amount must be a positive integer (paisa)");
  const [r] = await tx<{ id: string }[]>`
    INSERT INTO expenses (tenant_id, category_id, amount_paisa, spent_on, note, created_by, branch_id, account_type, bank_account_id, payroll_id)
    VALUES (
      ${tenantId}, ${e.categoryId}, ${e.amountPaisa}, ${e.spentOn}, ${e.note ?? null}, ${actorId},
      ${e.branchId ?? null}, ${e.accountType ?? "cash"}, ${e.bankAccountId ?? null}, ${e.payrollId ?? null}
    ) RETURNING id`;
  await appendActivity(tx, tenantId, { actorId, action: "expense.created", entity: "expense", entityId: r!.id, diff: { amountPaisa: e.amountPaisa } });
  return r!.id;
}

/** Month totals restart from zero every month by construction (grouped by month); history is never deleted. */
export async function expenseMonth(tx: Tx, month: string /* YYYY-MM */) {
  const rows = await tx<{ category: string; total: string }[]>`
    SELECT c.name AS category, SUM(e.amount_paisa) AS total
    FROM expenses e JOIN expense_categories c ON c.id = e.category_id
    WHERE to_char(e.spent_on, 'YYYY-MM') = ${month} GROUP BY c.name ORDER BY c.name`;
  const items = await tx<{
    id: string;
    category: string;
    amountPaisa: string;
    spentOn: string;
    note: string | null;
    branchName: string | null;
    accountType: string;
    bankName: string | null;
  }[]>`
    SELECT e.id, c.name AS category, e.amount_paisa AS "amountPaisa",
           to_char(e.spent_on, 'YYYY-MM-DD') AS "spentOn", e.note,
           b.name AS "branchName", COALESCE(e.account_type, 'cash') AS "accountType",
           ba.account_name AS "bankName"
    FROM expenses e
    JOIN expense_categories c ON c.id = e.category_id
    LEFT JOIN branches b ON b.id = e.branch_id
    LEFT JOIN bank_accounts ba ON ba.id = e.bank_account_id
    WHERE to_char(e.spent_on, 'YYYY-MM') = ${month}
    ORDER BY e.spent_on DESC, e.created_at DESC
    LIMIT 200`;
  const byCategory = rows.map((r) => ({ category: r.category, totalPaisa: Number(r.total) }));
  return {
    month,
    totalPaisa: byCategory.reduce((s, r) => s + r.totalPaisa, 0),
    byCategory,
    items: items.map((i) => ({ ...i, amountPaisa: Number(i.amountPaisa) })),
  };
}

/** Income vs expense for a month (collections are payments received that month, Asia/Dhaka). */
export async function monthSummary(tx: Tx, month: string) {
  const [inc] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM payments
    WHERE to_char(received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = ${month}
      AND COALESCE(is_test, false) = false`;
  const exp = await expenseMonth(tx, month);
  const incomePaisa = Number(inc!.t);
  return { month, incomePaisa, expensePaisa: exp.totalPaisa, netPaisa: incomePaisa - exp.totalPaisa };
}

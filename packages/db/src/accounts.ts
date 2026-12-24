import { appendActivity } from "./ledger.js";
import type { Tx } from "./tenant.js";

export async function getCashBalancePaisa(tx: Tx, tenantId: string): Promise<number> {
  const [pay] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM payments
    WHERE tenant_id = ${tenantId} AND method = 'cash'
      AND COALESCE(is_test, false) = false
      AND COALESCE(is_reversed, false) = false`;
  const [exp] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM expenses
    WHERE tenant_id = ${tenantId} AND COALESCE(account_type, 'cash') = 'cash'`;
  const [hot] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM hotspot_sales WHERE tenant_id = ${tenantId} AND method = 'cash'`;
  // Cash put into a bank leaves the hand, cash taken out of a bank comes back into it.
  const [bank] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(CASE kind WHEN 'withdraw' THEN amount_paisa WHEN 'deposit' THEN -amount_paisa ELSE 0 END), 0) AS t
    FROM bank_transactions WHERE tenant_id = ${tenantId}`;
  const [own] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(CASE kind WHEN 'owner_out' THEN -amount_paisa ELSE amount_paisa END), 0) AS t
    FROM cash_entries WHERE tenant_id = ${tenantId}`;
  const [sold] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM inventory_sales WHERE tenant_id = ${tenantId} AND method = 'cash' AND cancelled_at IS NULL`;
  return Number(pay?.t ?? 0) + Number(hot?.t ?? 0) + Number(sold?.t ?? 0) + Number(bank?.t ?? 0) + Number(own?.t ?? 0) - Number(exp?.t ?? 0);
}

export interface BankBalance { id: string; bankName: string; accountName: string; accountNo: string; status: string; balancePaisa: number }

/** How much each bank should hold by what was written down here. The software never talks to a bank. */
export async function bankBalances(tx: Tx, tenantId: string): Promise<BankBalance[]> {
  const rows = await tx<(Omit<BankBalance, "balancePaisa"> & { bal: string })[]>`
    SELECT ba.id, ba.bank_name AS "bankName", ba.account_name AS "accountName", ba.account_no AS "accountNo", ba.status,
           ba.opening_balance_paisa + COALESCE(SUM(CASE WHEN bt.kind IN ('deposit', 'income', 'transfer_in') THEN bt.amount_paisa ELSE -bt.amount_paisa END), 0) AS bal
    FROM bank_accounts ba LEFT JOIN bank_transactions bt ON bt.bank_account_id = ba.id
    WHERE ba.tenant_id = ${tenantId}
    GROUP BY ba.id ORDER BY ba.bank_name, ba.created_at`;
  return rows.map(({ bal, ...b }) => ({ ...b, balancePaisa: Number(bal) }));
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
    bankTransactionId?: string | null;
  },
) {
  if (!Number.isInteger(e.amountPaisa) || e.amountPaisa <= 0) throw new RangeError("amount must be a positive integer (paisa)");
  const [r] = await tx<{ id: string }[]>`
    INSERT INTO expenses (tenant_id, category_id, amount_paisa, spent_on, note, created_by, branch_id, account_type, bank_account_id, payroll_id, bank_transaction_id)
    VALUES (
      ${tenantId}, ${e.categoryId}, ${e.amountPaisa}, ${e.spentOn}, ${e.note ?? null}, ${actorId},
      ${e.branchId ?? null}, ${e.accountType ?? "cash"}, ${e.bankAccountId ?? null}, ${e.payrollId ?? null}, ${e.bankTransactionId ?? null}
    ) RETURNING id`;
  await appendActivity(tx, tenantId, { actorId, action: "expense.created", entity: "expense", entityId: r!.id, diff: { amountPaisa: e.amountPaisa } });
  return r!.id;
}

/** Month totals restart from zero every month by construction (grouped by month); history is never deleted. */
export async function expenseMonth(
  tx: Tx,
  month: string /* YYYY-MM */,
  filters?: { createdBy?: string | null; dateFrom?: string | null; dateTo?: string | null; categoryId?: string | null },
) {
  const rows = await tx<{ category: string; total: string }[]>`
    SELECT c.name AS category, SUM(e.amount_paisa) AS total
    FROM expenses e JOIN expense_categories c ON c.id = e.category_id
    WHERE (${filters?.dateFrom || null}::date IS NULL AND ${filters?.dateTo || null}::date IS NULL AND to_char(e.spent_on, 'YYYY-MM') = ${month}
           OR (${filters?.dateFrom || null}::date IS NOT NULL AND e.spent_on >= ${filters?.dateFrom || null}::date AND e.spent_on <= COALESCE(${filters?.dateTo || null}::date, '2999-12-31'::date))
           OR (${filters?.dateFrom || null}::date IS NULL AND ${filters?.dateTo || null}::date IS NOT NULL AND e.spent_on <= ${filters?.dateTo || null}::date))
      AND (${filters?.createdBy || null}::uuid IS NULL OR e.created_by = ${filters?.createdBy || null}::uuid)
      AND (${filters?.categoryId || null}::uuid IS NULL OR e.category_id = ${filters?.categoryId || null}::uuid)
    GROUP BY c.name ORDER BY c.name`;
  const items = await tx<{
    id: string;
    categoryId: string;
    category: string;
    amountPaisa: string;
    spentOn: string;
    note: string | null;
    branchName: string | null;
    accountType: string;
    bankName: string | null;
    isSalary: boolean;
    createdById: string | null;
    createdByName: string | null;
  }[]>`
    SELECT e.id, e.category_id AS "categoryId", c.name AS category, e.amount_paisa AS "amountPaisa",
           to_char(e.spent_on, 'YYYY-MM-DD') AS "spentOn", e.note,
           b.name AS "branchName", COALESCE(e.account_type, 'cash') AS "accountType",
           ba.bank_name AS "bankName", e.payroll_id IS NOT NULL AS "isSalary",
           e.created_by AS "createdById", u.name AS "createdByName"
    FROM expenses e
    JOIN expense_categories c ON c.id = e.category_id
    LEFT JOIN branches b ON b.id = e.branch_id
    LEFT JOIN bank_accounts ba ON ba.id = e.bank_account_id
    LEFT JOIN users u ON u.id = e.created_by
    WHERE (${filters?.dateFrom || null}::date IS NULL AND ${filters?.dateTo || null}::date IS NULL AND to_char(e.spent_on, 'YYYY-MM') = ${month}
           OR (${filters?.dateFrom || null}::date IS NOT NULL AND e.spent_on >= ${filters?.dateFrom || null}::date AND e.spent_on <= COALESCE(${filters?.dateTo || null}::date, '2999-12-31'::date))
           OR (${filters?.dateFrom || null}::date IS NULL AND ${filters?.dateTo || null}::date IS NOT NULL AND e.spent_on <= ${filters?.dateTo || null}::date))
      AND (${filters?.createdBy || null}::uuid IS NULL OR e.created_by = ${filters?.createdBy || null}::uuid)
      AND (${filters?.categoryId || null}::uuid IS NULL OR e.category_id = ${filters?.categoryId || null}::uuid)
    ORDER BY e.spent_on DESC, e.created_at DESC
    LIMIT 5000`;
  const byCategory = rows.map((r) => ({ category: r.category, totalPaisa: Number(r.total) }));
  return {
    month,
    totalPaisa: byCategory.reduce((s, r) => s + r.totalPaisa, 0),
    byCategory,
    items: items.map((i) => ({ ...i, amountPaisa: Number(i.amountPaisa) })),
  };
}

/** Income vs expense for a month (includes payments + hotspot sales + bank income transactions minus expenses, Asia/Dhaka). */
export async function monthSummary(tx: Tx, month: string) {
  const [inc] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM payments
    WHERE to_char(received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = ${month}
      AND COALESCE(is_test, false) = false
      AND COALESCE(is_reversed, false) = false`;
  const [bankInc] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM bank_transactions
    WHERE kind = 'income' AND to_char(occurred_on, 'YYYY-MM') = ${month}`;
  const [hot] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM hotspot_sales
    WHERE to_char(received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = ${month}`;
  const [cashInc] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM cash_entries
    WHERE kind = 'income' AND to_char(occurred_on, 'YYYY-MM') = ${month}`;
  const [sold] = await tx<{ t: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS t FROM inventory_sales
    WHERE cancelled_at IS NULL AND to_char(received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = ${month}`;
  const exp = await expenseMonth(tx, month);
  const salesPaisa = Number(sold?.t ?? 0);
  const billsPaisa = Number(inc?.t ?? 0);
  const hotspotPaisa = Number(hot?.t ?? 0);
  const collectionIncomePaisa = billsPaisa + hotspotPaisa;
  const otherIncomePaisa = Number(bankInc?.t ?? 0) + Number(cashInc?.t ?? 0) + salesPaisa;
  const incomePaisa = collectionIncomePaisa + otherIncomePaisa;
  return {
    month,
    incomePaisa,
    expensePaisa: exp.totalPaisa,
    netPaisa: incomePaisa - exp.totalPaisa,
    incomeBySource: [
      { source: "bills", totalPaisa: billsPaisa },
      { source: "hotspot", totalPaisa: hotspotPaisa },
      { source: "sales", totalPaisa: salesPaisa },
      { source: "other", totalPaisa: otherIncomePaisa - salesPaisa },
    ],
    expenseByCategory: exp.byCategory,
  };
}

/** Part 16.1: Monthly Profit breakdown across the last 12 months (or year). */
export async function monthlyProfitReport(tx: Tx, monthsCount = 12) {
  const rows = await tx<{ month: string; collection_income: string; other_income: string; expense: string }[]>`
    WITH months AS (
      SELECT to_char((now() AT TIME ZONE 'Asia/Dhaka')::date - (n || ' months')::interval, 'YYYY-MM') AS m
      FROM generate_series(0, ${Math.max(1, monthsCount - 1)}) n
    ),
    pay AS (
      SELECT to_char(received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') AS m, SUM(amount_paisa) AS amt
      FROM (
        SELECT received_at, amount_paisa FROM payments WHERE COALESCE(is_test, false) = false AND COALESCE(is_reversed, false) = false
        UNION ALL SELECT received_at, amount_paisa FROM hotspot_sales
      ) money
      GROUP BY 1
    ),
    binc AS (
      SELECT to_char(occurred_on, 'YYYY-MM') AS m, SUM(amount_paisa) AS amt
      FROM (
        SELECT occurred_on, amount_paisa FROM bank_transactions WHERE kind = 'income'
        UNION ALL SELECT occurred_on, amount_paisa FROM cash_entries WHERE kind = 'income'
        UNION ALL SELECT (received_at AT TIME ZONE 'Asia/Dhaka')::date, amount_paisa FROM inventory_sales WHERE cancelled_at IS NULL
      ) other GROUP BY 1
    ),
    exp AS (
      SELECT to_char(spent_on, 'YYYY-MM') AS m, SUM(amount_paisa) AS amt
      FROM expenses GROUP BY 1
    )
    SELECT months.m AS month,
           COALESCE(pay.amt, 0) AS collection_income,
           COALESCE(binc.amt, 0) AS other_income,
           COALESCE(exp.amt, 0) AS expense
    FROM months
    LEFT JOIN pay ON pay.m = months.m
    LEFT JOIN binc ON binc.m = months.m
    LEFT JOIN exp ON exp.m = months.m
    ORDER BY months.m DESC`;
  return rows.map((r) => {
    const collectionIncomePaisa = Number(r.collection_income);
    const otherIncomePaisa = Number(r.other_income);
    const totalIncomePaisa = collectionIncomePaisa + otherIncomePaisa;
    const expensePaisa = Number(r.expense);
    return {
      month: r.month,
      collectionIncomePaisa,
      otherIncomePaisa,
      totalIncomePaisa,
      expensePaisa,
      profitPaisa: totalIncomePaisa - expensePaisa,
    };
  });
}

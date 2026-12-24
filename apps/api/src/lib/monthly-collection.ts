import { isResellerRole } from "@isp/authz";
import type { Tx } from "@isp/db";
import type { AuthUser } from "../context.js";
import { getBranchScope, getResellerScopeIds } from "../middleware.js";

/**
 * The month's money, split the way the dashboard shows it. The dashboard and the report behind each of its
 * boxes both read from here, so a box and its report can never show different numbers.
 */

export const MONEY_KINDS = ["bill", "due", "advance", "reseller", "fee", "sales"] as const;
export type MoneyKind = (typeof MONEY_KINDS)[number];

interface Scope {
  isRes: boolean;
  userId: string;
  branchId: string | null;
  ownerIds: string[] | null;
  subOnly: boolean;
}

async function scopeOf(tx: Tx, user: AuthUser): Promise<Scope> {
  const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
  return { isRes: isResellerRole(user.role), userId: user.userId, branchId: getBranchScope(user), ownerIds, subOnly };
}

/** The clients (alias cl) this person may count. */
const mine = (tx: Tx, s: Scope) => tx`
  (${s.branchId}::uuid IS NULL OR cl.branch_id = ${s.branchId})
  AND (${s.ownerIds}::uuid[] IS NULL
       OR cl.sub_reseller_id = ANY(${s.ownerIds}::uuid[])
       OR (cl.reseller_id = ANY(${s.ownerIds}::uuid[]) AND (NOT ${s.subOnly}::boolean OR cl.sub_reseller_id IS NULL)))`;

const start = (tx: Tx, month: string) => tx`((${`${month}-01`}::date)::timestamp AT TIME ZONE 'Asia/Dhaka')`;
const end = (tx: Tx, month: string) => tx`((${`${month}-01`}::date + interval '1 month')::timestamp AT TIME ZONE 'Asia/Dhaka')`;

/**
 * Every payment of the month with its old-due part and its advance part; the rest is the monthly bill.
 * Those parts are written down in the activity entry of the payment, in the same transaction.
 */
const payments = (tx: Tx, s: Scope, month: string) => tx`
  SELECT q.*, LEAST(q.amount - q.due, q.advance_said) AS advance
  FROM (
    SELECT p.id, p.client_id, p.received_at AS at, p.amount_paisa AS amount, p.from_advance,
           p.method, COALESCE(p.received_by_name, u.name) AS by_name,
           LEAST(p.amount_paisa, GREATEST(0, CASE WHEN x.action = 'payment.due_collected' THEN p.amount_paisa
             ELSE COALESCE((x.diff->>'payDuePaisa')::bigint, (x.diff->>'priorDuePaisa')::bigint, 0) END)) AS due,
           GREATEST(0, CASE x.action
             WHEN 'payment.advance_deposited' THEN p.amount_paisa
             WHEN 'payment.advance_auto_recharged' THEN COALESCE((x.diff->>'finalAdvancePaisa')::bigint, 0)
             WHEN 'payment.second_recharge_to_advance' THEN COALESCE((x.diff->>'addedToAdvancePaisa')::bigint, 0)
             WHEN 'payment.recharged' THEN COALESCE((x.diff->>'advanceInput')::bigint, 0)
             WHEN 'payment.posted' THEN COALESCE((x.diff->>'advance')::bigint, 0)
             WHEN 'payment.collected' THEN COALESCE((x.diff->>'advancePaisa')::bigint, 0)
             ELSE 0 END) AS advance_said
    FROM payments p
    JOIN clients cl ON cl.id = p.client_id
    LEFT JOIN users u ON u.id = p.collector_id
    LEFT JOIN (
      SELECT DISTINCT ON (al.diff->>'paymentId') al.diff->>'paymentId' AS payment_id, al.action, al.diff
      FROM activity_log al
      WHERE al.entity = 'client'
        AND al.action IN ('payment.due_collected', 'payment.advance_deposited', 'payment.advance_auto_recharged', 'payment.advance_applied',
                          'payment.second_recharge_to_advance', 'payment.recharged', 'payment.posted', 'payment.collected')
        AND al.created_at >= ${start(tx, month)}
      ORDER BY al.diff->>'paymentId', al.id
    ) x ON x.payment_id = p.id::text
    WHERE p.is_reversed = false AND p.is_test = false
      AND p.received_at >= ${start(tx, month)} AND p.received_at < ${end(tx, month)}
      AND ${mine(tx, s)}
  ) q`;

/** Clients who owe a bill every month (alias cl, package pk). */
const billable = (tx: Tx, s: Scope) => tx`
  cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.is_inactive = false AND cl.client_type <> 'free' AND ${mine(tx, s)}`;

const percent = (part: number, whole: number) => (whole > 0 ? Math.min(100, Math.round((part / whole) * 100)) : 0);

/** Targets and open dues are what they are today, so a past month only has what came in. */
export async function monthlyMoney(tx: Tx, user: AuthUser, month: string) {
  const s = await scopeOf(tx, user);
  const [r] = await tx<Record<"billable" | "target" | "bill" | "due" | "advance" | "fee" | "sales" | "reseller" | "reseller_due" | "open_due", string>[]>`
    WITH pay AS (${payments(tx, s, month)})
    SELECT
      (SELECT COUNT(*) FROM clients cl WHERE ${billable(tx, s)}) AS billable,
      (SELECT COALESCE(SUM(GREATEST(0, pk.price_paisa - cl.discount_paisa)), 0)
         FROM clients cl JOIN packages pk ON pk.id = cl.package_id WHERE ${billable(tx, s)}) AS target,
      (SELECT COALESCE(SUM(amount - due - advance), 0) FROM pay) AS bill,
      (SELECT COALESCE(SUM(due), 0) FROM pay) AS due,
      (SELECT COALESCE(SUM(advance), 0) FROM pay) AS advance,
      (SELECT COALESCE(SUM(cl.connection_fee_paisa), 0) FROM clients cl
         WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved'
           AND cl.created_at >= ${start(tx, month)} AND cl.created_at < ${end(tx, month)} AND ${mine(tx, s)}) AS fee,
      (SELECT COALESCE(SUM(v.amount), 0) FROM (${sales(tx, s, month)}) v) AS sales,
      (SELECT COALESCE(SUM(v.amount), 0) FROM (${resellerPayments(tx, s, month)}) v) AS reseller,
      (SELECT COALESCE(SUM(GREATEST(0, bal)), 0) FROM (
         SELECT COALESCE(SUM(CASE WHEN rl.kind = 'payment' THEN -rl.amount_paisa ELSE rl.amount_paisa END), 0) AS bal
         FROM users u LEFT JOIN reseller_ledger rl ON rl.reseller_id = u.id
         WHERE u.role IN ('reseller', 'sub_reseller', 'retailer') AND u.deleted_at IS NULL
           AND (${!s.isRes} OR u.parent_user_id = ${s.userId})
         GROUP BY u.id) b) AS reseller_due,
      (SELECT COALESCE(SUM(cl.due_paisa), 0) FROM clients cl
         WHERE ${billable(tx, s)} AND cl.due_paisa > 0) AS open_due`;
  const n = Object.fromEntries(Object.entries(r!).map(([k, v]) => [k, Number(v)])) as Record<keyof typeof r & string, number>;
  const get = (k: string) => (n as Record<string, number>)[k] ?? 0;
  const [target, bill, due, openDue, reseller, resellerDue] = [get("target"), get("bill"), get("due"), get("open_due"), get("reseller"), get("reseller_due")];
  return {
    month,
    billableClients: get("billable"),
    targetPaisa: target,
    /** All money clients paid this month: bill + old due + advance. */
    achievedPaisa: bill + due + get("advance"),
    monthlyBillCollectedPaisa: bill,
    remainingPaisa: Math.max(0, target - bill),
    percent: percent(bill, target),
    dueCollectedPaisa: due,
    openDuePaisa: openDue,
    dueTargetPaisa: due + openDue,
    duePercent: percent(due, due + openDue),
    advanceCollectedPaisa: get("advance"),
    connectionFeePaisa: get("fee"),
    storeSalesPaisa: get("sales"),
    resellerCollectedPaisa: reseller,
    resellerDuePaisa: resellerDue,
    resellerTargetPaisa: reseller + resellerDue,
    resellerPercent: percent(reseller, reseller + resellerDue),
  };
}

/** Counter and store sales, and what was sold before sales had a table of their own. Not a reseller's business. */
const sales = (tx: Tx, s: Scope, month: string) => tx`
  SELECT sl.id, sl.created_at AS at, it.name AS what, cl.id AS client_id, cl.name AS buyer, NULL::text AS method, u.name AS by_name,
         ROUND(ABS(sl.qty) * COALESCE(sl.sell_price_paisa, 0))::bigint AS amount
  FROM stock_ledger sl
  JOIN item_types it ON it.id = sl.item_type_id
  LEFT JOIN clients cl ON cl.id = sl.client_id
  LEFT JOIN users u ON u.id = sl.created_by
  WHERE sl.reason = 'sell' AND sl.sale_id IS NULL AND ${!s.isRes}
    AND sl.created_at >= ${start(tx, month)} AND sl.created_at < ${end(tx, month)}
  UNION ALL
  SELECT v.id, v.received_at, v.item_name, cl.id, COALESCE(cl.name, v.buyer_name), v.method, u.name, v.amount_paisa
  FROM inventory_sales v
  LEFT JOIN clients cl ON cl.id = v.client_id
  LEFT JOIN users u ON u.id = v.sold_by
  WHERE v.cancelled_at IS NULL AND ${!s.isRes}
    AND v.received_at >= ${start(tx, month)} AND v.received_at < ${end(tx, month)}`;

/** Money resellers paid to the person who is looking. */
const resellerPayments = (tx: Tx, s: Scope, month: string) => tx`
  SELECT rl.id, rl.created_at AS at, u.id AS reseller_id, u.name AS reseller, rl.amount_paisa AS amount
  FROM reseller_ledger rl JOIN users u ON u.id = rl.reseller_id
  WHERE rl.kind = 'payment' AND (${!s.isRes} OR u.parent_user_id = ${s.userId})
    AND rl.created_at >= ${start(tx, month)} AND rl.created_at < ${end(tx, month)}`;

export interface MoneyRow {
  id: string;
  kind: MoneyKind;
  at: string;
  /** Client, reseller or buyer. */
  who: string | null;
  code: string | null;
  pppoe: string | null;
  clientId: string | null;
  /** What was sold. */
  what: string | null;
  method: string | null;
  fromAdvance: boolean;
  by: string | null;
  amountPaisa: number;
}

/** An employee who may only see the clients given to them gets only those rows. */
async function onlyAssigned(tx: Tx, user: AuthUser): Promise<boolean> {
  if (user.role === "merchant" || isResellerRole(user.role)) return false;
  const [e] = await tx<{ only: boolean }[]>`SELECT specific_clients_only AS only FROM users WHERE id = ${user.userId}`;
  return Boolean(e?.only);
}
const assigned = (tx: Tx, only: boolean, userId: string) => tx`
  (NOT ${only}::boolean OR EXISTS (SELECT 1 FROM employee_clients ec WHERE ec.user_id = ${userId} AND ec.client_id = cl.id))`;

/** The lines behind the boxes, newest first. */
export async function moneyRows(tx: Tx, user: AuthUser, month: string, kinds: readonly MoneyKind[]): Promise<MoneyRow[]> {
  const s = await scopeOf(tx, user);
  const only = await onlyAssigned(tx, user);
  const none = { who: null, code: null, pppoe: null, clientId: null, what: null, method: null, fromAdvance: false, by: null };
  const out: MoneyRow[] = [];

  if (kinds.some((k) => k === "bill" || k === "due" || k === "advance")) {
    const rows = await tx<(Omit<MoneyRow, "kind" | "amountPaisa" | "what"> & { amount: string; due: string; advance: string })[]>`
      SELECT pay.id, pay.at, cl.name AS who, cl.code, cl.pppoe_username::text AS pppoe, cl.id AS "clientId",
             pay.method, pay.from_advance AS "fromAdvance", pay.by_name AS by, pay.amount, pay.due, pay.advance
      FROM (${payments(tx, s, month)}) pay JOIN clients cl ON cl.id = pay.client_id
      WHERE ${assigned(tx, only, user.userId)}`;
    for (const { amount, due, advance, ...r } of rows) {
      const parts = { bill: Number(amount) - Number(due) - Number(advance), due: Number(due), advance: Number(advance) };
      for (const kind of ["bill", "due", "advance"] as const) {
        if (parts[kind] > 0 && kinds.includes(kind)) out.push({ ...none, ...r, kind, amountPaisa: parts[kind] });
      }
    }
  }
  if (kinds.includes("reseller")) {
    const rows = await tx<{ id: string; at: string; who: string; amount: string }[]>`
      SELECT v.id::text, v.at, v.reseller AS who, v.amount FROM (${resellerPayments(tx, s, month)}) v`;
    for (const { amount, ...r } of rows) out.push({ ...none, ...r, kind: "reseller", amountPaisa: Number(amount) });
  }
  if (kinds.includes("fee")) {
    const rows = await tx<{ id: string; at: string; who: string; code: string; pppoe: string | null; clientId: string; amount: string }[]>`
      SELECT cl.id, cl.created_at AS at, cl.name AS who, cl.code, cl.pppoe_username::text AS pppoe, cl.id AS "clientId", cl.connection_fee_paisa AS amount
      FROM clients cl
      WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.connection_fee_paisa > 0
        AND cl.created_at >= ${start(tx, month)} AND cl.created_at < ${end(tx, month)}
        AND ${mine(tx, s)} AND ${assigned(tx, only, user.userId)}`;
    for (const { amount, ...r } of rows) out.push({ ...none, ...r, kind: "fee", amountPaisa: Number(amount) });
  }
  if (kinds.includes("sales")) {
    const rows = await tx<{ id: string; at: string; what: string; who: string | null; clientId: string | null; method: string | null; by: string | null; amount: string }[]>`
      SELECT v.id, v.at, v.what, v.buyer AS who, v.client_id AS "clientId", v.method, v.by_name AS by, v.amount FROM (${sales(tx, s, month)}) v`;
    for (const { amount, ...r } of rows) out.push({ ...none, ...r, kind: "sales", amountPaisa: Number(amount) });
  }
  return out.sort((a, b) => +new Date(b.at) - +new Date(a.at));
}

/** Who has not paid the whole bill of this month yet. */
export async function unpaidClients(tx: Tx, user: AuthUser, month: string) {
  const s = await scopeOf(tx, user);
  const only = await onlyAssigned(tx, user);
  const rows = await tx<{ clientId: string; code: string; who: string; pppoe: string | null; packageName: string; expiresOn: string | null; bill: string; paid: string }[]>`
    WITH pay AS (SELECT client_id, SUM(amount - due - advance) AS paid FROM (${payments(tx, s, month)}) p GROUP BY client_id)
    SELECT cl.id AS "clientId", cl.code, cl.name AS who, cl.pppoe_username::text AS pppoe, pk.name AS "packageName",
           to_char(cl.expires_on, 'YYYY-MM-DD') AS "expiresOn",
           GREATEST(0, pk.price_paisa - cl.discount_paisa) AS bill, COALESCE(pay.paid, 0) AS paid
    FROM clients cl
    JOIN packages pk ON pk.id = cl.package_id
    LEFT JOIN pay ON pay.client_id = cl.id
    WHERE ${billable(tx, s)} AND ${assigned(tx, only, user.userId)}
      AND GREATEST(0, pk.price_paisa - cl.discount_paisa) > COALESCE(pay.paid, 0)
    ORDER BY cl.expires_on NULLS LAST, cl.code`;
  return rows.map(({ bill, paid, ...r }) => ({ ...r, billPaisa: Number(bill), paidPaisa: Number(paid), leftPaisa: Number(bill) - Number(paid) }));
}

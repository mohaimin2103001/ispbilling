import { isResellerRole } from "@isp/authz";
import { tenantTx } from "@isp/db";
import { addDays, dhakaToday } from "@isp/domain";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../context.js";
import { getBranchScope, getResellerScopeIds, normalizeSearchQuery, requirePermission } from "../middleware.js";

export const reports = new Hono<AppEnv>();

/**
 * C. Reports: Total Collection (the ONLY collection report).
 * All totals are computed directly from `payments` (single truth — no stored counters).
 */
reports.get("/total-collection", requirePermission("reports.view"), async (c) => {
  const user = c.get("user");
  const today = dhakaToday();
  const from = c.req.query("from") ?? addDays(today, -29);
  const to = c.req.query("to") ?? today;
  const branchId = user.role === "merchant" ? (c.req.query("branchId") || getBranchScope(user)) : getBranchScope(user);
  const popId = c.req.query("popId") || null;
  const packageId = c.req.query("packageId") || null;
  const source = c.req.query("source") || null; // cash | bkash | nagad | bank | gateway | pay_system
  const collectorId = c.req.query("collectorId") || null;
  const provider = c.req.query("provider") || null;
  const receivingNumber = c.req.query("receivingNumber") || null;
  const sq = normalizeSearchQuery(c.req.query("q"));
  const normLike = sq.phoneDigits ? `%${sq.phoneDigits}%` : null;
  const exportFmt = c.req.query("export");
  if (exportFmt && user.role !== "merchant") {
    throw new HTTPException(403, { message: "Only Merchant can download/export reports" });
  }
  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    const baseWhere = tx`
      (p.received_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN ${from}::date AND ${to}::date
      AND p.is_reversed = false
      AND (${branchId}::uuid IS NULL OR cl.branch_id = ${branchId})
      AND (${popId}::uuid IS NULL OR cl.pop_id = ${popId})
      AND (${packageId}::uuid IS NULL OR cl.package_id = ${packageId})
      AND (${collectorId}::uuid IS NULL OR p.collector_id = ${collectorId})
      AND (${sq.like}::text IS NULL
           OR cl.name ILIKE ${sq.like}
           OR cl.pppoe_username::text ILIKE ${sq.like}
           OR LOWER(cl.code) = LOWER(${sq.q})
           OR (${sq.allowPhoneSubstr}::boolean AND cl.phone LIKE ${normLike})
           OR (NOT ${sq.allowPhoneSubstr}::boolean AND cl.phone = ${sq.q}))
      AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))`;

    // 1. Summary cards: Cash counts strictly physical cash (method = 'cash'), NEVER bKash/Nagad/Bank
    const [summary] = await tx<{
      grand_total: string;
      grand_count: string;
      cash_total: string;
      cash_count: string;
      manual_mfs_total: string;
      manual_mfs_count: string;
      gateway_total: string;
      gateway_count: string;
      paysys_total: string;
      paysys_count: string;
    }[]>`
      SELECT
        COALESCE(SUM(p.amount_paisa), 0) AS grand_total,
        COUNT(p.id) AS grand_count,
        COALESCE(SUM(p.amount_paisa) FILTER (WHERE p.channel = 'manual' AND p.method = 'cash'), 0) AS cash_total,
        COUNT(p.id) FILTER (WHERE p.channel = 'manual' AND p.method = 'cash') AS cash_count,
        COALESCE(SUM(p.amount_paisa) FILTER (WHERE p.channel = 'manual' AND p.method <> 'cash'), 0) AS manual_mfs_total,
        COUNT(p.id) FILTER (WHERE p.channel = 'manual' AND p.method <> 'cash') AS manual_mfs_count,
        COALESCE(SUM(p.amount_paisa) FILTER (WHERE p.channel = 'gateway'), 0) AS gateway_total,
        COUNT(p.id) FILTER (WHERE p.channel = 'gateway') AS gateway_count,
        COALESCE(SUM(p.amount_paisa) FILTER (WHERE p.channel IN ('pay_system', 'webhook')), 0) AS paysys_total,
        COUNT(p.id) FILTER (WHERE p.channel IN ('pay_system', 'webhook')) AS paysys_count
      FROM payments p
      JOIN clients cl ON cl.id = p.client_id
      WHERE ${baseWhere}`;

    // 2. Employee Cash In Hand -> physical CASH ONLY (method = 'cash')
    const cashByEmployee = await tx`
      SELECT p.collector_id AS "collectorId", COALESCE(u.name, 'System') AS "collectorName",
             COALESCE(SUM(p.amount_paisa), 0) AS "totalPaisa", COUNT(p.id) AS count
      FROM payments p
      JOIN clients cl ON cl.id = p.client_id
      LEFT JOIN users u ON u.id = p.collector_id
      WHERE ${baseWhere} AND p.channel = 'manual' AND p.method = 'cash'
      GROUP BY p.collector_id, u.name
      ORDER BY "totalPaisa" DESC`;

    // 2b. By real payment method (cash, bkash, nagad, bank, gateway, pay_system)
    const bySourceMethod = await tx`
      SELECT p.method, p.channel, COALESCE(SUM(p.amount_paisa), 0) AS "totalPaisa", COUNT(p.id) AS count
      FROM payments p
      JOIN clients cl ON cl.id = p.client_id
      WHERE ${baseWhere}
      GROUP BY p.method, p.channel
      ORDER BY "totalPaisa" DESC`;

    // 3. Gateway -> per-provider breakdown
    const gatewayByProvider = await tx`
      SELECT p.method AS provider, COALESCE(SUM(p.amount_paisa), 0) AS "totalPaisa", COUNT(p.id) AS count
      FROM payments p
      JOIN clients cl ON cl.id = p.client_id
      WHERE ${baseWhere} AND p.channel = 'gateway'
      GROUP BY p.method
      ORDER BY "totalPaisa" DESC`;

    // 4. Pay System -> per-system & per-receiving-number breakdown
    const paySystemByProvider = await tx`
      SELECT p.method AS provider, COALESCE(SUM(p.amount_paisa), 0) AS "totalPaisa", COUNT(p.id) AS count
      FROM payments p
      JOIN clients cl ON cl.id = p.client_id
      WHERE ${baseWhere} AND p.channel IN ('pay_system', 'webhook')
      GROUP BY p.method
      ORDER BY "totalPaisa" DESC`;

    const paySystemByNumber = await tx`
      SELECT COALESCE(p.receiving_number, 'unassigned') AS "receivingNumber",
             COALESCE(sm.label, '') AS label,
             COALESCE(SUM(p.amount_paisa), 0) AS "totalPaisa",
             COUNT(p.id) AS "matchedCount"
      FROM payments p
      JOIN clients cl ON cl.id = p.client_id
      LEFT JOIN send_money_numbers sm ON sm.phone_number = p.receiving_number AND sm.tenant_id = p.tenant_id
      WHERE ${baseWhere} AND p.channel IN ('pay_system', 'webhook')
      GROUP BY COALESCE(p.receiving_number, 'unassigned'), sm.label
      ORDER BY "totalPaisa" DESC`;

    // 5. Filtered drill-down transactions
    const transactions = await tx<{
      id: string;
      receivedAt: string;
      clientId: string;
      clientCode: string;
      clientName: string;
      phone: string | null;
      pppoeUsername: string;
      isOnline: boolean;
      amountPaisa: string;
      discountPaisa: string;
      couponCode: string | null;
      source: string;
      method: string;
      receivingNumber: string | null;
      trxId: string | null;
      reference: string | null;
      transferId: string | null;
      isTest: boolean;
      collectorName: string | null;
      receivedByName: string | null;
      receivedByRole: string | null;
      receivedByPanel: string | null;
    }[]>`
      SELECT p.id, p.received_at AS "receivedAt", cl.id AS "clientId", cl.code AS "clientCode", cl.name AS "clientName",
             cl.phone, cl.pppoe_username AS "pppoeUsername", cl.is_online AS "isOnline",
             p.amount_paisa AS "amountPaisa", p.discount_paisa AS "discountPaisa",
             p.coupon_code AS "couponCode",
             p.channel AS source, p.method, p.receiving_number AS "receivingNumber",
             p.trx_id AS "trxId", COALESCE(p.reference, it.reference) AS reference,
             it.id AS "transferId", p.is_test AS "isTest",
             COALESCE(p.received_by_name, u.name) AS "collectorName",
             COALESCE(p.received_by_name, u.name) AS "receivedByName",
             COALESCE(p.received_by_role, u.role) AS "receivedByRole",
             COALESCE(p.received_by_panel, CASE WHEN u.role IN ('reseller', 'sub_reseller') THEN 'reseller' ELSE 'merchant' END) AS "receivedByPanel"
      FROM payments p
      JOIN clients cl ON cl.id = p.client_id
      LEFT JOIN users u ON u.id = p.collector_id
      LEFT JOIN incoming_transfers it ON it.payment_id = p.id
      WHERE ${baseWhere}
        AND (${source}::text IS NULL
             OR (${source} = 'cash' AND p.channel = 'manual' AND p.method = 'cash')
             OR (${source} = 'bkash' AND p.method = 'bkash')
             OR (${source} = 'nagad' AND p.method = 'nagad')
             OR (${source} = 'bank' AND p.method = 'bank')
             OR (${source} = 'gateway' AND p.channel = 'gateway')
             OR (${source} = 'pay_system' AND p.channel IN ('pay_system', 'webhook')))
        AND (${provider}::text IS NULL OR p.method = ${provider})
        AND (${receivingNumber}::text IS NULL OR p.receiving_number = ${receivingNumber})
      ORDER BY p.received_at DESC
      LIMIT 5000`;

    return {
      summary: summary!,
      cashByEmployee: cashByEmployee.map((r) => ({ ...r, totalPaisa: Number(r["totalPaisa"]), count: Number(r["count"]) })),
      bySourceMethod: bySourceMethod.map((r) => ({
        method: String(r["method"]),
        channel: String(r["channel"]),
        totalPaisa: Number(r["totalPaisa"]),
        count: Number(r["count"]),
      })),
      gatewayByProvider: gatewayByProvider.map((r) => ({ ...r, totalPaisa: Number(r["totalPaisa"]), count: Number(r["count"]) })),
      paySystemByProvider: paySystemByProvider.map((r) => ({ ...r, totalPaisa: Number(r["totalPaisa"]), count: Number(r["count"]) })),
      paySystemByNumber: paySystemByNumber.map((r) => ({
        ...r,
        totalPaisa: Number(r["totalPaisa"]),
        matchedCount: Number(r["matchedCount"]),
      })),
      transactions: transactions.map((t) => ({
        ...t,
        amountPaisa: Number(t.amountPaisa),
        discountPaisa: Number(t.discountPaisa ?? 0),
        isGatewayOrPaySystem: t.source === "gateway" || t.source === "pay_system" || t.source === "webhook",
        receivedBy: t.receivedByName
          ? { name: t.receivedByName, role: t.receivedByRole, panel: t.receivedByPanel }
          : null,
      })),
    };
  });

  if (exportFmt === "csv") {
    const lines = [
      "Date,Client,PPPoE,Source,Method,Receiving Number,TrxID,Collector,Amount (BDT)",
      ...data.transactions.map((t) =>
        [
          new Date(t.receivedAt).toISOString(),
          `"${t.clientName.replace(/"/g, '""')}"`,
          t.pppoeUsername,
          t.source,
          t.method,
          t.receivingNumber ?? "",
          t.trxId ?? "",
          t.collectorName ?? "",
          (t.amountPaisa / 100).toFixed(2),
        ].join(","),
      ),
    ];
    c.header("Content-Type", "text/csv; charset=utf-8");
    c.header("Content-Disposition", `attachment; filename="total-collection-${from}-to-${to}.csv"`);
    return c.body(lines.join("\n"));
  }

  return c.json({
    from,
    to,
    summary: {
      grandTotalPaisa: Number(data.summary.grand_total),
      grandCount: Number(data.summary.grand_count),
      cash: { totalPaisa: Number(data.summary.cash_total), count: Number(data.summary.cash_count) },
      manualMfs: { totalPaisa: Number(data.summary.manual_mfs_total), count: Number(data.summary.manual_mfs_count) },
      gateway: { totalPaisa: Number(data.summary.gateway_total), count: Number(data.summary.gateway_count) },
      paySystem: { totalPaisa: Number(data.summary.paysys_total), count: Number(data.summary.paysys_count) },
    },
    cashByEmployee: data.cashByEmployee,
    bySourceMethod: data.bySourceMethod,
    gatewayByProvider: data.gatewayByProvider,
    paySystemByProvider: data.paySystemByProvider,
    paySystemByNumber: data.paySystemByNumber,
    transactions: data.transactions,
  });
});

reports.get("/btrc-export", requirePermission("reports.view"), async (c) => {
  const user = c.get("user");
  const branchId = user.role === "merchant" ? (c.req.query("branchId") || null) : getBranchScope(user);
  const resellerScope = isResellerRole(user.role) ? user.userId : null;
  const rows = await tenantTx(c.get("deps").sql, user, (tx) => tx<{
    code: string;
    name: string;
    phone: string;
    address: string | null;
    nidLast4: string | null;
    pppoeUsername: string;
    packageName: string;
    speedMbps: number;
    status: string;
    createdAt: string;
  }[]>`
    SELECT cl.code, cl.name, cl.phone, cl.address, cl.nid_last4 AS "nidLast4",
           cl.pppoe_username AS "pppoeUsername", pk.name AS "packageName",
           pk.display_speed_mbps AS "speedMbps", cl.status,
           to_char(cl.created_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') AS "createdAt"
    FROM clients cl
    JOIN packages pk ON pk.id = cl.package_id
    WHERE cl.deleted_at IS NULL
      AND (${branchId}::uuid IS NULL OR cl.branch_id = ${branchId})
      AND (${resellerScope}::uuid IS NULL OR cl.reseller_id = ${resellerScope})
    ORDER BY cl.code ASC`);
  const lines = [
    "Code,Name,Phone,Address,NIDLast4,PPPoE,Package,SpeedMbps,Status,ConnectedOn",
    ...rows.map((r) => [
      r.code,
      `"${(r.name ?? "").replace(/"/g, '""')}"`,
      r.phone,
      `"${(r.address ?? "").replace(/"/g, '""')}"`,
      r.nidLast4 ?? "",
      r.pppoeUsername,
      `"${(r.packageName ?? "").replace(/"/g, '""')}"`,
      r.speedMbps,
      r.status,
      r.createdAt,
    ].join(",")),
  ];
  c.header("Content-Type", "text/csv; charset=utf-8");
  c.header("Content-Disposition", `attachment; filename="btrc-subscribers-${dhakaToday()}.csv"`);
  return c.body(lines.join("\n"));
});

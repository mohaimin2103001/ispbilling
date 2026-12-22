import { isResellerRole } from "@isp/authz";
import {
  appendActivity,
  applyClientAdvance,
  changeClientBillingCycle,
  collectPayment,
  collectPaymentV2,
  depositClientAdvance,
  enqueue,
  getNetworkAlertsSummary,
  pushClientSecretLive,
  rechargeClientV2,
  tenantTx,
} from "@isp/db";
import { addDays, calculateAdvanceCoverage, dhakaToday, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { assertClientInScope, getBranchScope, getResellerScopeIds, normalizeSearchQuery, requirePermission } from "../middleware.js";

export const billing = new Hono<AppEnv>();

billing.post(
  "/collect",
  requirePermission("billing.collect"),
  zValidator("json", z.object({
    clientId: z.string().uuid(),
    amountTaka: z.number().positive().max(10_000_000),
    method: z.enum(["cash", "bkash", "nagad"]),
    trxId: z.string().trim().min(4).max(64).optional(),
    // Offline collection (Phase 2): original time + device sequence make replays harmless.
    deviceId: z.string().max(64).optional(),
    localSeq: z.number().int().nonnegative().optional(),
    receivedAt: z.coerce.date().optional(),
    mode: z.enum(["recharge", "due"]).optional(),
  })),
  async (c) => {
    const key = c.req.header("idempotency-key");
    if (!key || key.length < 8) throw new HTTPException(400, { message: "Idempotency-Key header (min 8 chars) is required" });
    const user = c.get("user");
    const b = c.req.valid("json");
    if (b.method !== "cash" && !b.trxId) throw new HTTPException(400, { message: "trxId is required for bKash/Nagad" });

    try {
      const result = await tenantTx(c.get("deps").sql, user, async (tx) => {
        await assertClientInScope(tx, user, b.clientId);
        return collectPayment(tx, {
          tenantId: user.tenantId,
          clientId: b.clientId,
          amountPaisa: takaToPaisa(b.amountTaka),
          method: b.method,
          collectorId: user.userId,
          trxId: b.trxId ?? null,
          deviceId: b.deviceId ?? null,
          localSeq: b.localSeq ?? null,
          ...(b.receivedAt ? { receivedAt: b.receivedAt } : {}),
          ...(b.mode ? { mode: b.mode } : {}),
          idempotencyKey: key,
        });
      });
      return c.json(result, 201);
    } catch (e) {
      if (e instanceof HTTPException) throw e;
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new HTTPException(409, { message: "this transaction was already recorded" });
      }
      throw new HTTPException(400, { message: e instanceof Error ? e.message : "Collection failed" });
    }
  },
);

billing.get("/dashboard", requirePermission("dashboard.view"), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const isRes = isResellerRole(user.role);
  const today = dhakaToday();
  const period = (c.req.query("period") ?? (c.req.query("from") || c.req.query("to") ? "custom" : "weekly")) as
    | "weekly"
    | "monthly"
    | "yearly"
    | "custom";
  const monthParam = /^\d{4}-\d{2}$/.test(c.req.query("month") ?? "") ? c.req.query("month")! : today.slice(0, 7);
  const yearParam = /^\d{4}$/.test(c.req.query("year") ?? "") ? c.req.query("year")! : today.slice(0, 4);
  const monthDays = (() => {
    const [yy, mm] = monthParam.split("-").map(Number);
    return String(new Date(Date.UTC(yy!, mm!, 0)).getUTCDate()).padStart(2, "0");
  })();
  const from =
    period === "monthly"
      ? `${monthParam}-01`
      : period === "yearly"
      ? `${yearParam}-01-01`
      : c.req.query("from") ?? addDays(today, -6);
  const to =
    period === "monthly"
      ? `${monthParam}-${monthDays}`
      : period === "yearly"
      ? `${yearParam}-12-31`
      : c.req.query("to") ?? today;
  const routerId = c.req.query("router_id") ?? null;

  const stats = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    const [t] = await tx<{
      today: string;
      range_total: string;
      clients: string;
      billing_clients: string;
      active: string;
      online: string;
      offline: string;
      unknown_online: string;
      expired: string;
      due_clients: string;
      due: string;
      unmatched: string;
      expiring_today_paid: string;
      expiring_today_unpaid: string;
      sms_balance: string;
    }[]>`
      SELECT
        (SELECT COALESCE(SUM(p.amount_paisa), 0) FROM payments p
           JOIN clients cl ON cl.id = p.client_id
           WHERE COALESCE(p.is_reversed, false) = false
             AND (p.received_at AT TIME ZONE 'Asia/Dhaka')::date = (now() AT TIME ZONE 'Asia/Dhaka')::date
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS today,
        (SELECT COALESCE(SUM(p.amount_paisa), 0) FROM payments p
           JOIN clients cl ON cl.id = p.client_id
           WHERE COALESCE(p.is_reversed, false) = false
             AND (p.received_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN ${from}::date AND ${to}::date
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS range_total,
        (SELECT COUNT(*) FROM clients cl
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved'
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS clients,
        (SELECT COUNT(*) FROM clients cl
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.client_type <> 'free' AND cl.is_inactive = false
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS billing_clients,
        (SELECT COUNT(*) FROM clients cl
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.status = 'active'
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS active,
        (SELECT COUNT(*) FROM clients cl
           LEFT JOIN routers rt ON rt.id = cl.router_id
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved'
             AND cl.is_online = true AND rt.id IS NOT NULL AND rt.last_sync_at IS NOT NULL
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS online,
        (SELECT COUNT(*) FROM clients cl
           LEFT JOIN routers rt ON rt.id = cl.router_id
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved'
             AND cl.is_online = false AND rt.id IS NOT NULL AND rt.last_sync_at IS NOT NULL
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS offline,
        (SELECT COUNT(*) FROM clients cl
           LEFT JOIN routers rt ON rt.id = cl.router_id
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved'
             AND (cl.is_online IS NULL OR rt.id IS NULL OR rt.last_sync_at IS NULL)
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS unknown_online,
        (SELECT COUNT(*) FROM clients cl
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.client_type NOT IN ('free', 'vip') AND cl.status = 'expired'
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS expired,
        (SELECT COUNT(*) FROM clients cl
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.client_type <> 'free' AND cl.is_inactive = false AND cl.due_paisa > 0
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS due_clients,
        (SELECT COALESCE(SUM(cl.due_paisa), 0) FROM clients cl
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.client_type <> 'free' AND cl.is_inactive = false AND cl.due_paisa > 0
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS due,
        (SELECT CASE WHEN ${isRes} THEN 0 ELSE (SELECT COUNT(*) FROM incoming_transfers WHERE status = 'unmatched') END) AS unmatched,
        (SELECT COUNT(*) FROM clients cl
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.client_type NOT IN ('free', 'vip') AND cl.is_inactive = false
             AND cl.expires_on = (now() AT TIME ZONE 'Asia/Dhaka')::date AND cl.due_paisa = 0
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS expiring_today_paid,
        (SELECT COUNT(*) FROM clients cl
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.client_type NOT IN ('free', 'vip') AND cl.is_inactive = false
             AND cl.expires_on = (now() AT TIME ZONE 'Asia/Dhaka')::date AND cl.due_paisa > 0
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS expiring_today_unpaid,
        COALESCE((SELECT CASE WHEN ${isRes} THEN 0 ELSE (SELECT balance_paisa FROM sms_wallets WHERE tenant_id = ${user.tenantId}) END), 0) AS sms_balance`;

    const week =
      period === "yearly"
        ? await tx<{ day: string; total: string }[]>`
            SELECT ${yearParam} || '-' || lpad(m::text, 2, '0') AS day,
                   COALESCE((SELECT SUM(p.amount_paisa) FROM payments p
                             JOIN clients cl ON cl.id = p.client_id
                             WHERE COALESCE(p.is_reversed, false) = false
                               AND to_char((p.received_at AT TIME ZONE 'Asia/Dhaka')::date, 'YYYY-MM') = (${yearParam} || '-' || lpad(m::text, 2, '0'))
                               AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
                               AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))), 0) AS total
            FROM generate_series(1, 12) m`
        : await tx<{ day: string; total: string }[]>`
            SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
                   COALESCE((SELECT SUM(p.amount_paisa) FROM payments p
                             JOIN clients cl ON cl.id = p.client_id
                             WHERE COALESCE(p.is_reversed, false) = false
                               AND (p.received_at AT TIME ZONE 'Asia/Dhaka')::date = d::date
                               AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
                               AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))), 0) AS total
            FROM generate_series(${from}::date, ${to}::date, '1 day') d`;

    const forecast = await tx<{ day: string; count: string; total_bill: string }[]>`
      SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
             COUNT(cl.id) AS count,
             COALESCE(SUM(pk.price_paisa), 0) AS total_bill
      FROM generate_series((now() AT TIME ZONE 'Asia/Dhaka')::date, (now() AT TIME ZONE 'Asia/Dhaka')::date + 6, '1 day') d
      LEFT JOIN clients cl ON cl.deleted_at IS NULL AND cl.client_type <> 'free'
        AND cl.expires_on = d::date
        AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
        AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))
      LEFT JOIN packages pk ON pk.id = cl.package_id
      GROUP BY d::date ORDER BY d::date`;

    const routers = isRes
      ? []
      : await tx<{
          id: string;
          name: string;
          status: string;
          lastSyncAt: string | null;
          lastSyncStatus: string;
          totalUsers: number | null;
          onlineUsers: number | null;
          offlineUsers: number | null;
        }[]>`
          SELECT id, name,
                 CASE WHEN last_sync_at IS NULL OR last_sync_status = 'never' THEN 'unknown' ELSE status END AS status,
                 last_sync_at AS "lastSyncAt",
                 last_sync_status AS "lastSyncStatus",
                 CASE WHEN last_sync_at IS NULL THEN NULL ELSE total_users END AS "totalUsers",
                 CASE WHEN last_sync_at IS NULL THEN NULL ELSE online_users END AS "onlineUsers",
                 CASE WHEN last_sync_at IS NULL THEN NULL ELSE offline_users END AS "offlineUsers"
          FROM routers
          WHERE (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})
          ORDER BY name`;

    const routerSync = routerId
      ? (routers.find((r) => r.id === routerId) ?? null)
      : (routers[0] ?? null);

    const networkAlertsSummary = isRes ? { activeAlerts: 0, acknowledgedAlerts: 0, critical: 0 } : await getNetworkAlertsSummary(tx, user.tenantId, branchScope);

    const activeNetworkAlerts = isRes
      ? []
      : await tx`
          SELECT na.id, na.category, na.alert_type AS "alertType", na.severity, na.state,
                 COALESCE(r.name, o.name, na.device_name) AS "deviceName",
                 COALESCE(u.pon_port, na.pon_port) AS "ponPort",
                 COALESCE(u.serial_number, u.mac_address, na.onu_label) AS "onuLabel",
                 na.reason_key AS "reasonKey", na.reason_text AS "reasonText",
                 na.started_at AS "startedAt"
          FROM network_alerts na
          LEFT JOIN routers r ON r.id = na.router_id
          LEFT JOIN olts o ON o.id = na.olt_id
          LEFT JOIN olt_onus u ON u.id = na.onu_id
          WHERE na.state = 'active'
            AND (
              ${branchScope}::uuid IS NULL
              OR r.branch_id = ${branchScope}
              OR o.branch_id = ${branchScope}
              OR (na.router_id IS NULL AND na.olt_id IS NULL)
            )
          ORDER BY CASE na.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, na.started_at DESC
          LIMIT 10`;

    const oltAlerts = isRes
      ? []
      : await tx`
          SELECT na.id, COALESCE(o.name, na.device_name) AS "oltName",
                 COALESCE(u.pon_port, na.pon_port) AS "ponPort",
                 COALESCE(u.serial_number, u.mac_address, na.onu_label) AS "onuSerial",
                 na.alert_type AS "alertType", na.severity, na.state,
                 na.reason_text AS "reasonText", na.details, na.started_at AS "createdAt"
          FROM network_alerts na
          LEFT JOIN olts o ON o.id = na.olt_id
          LEFT JOIN olt_onus u ON u.id = na.onu_id
          WHERE na.category = 'olt' AND na.state IN ('active', 'acknowledged')
          ORDER BY na.started_at DESC LIMIT 10`;

    const [targetRow] = await tx<{
      billable_clients: string;
      target_paisa: string;
      achieved_paisa: string;
      due_collected_paisa: string;
      advance_collected_paisa: string;
      connection_fee_paisa: string;
      store_sales_paisa: string;
      reseller_collected_paisa: string;
      reseller_due_paisa: string;
    }[]>`
      SELECT
        (SELECT COUNT(*) FROM clients cl
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.is_inactive = false AND cl.client_type <> 'free'
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS billable_clients,
        (SELECT COALESCE(SUM(GREATEST(0, pk.price_paisa - cl.discount_paisa)), 0)
           FROM clients cl
           JOIN packages pk ON pk.id = cl.package_id
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.is_inactive = false AND cl.client_type <> 'free'
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS target_paisa,
        (SELECT COALESCE(SUM(p.amount_paisa), 0)
           FROM payments p
           JOIN clients cl ON cl.id = p.client_id
           WHERE p.is_reversed = false AND p.is_test = false
             AND to_char(p.received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = to_char(now() AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM')
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS achieved_paisa,
        (SELECT COALESCE(SUM(
             COALESCE((al.diff->>'payDuePaisa')::bigint, 0) +
             COALESCE((al.diff->>'duePaidPaisa')::bigint, 0)
           ), 0)
           FROM activity_log al
           JOIN clients cl ON cl.id::text = al.entity_id
           WHERE al.entity = 'client'
             AND al.action IN ('payment.recharged', 'payment.second_recharge_to_advance', 'payment.collected_v2', 'payment.due_collected')
             AND to_char(al.created_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = to_char(now() AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM')
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS due_collected_paisa,
        (SELECT COALESCE(SUM(
             COALESCE((al.diff->>'addedToAdvancePaisa')::bigint, 0) +
             COALESCE((al.diff->>'advanceAddedPaisa')::bigint, 0)
           ), 0)
           FROM activity_log al
           JOIN clients cl ON cl.id::text = al.entity_id
           WHERE al.entity = 'client'
             AND al.action IN ('payment.recharged', 'payment.second_recharge_to_advance', 'payment.advance_deposited', 'payment.collected_v2')
             AND to_char(al.created_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = to_char(now() AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM')
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS advance_collected_paisa,
        (SELECT COALESCE(SUM(COALESCE(cl.connection_fee_paisa, 0)), 0)
           FROM clients cl
           WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved'
             AND to_char(cl.created_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = to_char(now() AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM')
             AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
             AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))) AS connection_fee_paisa,
        (SELECT COALESCE(SUM(ROUND(ABS(sl.qty) * COALESCE(sl.sell_price_paisa, 0))), 0)
           FROM stock_ledger sl
           WHERE sl.reason = 'sell'
             AND to_char(sl.created_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = to_char(now() AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM')) AS store_sales_paisa,
        (SELECT COALESCE(SUM(rl.amount_paisa), 0)
           FROM reseller_ledger rl
           JOIN users u ON u.id = rl.reseller_id
           WHERE rl.kind = 'payment'
             AND to_char(rl.created_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = to_char(now() AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM')
             AND (${!isRes} OR u.parent_user_id = ${user.userId})) AS reseller_collected_paisa,
        (SELECT COALESCE(SUM(GREATEST(0, bal)), 0)
           FROM (
             SELECT COALESCE(SUM(CASE WHEN rl.kind = 'invoice' THEN rl.amount_paisa WHEN rl.kind = 'payment' THEN -rl.amount_paisa ELSE rl.amount_paisa END), 0) AS bal
             FROM users u
             LEFT JOIN reseller_ledger rl ON rl.reseller_id = u.id
             WHERE u.role IN ('reseller', 'sub_reseller', 'retailer')
               AND u.active = true
               AND (${!isRes} OR u.parent_user_id = ${user.userId})
             GROUP BY u.id
           ) sub) AS reseller_due_paisa`;

    const [branchRow] = branchScope
      ? await tx<{ id: string; name: string }[]>`SELECT id, name FROM branches WHERE id = ${branchScope} LIMIT 1`
      : [];

    return { t: t!, week, forecast, routers, routerSync, oltAlerts, networkAlertsSummary, activeNetworkAlerts, targetRow: targetRow!, activeBranch: branchRow ?? null };
  });

  const targetPaisa = Number(stats.targetRow.target_paisa ?? 0);
  const achievedPaisa = Number(stats.targetRow.achieved_paisa ?? 0);
  const dueCollectedPaisa = Math.min(achievedPaisa, Math.max(0, Number(stats.targetRow.due_collected_paisa ?? 0)));
  const advanceCollectedPaisa = Math.min(
    Math.max(0, achievedPaisa - dueCollectedPaisa),
    Math.max(0, Number(stats.targetRow.advance_collected_paisa ?? 0)),
  );
  const monthlyBillCollectedPaisa = Math.max(0, achievedPaisa - dueCollectedPaisa - advanceCollectedPaisa);
  const remainingPaisa = Math.max(0, targetPaisa - monthlyBillCollectedPaisa);
  const targetPercent = targetPaisa > 0 ? Math.min(100, Math.round((monthlyBillCollectedPaisa / targetPaisa) * 100)) : 0;
  const openDuePaisa = Number(stats.t.due ?? 0);
  const dueTargetPaisa = dueCollectedPaisa + openDuePaisa;
  const duePercent = dueTargetPaisa > 0 ? Math.min(100, Math.round((dueCollectedPaisa / dueTargetPaisa) * 100)) : 0;
  const connectionFeePaisa = Number(stats.targetRow.connection_fee_paisa ?? 0);
  const storeSalesPaisa = Number(stats.targetRow.store_sales_paisa ?? 0);
  const resellerCollectedPaisa = Number(stats.targetRow.reseller_collected_paisa ?? 0);
  const resellerDuePaisa = Number(stats.targetRow.reseller_due_paisa ?? 0);
  const resellerTargetPaisa = resellerCollectedPaisa + resellerDuePaisa;
  const resellerPercent = resellerTargetPaisa > 0 ? Math.min(100, Math.round((resellerCollectedPaisa / resellerTargetPaisa) * 100)) : 0;

  return c.json({
    role: user.role,
    ...(isResellerRole(user.role) ? {} : { branchId: user.branchId, activeBranch: stats.activeBranch }),
    period,
    from,
    to,
    todayCollectionPaisa: Number(stats.t.today),
    rangeCollectionPaisa: Number(stats.t.range_total),
    totalClients: Number(stats.t.clients),
    billingClients: Number(stats.t.billing_clients),
    activeClients: Number(stats.t.active),
    onlineClients: Number(stats.t.online),
    offlineClients: Number(stats.t.offline),
    unknownOnlineClients: Number(stats.t.unknown_online),
    expiredClients: Number(stats.t.expired),
    dueClients: Number(stats.t.due_clients),
    totalDuePaisa: Number(stats.t.due),
    smsBalancePaisa: Number(stats.t.sms_balance),
    routers: stats.routers,
    routerSync: stats.routerSync,
    oltAlerts: stats.oltAlerts,
    networkAlertsSummary: stats.networkAlertsSummary,
    activeNetworkAlerts: stats.activeNetworkAlerts,
    expiryForecast: stats.forecast.map((f) => ({
      date: f.day,
      count: Number(f.count),
      totalBillPaisa: Number(f.total_bill),
    })),
    actionCounters: {
      unmatchedPaymentsWaiting: Number(stats.t.unmatched),
      expiringTodayPaid: Number(stats.t.expiring_today_paid),
      expiringTodayUnpaid: Number(stats.t.expiring_today_unpaid),
    },
    rangeSeries: stats.week.map((w) => ({ day: w.day, totalPaisa: Number(w.total) })),
    last7Days: stats.week.map((w) => ({ day: w.day, totalPaisa: Number(w.total) })),
    targetVsAchievement: {
      month: today.slice(0, 7),
      billableClients: Number(stats.targetRow.billable_clients ?? 0),
      targetPaisa,
      achievedPaisa,
      monthlyBillCollectedPaisa,
      dueCollectedPaisa,
      dueTargetPaisa,
      duePercent,
      openDuePaisa,
      advanceCollectedPaisa,
      connectionFeePaisa,
      storeSalesPaisa,
      resellerCollectedPaisa,
      resellerDuePaisa,
      resellerTargetPaisa,
      resellerPercent,
      remainingPaisa,
      percent: targetPercent,
    },
  });
});

billing.post(
  "/collect-v2",
  requirePermission("billing.collect"),
  zValidator("json", z.object({
    clientId: z.string().uuid(),
    amountTaka: z.number().positive().max(10_000_000),
    method: z.enum(["cash", "bkash", "nagad", "rocket", "upay", "bank", "sslcommerz", "shurjopay", "gateway", "other"]),
    trxId: z.string().trim().min(4).max(64).optional(),
    discountTaka: z.number().nonnegative().max(1_000_000).optional(),
    discountType: z.enum(["this_month", "permanent"]).optional(),
    paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    mode: z.enum(["auto", "recharge", "due"]).optional(),
    promiseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })),
  async (c) => {
    const key = c.req.header("idempotency-key");
    if (!key || key.length < 8) throw new HTTPException(400, { message: "Idempotency-Key header (min 8 chars) is required" });
    const user = c.get("user");
    const b = c.req.valid("json");
    if (b.discountTaka && b.discountTaka > 0 && !user.permissions.has("billing.discount")) {
      throw new HTTPException(403, { message: "missing permission billing.discount" });
    }
    try {
      const result = await tenantTx(c.get("deps").sql, user, async (tx) => {
        await assertClientInScope(tx, user, b.clientId);
        const res = await collectPaymentV2(tx, {
          tenantId: user.tenantId,
          clientId: b.clientId,
          amountPaisa: takaToPaisa(b.amountTaka),
          method: b.method,
          channel: "manual",
          collectorId: user.userId,
          trxId: b.trxId ?? null,
          discountPaisa: b.discountTaka ? takaToPaisa(b.discountTaka) : 0,
          discountType: b.discountType ?? "this_month",
          paymentDate: b.paymentDate ?? dhakaToday(),
          idempotencyKey: key,
          ...(b.mode ? { mode: b.mode } : {}),
          ...(b.promiseDate ? { promiseDate: b.promiseDate } : {}),
        });
        if (res.reactivated) {
          try { await pushClientSecretLive(tx, user.tenantId, b.clientId, c.get("deps").kek); } catch { /* outbox fallback */ }
        }
        return res;
      });
      return c.json(result, 201);
    } catch (e) {
      if (e instanceof HTTPException) throw e;
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new HTTPException(409, { message: "this transaction was already recorded" });
      }
      throw new HTTPException(400, { message: e instanceof Error ? e.message : "Collection failed" });
    }
  },
);

billing.post(
  "/cycle-change",
  requirePermission("billing.invoice"),
  zValidator("json", z.object({
    clientId: z.string().uuid(),
    newBillDay: z.number().int().min(1).max(31),
    waiveGapCharge: z.boolean().default(false),
    today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    if (b.waiveGapCharge && user.role !== "merchant") {
      throw new HTTPException(403, { message: "only merchant can waive gap charge" });
    }
    const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, b.clientId);
      return changeClientBillingCycle(tx, {
        tenantId: user.tenantId,
        actorId: user.userId,
        clientId: b.clientId,
        newBillDay: b.newBillDay,
        today: b.today ?? dhakaToday(),
        waiveGapCharge: b.waiveGapCharge,
      });
    });
    return c.json(res);
  },
);

billing.post(
  "/due-run",
  requirePermission("billing.invoice"),
  zValidator("json", z.object({
    clientId: z.string().uuid(),
    days: z.number().int().min(1).max(30),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const result = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cl] = await tx<{ status: string; is_blocked: boolean }[]>`
        SELECT status, is_blocked FROM clients WHERE id = ${b.clientId} AND deleted_at IS NULL FOR UPDATE`;
      if (!cl) throw new HTTPException(404, { message: "client not found" });
      if (cl.is_blocked) throw new HTTPException(409, { message: "cannot due-run a blocked client" });
      const reactivate = cl.status === "expired";
      const [upd] = await tx`
        UPDATE clients
        SET due_run_until = (now() AT TIME ZONE 'Asia/Dhaka')::date + ${b.days},
            status = ${reactivate ? "due" : cl.status},
            version = version + 1
        WHERE id = ${b.clientId}
        RETURNING to_char(due_run_until, 'YYYY-MM-DD') AS "dueRunUntil"`;
      if (reactivate) await enqueue(tx, user.tenantId, "net.enable", { clientId: b.clientId, reason: "due_run" });
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.due_run", entity: "client", entityId: b.clientId, diff: { days: b.days } });
      return upd;
    });
    return c.json(result);
  },
);

billing.post(
  "/extend-expire",
  requirePermission("billing.collect"),
  zValidator("json", z.object({
    clientId: z.string().uuid(),
    days: z.number().int().min(0).max(5),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const result = await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, b.clientId);
      const [cl] = await tx<{ status: string; is_blocked: boolean; reseller_id: string | null; sub_reseller_id: string | null }[]>`
        SELECT status, is_blocked, reseller_id, sub_reseller_id FROM clients WHERE id = ${b.clientId} AND deleted_at IS NULL FOR UPDATE`;
      if (!cl) throw new HTTPException(404, { message: "client not found" });
      if (cl.is_blocked) throw new HTTPException(409, { message: "cannot extend a blocked client" });

      let maxAllowed = 5;
      if (user.role === "reseller" || user.role === "sub_reseller" || user.role === "retailer") {
        const [u] = await tx<{ promise_days: number; max_extend_days: number }[]>`
          SELECT COALESCE(promise_days, 0) AS promise_days, max_extend_days FROM users WHERE id = ${user.userId}`;
        maxAllowed = Math.min(5, u?.promise_days ?? u?.max_extend_days ?? 0);
      } else {
        const [t] = await tx<{ merchant_promise_days: number; promise_days_cap: number }[]>`
          SELECT COALESCE(merchant_promise_days, 5) AS merchant_promise_days, COALESCE(promise_days_cap, 5) AS promise_days_cap
          FROM tenants WHERE id = ${user.tenantId}`;
        maxAllowed = Math.min(5, t?.promise_days_cap ?? 5, t?.merchant_promise_days || 5);
      }
      if (b.days > maxAllowed) {
        throw new HTTPException(403, { message: `extend days exceeds permitted Promise Days (${maxAllowed})` });
      }
      const reactivate = cl.status === "expired" && b.days > 0;
      const [upd] = await tx`
        UPDATE clients
        SET expires_on = GREATEST(COALESCE(expires_on, (now() AT TIME ZONE 'Asia/Dhaka')::date), (now() AT TIME ZONE 'Asia/Dhaka')::date) + ${b.days}::int,
            status = ${reactivate ? "active" : cl.status},
            version = version + 1
        WHERE id = ${b.clientId}
        RETURNING to_char(expires_on, 'YYYY-MM-DD') AS "expiresOn"`;
      if (reactivate) await enqueue(tx, user.tenantId, "net.enable", { clientId: b.clientId, reason: "date_extension" });
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.extend_expire", entity: "client", entityId: b.clientId, diff: { days: b.days } });
      return upd;
    });
    return c.json(result);
  },
);

billing.post(
  "/discount",
  requirePermission("billing.discount"),
  zValidator("json", z.object({
    clientId: z.string().uuid(),
    amountTaka: z.number().positive().max(1_000_000),
    discountType: z.enum(["permanent", "this_month"]),
    reason: z.string().max(200).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const amountPaisa = takaToPaisa(b.amountTaka);
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, b.clientId);
      const [cl] = await tx<{ due_paisa: string; price_paisa: string }[]>`
        SELECT c.due_paisa::text, p.price_paisa::text
        FROM clients c JOIN packages p ON p.id = c.package_id
        WHERE c.id = ${b.clientId} AND c.deleted_at IS NULL`;
      if (!cl) throw new HTTPException(404, { message: "client not found" });
      const pkgBill = Number(cl.price_paisa ?? 0);
      const curDue = Number(cl.due_paisa ?? 0);
      const maxAllowed = b.discountType === "permanent" ? pkgBill : Math.max(curDue, pkgBill);
      if (amountPaisa > maxAllowed) {
        throw new HTTPException(400, { message: "Discount cannot exceed the client's bill" });
      }
      if (isResellerRole(user.role)) {
        const [u] = await tx<{ max_discount_paisa: string }[]>`SELECT max_discount_paisa FROM users WHERE id = ${user.userId}`;
        const cap = Number(u?.max_discount_paisa ?? 0);
        if (amountPaisa > cap) throw new HTTPException(403, { message: "discount exceeds role cap" });
      }
      await tx`
        INSERT INTO client_discounts (tenant_id, client_id, discount_type, amount_paisa, given_by, reason)
        VALUES (${user.tenantId}, ${b.clientId}, ${b.discountType}, ${amountPaisa}, ${user.userId}, ${b.reason ?? null})`;
      if (b.discountType === "permanent") {
        await tx`UPDATE clients SET discount_paisa = ${amountPaisa}, version = version + 1 WHERE id = ${b.clientId}`;
      } else {
        await tx`UPDATE clients SET due_paisa = GREATEST(0, due_paisa - ${amountPaisa}), version = version + 1 WHERE id = ${b.clientId}`;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "billing.discount",
        entity: "client",
        entityId: b.clientId,
        diff: { amountPaisa, discountType: b.discountType },
      });
    });
    return c.json({ ok: true }, 201);
  },
);

billing.get("/discounts", requirePermission("billing.view"), async (c) => {
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT d.id, d.client_id AS "clientId", d.discount_type AS "discountType",
           d.amount_paisa AS "amountPaisa", d.given_by AS "givenBy", u.name AS "givenByName",
           d.reason, d.created_at AS "createdAt"
    FROM client_discounts d
    LEFT JOIN users u ON u.id = d.given_by
    ORDER BY d.created_at DESC LIMIT 200`);
  return c.json({ items: rows });
});

billing.get("/settings", requirePermission("billing.view"), async (c) => {
  const user = c.get("user");
  const [t] = await tenantTx(c.get("deps").sql, user, (tx) => tx<{
    due_mode: number;
    retailer_enabled: boolean;
    partial_due_cap_paisa: string;
    max_branches: number | null;
  }[]>`SELECT due_mode, retailer_enabled, partial_due_cap_paisa, max_branches FROM tenants WHERE id = ${user.tenantId}`);
  return c.json({
    dueMode: t?.due_mode ?? 1,
    retailerEnabled: t?.retailer_enabled ?? false,
    partialDueCapPaisa: Number(t?.partial_due_cap_paisa ?? 20000),
    maxBranches: t?.max_branches ?? null,
  });
});

billing.patch(
  "/settings",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    dueMode: z.union([z.literal(1), z.literal(2)]).optional(),
    retailerEnabled: z.boolean().optional(),
    partialDueCapTaka: z.number().nonnegative().max(100_000).optional(),
    maxBranches: z.number().int().min(1).max(100).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const capPaisa = b.partialDueCapTaka !== undefined ? takaToPaisa(b.partialDueCapTaka) : null;
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`
        UPDATE tenants
        SET due_mode = COALESCE(${b.dueMode ?? null}, due_mode),
            retailer_enabled = COALESCE(${b.retailerEnabled ?? null}, retailer_enabled),
            partial_due_cap_paisa = COALESCE(${capPaisa}, partial_due_cap_paisa),
            max_branches = CASE WHEN ${b.maxBranches !== undefined} THEN ${b.maxBranches ?? null} ELSE max_branches END
        WHERE id = ${user.tenantId}`;
    });
    return c.json({ ok: true });
  },
);

billing.get("/coupons", requirePermission("billing.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, code::text AS code, discount_paisa AS "discountPaisa", min_bill_paisa AS "minBillPaisa",
           active, to_char(expires_at, 'YYYY-MM-DD') AS "expiresAt"
    FROM coupons ORDER BY created_at DESC`);
  return c.json({ items });
});

billing.post(
  "/coupons",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    code: z.string().trim().min(2).max(32),
    discountTaka: z.number().nonnegative().max(100_000),
    minBillTaka: z.number().nonnegative().default(0),
    expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, (tx) => tx`
      INSERT INTO coupons (tenant_id, code, discount_paisa, min_bill_paisa, expires_at)
      VALUES (${user.tenantId}, ${b.code}, ${takaToPaisa(b.discountTaka)}, ${takaToPaisa(b.minBillTaka)}, ${b.expiresAt ?? null})
      ON CONFLICT (tenant_id, code) DO UPDATE
        SET discount_paisa = EXCLUDED.discount_paisa, min_bill_paisa = EXCLUDED.min_bill_paisa,
            expires_at = EXCLUDED.expires_at, active = true
      RETURNING id, code::text AS code, discount_paisa AS "discountPaisa"`);
    return c.json(row, 201);
  },
);

billing.patch(
  "/coupons/:id",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    active: z.boolean().optional(),
    discountTaka: z.number().nonnegative().max(100_000).optional(),
    minBillTaka: z.number().nonnegative().optional(),
    expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, (tx) => tx`
      UPDATE coupons
      SET active = COALESCE(${b.active ?? null}, active),
          discount_paisa = COALESCE(${b.discountTaka !== undefined ? takaToPaisa(b.discountTaka) : null}, discount_paisa),
          min_bill_paisa = COALESCE(${b.minBillTaka !== undefined ? takaToPaisa(b.minBillTaka) : null}, min_bill_paisa),
          expires_at = CASE WHEN ${b.expiresAt !== undefined} THEN ${b.expiresAt ?? null}::date ELSE expires_at END
      WHERE id = ${c.req.param("id")}`);
    return c.json({ ok: true });
  },
);

billing.delete("/coupons/:id", requirePermission("settings.manage"), async (c) => {
  await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`DELETE FROM coupons WHERE id = ${c.req.param("id")}`);
  return c.json({ ok: true });
});

billing.post(
  "/coupons/validate",
  requirePermission("billing.collect"),
  zValidator("json", z.object({
    code: z.string().trim().min(1).max(32),
    method: z.enum(["cash", "bkash_personal", "nagad_personal", "gateway", "pay_system"]).default("cash"),
    billTaka: z.number().nonnegative(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [cpn] = await tenantTx(c.get("deps").sql, user, (tx) => tx<{ code: string; discount_paisa: string; min_bill_paisa: string }[]>`
      SELECT code::text AS code, discount_paisa, min_bill_paisa FROM coupons
      WHERE code = ${b.code} AND active = true
        AND (expires_at IS NULL OR expires_at >= (now() AT TIME ZONE 'Asia/Dhaka')::date) LIMIT 1`);
    if (!cpn) throw new HTTPException(404, { message: "Invalid or expired coupon code" });
    const billPaisa = takaToPaisa(b.billTaka);
    if (billPaisa < Number(cpn.min_bill_paisa)) throw new HTTPException(400, { message: "Bill below coupon minimum" });
    if (Number(cpn.discount_paisa) > billPaisa) {
      throw new HTTPException(400, { message: `Discount amount (৳${Math.round(Number(cpn.discount_paisa) / 100)}) cannot exceed bill (৳${Math.round(billPaisa / 100)})` });
    }
    const discountPaisa = Number(cpn.discount_paisa);
    return c.json({ valid: true, code: cpn.code, discountPaisa, payablePaisa: Math.max(0, billPaisa - discountPaisa) });
  },
);

/** Part 6.4: Client Report Filter in Billing & Collection */
billing.get("/client-reports", requirePermission("billing.view"), async (c) => {
  const user = c.get("user");
  const q = c.req.query();
  const exportFmt = q.export;
  if (exportFmt && user.role !== "merchant") {
    throw new HTTPException(403, { message: "Only Merchant can download/export reports" });
  }
  const sq = normalizeSearchQuery(q.q);
  const like = sq.like;
  const norm = sq.q;
  const normLike = sq.phoneDigits ? `%${sq.phoneDigits}%` : null;
  const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const items = await tx<{
      id: string;
      receivedAt: string;
      clientId: string;
      clientCode: string;
      clientName: string;
      phone: string | null;
      pppoeUsername: string | null;
      billingSystem: string;
      clientType: string;
      method: string;
      channel: string;
      amountPaisa: string;
      discountPaisa: string;
      billPaisa: string;
      duePaisa: string;
      receivedByName: string | null;
      popName: string | null;
      zoneName: string | null;
      areaName: string | null;
      boxName: string | null;
    }[]>`
      SELECT py.id, py.received_at::text AS "receivedAt", py.client_id AS "clientId",
             c.code AS "clientCode", c.name AS "clientName", c.phone, c.pppoe_username::text AS "pppoeUsername",
             COALESCE(c.billing_system, 'fixed_date') AS "billingSystem",
             c.client_type AS "clientType",
             py.method, py.channel, py.amount_paisa AS "amountPaisa",
             py.discount_paisa AS "discountPaisa",
             GREATEST(0, pk.price_paisa - c.discount_paisa) AS "billPaisa",
             c.due_paisa AS "duePaisa",
             COALESCE(py.received_by_name, u.name, 'System') AS "receivedByName",
             pop.name AS "popName", z.name AS "zoneName", a.name AS "areaName", sb.name AS "boxName"
      FROM payments py
      JOIN clients c ON c.id = py.client_id
      JOIN packages pk ON pk.id = c.package_id
      LEFT JOIN pops pop ON pop.id = c.pop_id
      LEFT JOIN zones z ON z.id = c.zone_id
      LEFT JOIN areas a ON a.id = c.area_id
      LEFT JOIN splitter_boxes sb ON sb.id = c.splitter_box_id
      LEFT JOIN users u ON u.id = py.collector_id
      WHERE py.tenant_id = ${user.tenantId}
        AND COALESCE(py.is_reversed, false) = false
        AND c.deleted_at IS NULL AND c.approval_status = 'approved'
        AND (${like}::text IS NULL
             OR c.name ILIKE ${like}
             OR COALESCE(c.pppoe_username::text, '') ILIKE ${like}
             OR LOWER(c.code) = LOWER(${norm})
             OR (${sq.allowPhoneSubstr}::boolean AND c.phone LIKE ${normLike})
             OR (NOT ${sq.allowPhoneSubstr}::boolean AND c.phone = ${norm}))
        AND (${q.billFrom || null}::date IS NULL OR (py.received_at AT TIME ZONE 'Asia/Dhaka')::date >= ${q.billFrom || null}::date)
        AND (${q.billTo || null}::date IS NULL OR (py.received_at AT TIME ZONE 'Asia/Dhaka')::date <= ${q.billTo || null}::date)
        AND (${q.billingType || null}::text IS NULL OR c.billing_system = ${q.billingType || null})
        AND (${q.billType || null}::text IS NULL
             OR (${q.billType || null} = 'paid' AND c.due_paisa = 0)
             OR (${q.billType || null} = 'due' AND c.due_paisa > 0))
        AND (${q.method || null}::text IS NULL OR py.method = ${q.method || null})
        AND (${q.discount || null}::text IS NULL
             OR (${q.discount || null} = 'yes' AND py.discount_paisa > 0)
             OR (${q.discount || null} = 'no' AND py.discount_paisa = 0))
        AND (${q.minAmount ? takaToPaisa(Number(q.minAmount)) : null}::bigint IS NULL OR py.amount_paisa >= ${q.minAmount ? takaToPaisa(Number(q.minAmount)) : 0})
        AND (${q.maxAmount ? takaToPaisa(Number(q.maxAmount)) : null}::bigint IS NULL OR py.amount_paisa <= ${q.maxAmount ? takaToPaisa(Number(q.maxAmount)) : 0})
        AND (${q.popId || null}::uuid IS NULL OR c.pop_id = ${q.popId || null}::uuid)
        AND (${q.zoneId || null}::uuid IS NULL OR c.zone_id = ${q.zoneId || null}::uuid)
        AND (${q.areaId || null}::uuid IS NULL OR c.area_id = ${q.areaId || null}::uuid)
        AND (${q.boxId || null}::uuid IS NULL OR c.splitter_box_id = ${q.boxId || null}::uuid)
        AND (${q.collectedBy || null}::uuid IS NULL OR py.collector_id = ${q.collectedBy || null}::uuid)
        AND (${q.clientType || null}::text IS NULL OR c.client_type = ${q.clientType || null})
      ORDER BY py.received_at DESC
      LIMIT 300`;
    const totalAmountPaisa = items.reduce((s, r) => s + Number(r.amountPaisa), 0);
    const totalDiscountPaisa = items.reduce((s, r) => s + Number(r.discountPaisa), 0);
    return {
      count: items.length,
      totalAmountPaisa,
      totalDiscountPaisa,
      items: items.map((r) => ({
        ...r,
        amountPaisa: Number(r.amountPaisa),
        discountPaisa: Number(r.discountPaisa),
        billPaisa: Number(r.billPaisa),
        duePaisa: Number(r.duePaisa),
      })),
    };
  });
  return c.json(res);
});

billing.get("/collectors", requirePermission("billing.view"), async (c) => {
  const user = c.get("user");
  const rows = await tenantTx(c.get("deps").sql, user, (tx) => tx<{ id: string; name: string; role: string }[]>`
    SELECT id, name, role
    FROM users
    WHERE tenant_id = ${user.tenantId}
      AND active = true
      AND role IN ('merchant', 'employee', 'manager')
    ORDER BY CASE WHEN role = 'merchant' THEN 0 ELSE 1 END, name`);
  return c.json({ items: rows });
});

billing.post(
  "/recharge",
  requirePermission("billing.collect"),
  zValidator("json", z.object({
    clientId: z.string().uuid(),
    billingMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
    monthsCount: z.number().int().min(1).max(12).optional(),
    method: z.enum(["cash", "bkash_personal", "nagad_personal", "gateway", "pay_system"]),
    paidAmountTaka: z.number().nonnegative().max(10_000_000),
    advanceExtraTaka: z.number().nonnegative().max(10_000_000).optional(),
    payDueTaka: z.number().nonnegative().max(10_000_000).optional(),
    couponCode: z.string().trim().max(32).nullable().optional(),
    voucherCode: z.string().trim().max(16).nullable().optional(),
    voucherDoor: z.enum(["client_app", "portal", "website", "office"]).optional(),
    manualDiscountTaka: z.number().nonnegative().max(1_000_000).optional(),
    manualDiscountReason: z.string().trim().max(200).nullable().optional(),
    trxId: z.string().trim().max(64).nullable().optional(),
    senderNumber: z.string().trim().max(32).nullable().optional(),
    receivingNumber: z.string().trim().max(32).nullable().optional(),
    note: z.string().trim().max(300).nullable().optional(),
    promiseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    receivedByUserId: z.string().uuid().optional(),
    sendSms: z.boolean().optional(),
    requireReferences: z.boolean().optional(),
    paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    isTest: z.boolean().optional(),
  })),
  async (c) => {
    const key = c.req.header("idempotency-key") ?? `rch:${Date.now()}:${crypto.randomUUID()}`;
    const user = c.get("user");
    const b = c.req.valid("json");
    if (b.manualDiscountTaka && b.manualDiscountTaka > 0 && !user.permissions.has("billing.discount")) {
      throw new HTTPException(403, { message: "missing permission billing.discount" });
    }
    try {
      const result = await tenantTx(c.get("deps").sql, user, async (tx) => {
        await assertClientInScope(tx, user, b.clientId);
        let collectorId = user.userId;
        if (b.receivedByUserId && b.receivedByUserId !== user.userId) {
          const [targetCollector] = await tx<{ id: string }[]>`
            SELECT id FROM users
            WHERE id = ${b.receivedByUserId} AND tenant_id = ${user.tenantId} AND active = true`;
          if (!targetCollector) throw new Error("Selected collector not found");
          collectorId = targetCollector.id;
        }
        const res = await rechargeClientV2(tx, {
          tenantId: user.tenantId,
          clientId: b.clientId,
          collectorId,
          billingMonth: b.billingMonth ?? dhakaToday().slice(0, 7),
          monthsCount: b.monthsCount ?? 1,
          paymentMethodUi: b.method,
          paidAmountPaisa: takaToPaisa(b.paidAmountTaka),
          advanceExtraPaisa: b.advanceExtraTaka ? takaToPaisa(b.advanceExtraTaka) : 0,
          payDuePaisa: b.payDueTaka ? takaToPaisa(b.payDueTaka) : 0,
          couponCode: b.couponCode ?? null,
          voucherCode: b.voucherCode ?? null,
          voucherDoor: b.voucherDoor ?? "office",
          manualDiscountPaisa: b.manualDiscountTaka ? takaToPaisa(b.manualDiscountTaka) : 0,
          manualDiscountReason: b.manualDiscountReason ?? null,
          trxId: b.trxId ?? null,
          senderNumber: b.senderNumber ?? null,
          receivingNumber: b.receivingNumber ?? null,
          note: b.note ?? null,
          promiseDate: b.promiseDate ?? null,
          sendSms: b.sendSms ?? true,
          requireReferences: b.requireReferences ?? false,
          paymentDate: b.paymentDate ?? dhakaToday(),
          idempotencyKey: key,
          isTest: b.isTest ?? false,
        });
        if ((res as any).reactivated) {
          try { await pushClientSecretLive(tx, user.tenantId, b.clientId, c.get("deps").kek); } catch { /* outbox */ }
        }
        return res;
      });
      return c.json(result, 201);
    } catch (e) {
      throw new HTTPException(400, { message: e instanceof Error ? e.message : "Recharge failed" });
    }
  },
);

billing.post(
  "/advance-apply",
  requirePermission("billing.collect"),
  zValidator("json", z.object({
    clientId: z.string().uuid(),
    target: z.enum(["bill", "due"]),
    amountTaka: z.number().positive().max(10_000_000),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    try {
      const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
        await assertClientInScope(tx, user, b.clientId);
        const out = await applyClientAdvance(tx, {
          tenantId: user.tenantId,
          actorId: user.userId,
          clientId: b.clientId,
          target: b.target,
          amountPaisa: takaToPaisa(b.amountTaka),
          today: dhakaToday(),
        });
        if (out.reactivated) {
          try { await pushClientSecretLive(tx, user.tenantId, b.clientId, c.get("deps").kek); } catch { /* outbox */ }
        }
        return out;
      });
      return c.json(res);
    } catch (e) {
      throw new HTTPException(400, { message: e instanceof Error ? e.message : "Advance apply failed" });
    }
  },
);

billing.post(
  "/advance-deposit",
  requirePermission("billing.collect"),
  zValidator("json", z.object({
    clientId: z.string().uuid(),
    amountTaka: z.number().positive().max(10_000_000),
    method: z.enum(["cash", "bkash", "nagad", "bank", "gateway"]).default("cash"),
    trxId: z.string().trim().max(64).nullable().optional(),
    autoRechargeWhenFull: z.boolean().default(true),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    try {
      const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
        await assertClientInScope(tx, user, b.clientId);
        const out = await depositClientAdvance(tx, {
          tenantId: user.tenantId,
          actorId: user.userId,
          clientId: b.clientId,
          amountPaisa: takaToPaisa(b.amountTaka),
          method: b.method,
          trxId: b.trxId ?? null,
          autoRechargeWhenFull: b.autoRechargeWhenFull,
          today: dhakaToday(),
        });
        if (out.reactivated) {
          try { await pushClientSecretLive(tx, user.tenantId, b.clientId, c.get("deps").kek); } catch { /* outbox */ }
        }
        return out;
      });
      return c.json(res, 201);
    } catch (e) {
      throw new HTTPException(400, { message: e instanceof Error ? e.message : "Advance deposit failed" });
    }
  },
);

billing.get(
  "/advance-preview",
  requirePermission("billing.view"),
  async (c) => {
    const amountTaka = Math.max(0, Number(c.req.query("amountTaka") ?? 0));
    const billTaka = Math.max(0, Number(c.req.query("billTaka") ?? 0));
    return c.json(calculateAdvanceCoverage(takaToPaisa(amountTaka), takaToPaisa(billTaka)));
  },
);

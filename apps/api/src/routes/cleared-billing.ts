import { isResellerRole } from "@isp/authz";
import { appendActivity, collectPaymentV2, enqueue, ingestPaySystemSms, tenantTx, type PaymentMethodV2 } from "@isp/db";
import { dhakaToday, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { assertClientInScope, getBranchScope, getResellerScopeIds, normalizeSearchQuery, requirePermission, sanitizeForReseller } from "../middleware.js";

export const clearedBilling = new Hono<AppEnv>();

/* ───────── Module 8.5: Pay System & Balance Chain ───────── */
clearedBilling.post(
  "/pay-system/accounts",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    provider: z.enum(["bkash", "nagad", "rocket", "upay", "bank"]),
    accountNumber: z.string().trim().min(5).max(32),
    senderId: z.string().trim().min(2).max(32),
    initialBalanceTaka: z.number().nonnegative().default(0),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, (tx) => tx`
      INSERT INTO collection_accounts (tenant_id, provider, account_number, sender_id, last_balance_paisa)
      VALUES (${user.tenantId}, ${b.provider}, ${b.accountNumber}, ${b.senderId}, ${takaToPaisa(b.initialBalanceTaka)})
      ON CONFLICT (tenant_id, provider, account_number) DO UPDATE
        SET sender_id = EXCLUDED.sender_id, last_balance_paisa = EXCLUDED.last_balance_paisa, updated_at = now()
      RETURNING id, provider, account_number AS "accountNumber", last_balance_paisa AS "lastBalancePaisa"`);
    return c.json(row, 201);
  },
);

clearedBilling.post(
  "/pay-system/devices",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    deviceUid: z.string().trim().min(3).max(64),
    deviceName: z.string().trim().min(1).max(80),
    vendorUserId: z.string().trim().min(2).max(64),
    sim1Number: z.string().optional(),
    sim2Number: z.string().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, (tx) => tx`
      INSERT INTO pay_system_devices (tenant_id, device_uid, device_name, vendor_user_id, sim1_number, sim2_number)
      VALUES (${user.tenantId}, ${b.deviceUid}, ${b.deviceName}, ${b.vendorUserId}, ${b.sim1Number ?? null}, ${b.sim2Number ?? null})
      ON CONFLICT (tenant_id, device_uid) DO UPDATE
        SET device_name = EXCLUDED.device_name, sim1_number = EXCLUDED.sim1_number, sim2_number = EXCLUDED.sim2_number,
            status = 'online', last_heartbeat_at = now()
      RETURNING id, device_uid AS "deviceUid", status`);
    return c.json(row, 201);
  },
);

clearedBilling.get("/pay-system/devices", requirePermission("collection.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, device_uid AS "deviceUid", device_name AS "deviceName", vendor_user_id AS "vendorUserId",
           sim1_number AS "sim1Number", sim2_number AS "sim2Number", status, last_heartbeat_at AS "lastHeartbeatAt"
    FROM pay_system_devices ORDER BY created_at DESC`);
  return c.json({ items });
});

clearedBilling.post(
  "/pay-system/sms",
  // Merchant account only: whoever can post an SMS here can recharge a line, so staff must not.
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    provider: z.enum(["bkash", "nagad", "rocket", "upay", "bank"]),
    accountNumber: z.string().trim().min(5),
    senderId: z.string().trim().min(2),
    trxId: z.string().trim().min(4),
    amountTaka: z.number().positive(),
    statedNewBalanceTaka: z.number().nonnegative().nullable().optional(),
    senderMsisdn: z.string().nullable().optional(),
    reference: z.string().nullable().optional(),
    paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, (tx) =>
      ingestPaySystemSms(tx, {
        tenantId: user.tenantId,
        provider: b.provider,
        accountNumber: b.accountNumber,
        senderId: b.senderId,
        trxId: b.trxId,
        amountPaisa: takaToPaisa(b.amountTaka),
        statedNewBalancePaisa: b.statedNewBalanceTaka != null ? takaToPaisa(b.statedNewBalanceTaka) : null,
        senderMsisdn: b.senderMsisdn ?? null,
        reference: b.reference ?? null,
        paymentDate: b.paymentDate ?? dhakaToday(),
        rawPayload: b,
      }),
    );
    return c.json(res, res.status === "duplicate" ? 409 : 201);
  },
);

clearedBilling.get("/pay-system/suspicious", requirePermission("payments.unmatched.manage"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, provider, trx_id AS "trxId", amount_paisa AS "amountPaisa", sender_msisdn AS "senderMsisdn",
           reference, sender_id AS "senderId", balance_before_paisa AS "balanceBeforePaisa",
           balance_after_paisa AS "balanceAfterPaisa", hold_reason_key AS "holdReasonKey", created_at AS "receivedAt"
    FROM incoming_transfers WHERE status = 'suspicious' ORDER BY created_at DESC LIMIT 5000`);
  return c.json({ items });
});

clearedBilling.post(
  "/pay-system/suspicious/:id/resolve",
  requirePermission("payments.unmatched.manage"),
  zValidator("json", z.object({
    decision: z.enum(["approve", "reject"]),
    clientId: z.string().uuid().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [tr] = await tx<{
        id: string; status: string; provider: string; trx_id: string; amount_paisa: string;
      }[]>`
        SELECT id, status, provider, trx_id, amount_paisa
        FROM incoming_transfers WHERE id = ${id} FOR UPDATE`;
      if (!tr || tr.status !== "suspicious") throw new HTTPException(404, { message: "suspicious transfer not found" });

      if (b.decision === "reject") {
        await tx`UPDATE incoming_transfers SET status = 'rejected' WHERE id = ${id}`;
        await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "payment.suspicious_rejected", entity: "incoming_transfer", entityId: id });
        return { status: "rejected" };
      }

      if (!b.clientId) throw new HTTPException(400, { message: "clientId is required to approve" });
      const settled = await collectPaymentV2(tx, {
        tenantId: user.tenantId,
        clientId: b.clientId,
        amountPaisa: Number(tr.amount_paisa),
        method: tr.provider as PaymentMethodV2,
        channel: "pay_system",
        collectorId: user.userId,
        trxId: tr.trx_id,
        paymentDate: dhakaToday(),
        idempotencyKey: `approve:${id}`,
      });
      await tx`
        UPDATE incoming_transfers
        SET status = 'approved', client_id = ${b.clientId}, matched_by = 'manual',
            payment_id = ${settled.paymentId}
        WHERE id = ${id}`;
      return { status: "approved", paymentId: settled.paymentId };
    });
    return c.json(res);
  },
);

/* ───────── Module 9: Expiry Calendar (Free and VIP excluded completely — 2.8) ───────── */
clearedBilling.get("/expiry-calendar", requirePermission("billing.view"), async (c) => {
  const user = c.get("user");
  const year = Number(c.req.query("year") ?? dhakaToday().slice(0, 4));
  const month = Number(c.req.query("month") ?? dhakaToday().slice(5, 7));
  const filter = c.req.query("filter") ?? "all"; // all | unpaid | due | expired_unrecharged
  const q = (c.req.query("q") ?? "").trim();
  const sq = normalizeSearchQuery(q);
  const like = sq.like;
  const norm = sq.q;
  const normLike = sq.phoneDigits ? `%${sq.phoneDigits}%` : null;
  const branchScope = getBranchScope(user);
  const start = `${year}-${String(month).padStart(2, "0")}-01`;

  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    const days = await tx`
      SELECT to_char(d::date, 'YYYY-MM-DD') AS date,
             COUNT(cl.id) AS count,
             COALESCE(SUM(GREATEST(0, pk.price_paisa - cl.discount_paisa)), 0) AS "totalBillPaisa"
      FROM generate_series(${start}::date, (${start}::date + interval '1 month - 1 day')::date, '1 day') d
      LEFT JOIN clients cl ON cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.is_inactive = false
        AND cl.client_type NOT IN ('free', 'vip')
        AND cl.expires_on = d::date
        AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
        AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))
        AND (
          ${filter} = 'all'
          OR (${filter} = 'unpaid' AND cl.due_paisa > 0)
          OR (${filter} = 'due' AND cl.status = 'due')
          OR (${filter} = 'expired_unrecharged' AND cl.expires_on < (now() AT TIME ZONE 'Asia/Dhaka')::date AND (cl.status = 'expired' OR cl.due_paisa > 0))
        )
      LEFT JOIN packages pk ON pk.id = cl.package_id
      GROUP BY d::date ORDER BY d::date`;

    const [cards] = await tx<{
      expiring_today: string;
      expiring_tomorrow: string;
      expired_unrecharged: string;
      expiring_this_month: string;
    }[]>`
      SELECT
        COUNT(*) FILTER (WHERE cl.expires_on = (now() AT TIME ZONE 'Asia/Dhaka')::date) AS expiring_today,
        COUNT(*) FILTER (WHERE cl.expires_on = (now() AT TIME ZONE 'Asia/Dhaka')::date + 1) AS expiring_tomorrow,
        COUNT(*) FILTER (WHERE cl.expires_on < (now() AT TIME ZONE 'Asia/Dhaka')::date AND (cl.status = 'expired' OR cl.due_paisa > 0)) AS expired_unrecharged,
        COUNT(*) FILTER (WHERE cl.expires_on BETWEEN ${start}::date AND (${start}::date + interval '1 month - 1 day')::date) AS expiring_this_month
      FROM clients cl
      WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.is_inactive = false
        AND cl.client_type NOT IN ('free', 'vip')
        AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
        AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))`;

    const monthClients = await tx<Record<string, unknown>[]>`
      SELECT cl.id, cl.code, cl.name, cl.pppoe_username AS "pppoeUsername", cl.phone AS mobile,
             cl.is_online AS "isOnline", pk.name AS "packageName",
             GREATEST(0, pk.price_paisa - cl.discount_paisa) AS "billPaisa",
             cl.due_paisa AS "duePaisa", (cl.due_paisa = 0) AS paid, cl.status,
             cl.client_type AS "clientType", to_char(cl.expires_on, 'YYYY-MM-DD') AS "expiresOn",
             (cl.expires_on < (now() AT TIME ZONE 'Asia/Dhaka')::date AND (cl.status = 'expired' OR cl.due_paisa > 0)) AS "isOverdueUnrecharged"
      FROM clients cl
      JOIN packages pk ON pk.id = cl.package_id
      WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.is_inactive = false
        AND cl.client_type NOT IN ('free', 'vip')
        AND (cl.expires_on BETWEEN ${start}::date AND (${start}::date + interval '1 month - 1 day')::date
             OR (${filter} = 'expired_unrecharged' AND cl.expires_on < (now() AT TIME ZONE 'Asia/Dhaka')::date AND (cl.status = 'expired' OR cl.due_paisa > 0)))
        AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
        AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))
        AND (${like}::text IS NULL OR cl.name ILIKE ${like} OR COALESCE(cl.pppoe_username::text, '') ILIKE ${like} OR LOWER(cl.code) = LOWER(${norm}) OR (${sq.allowPhoneSubstr}::boolean AND cl.phone LIKE ${normLike}) OR (NOT ${sq.allowPhoneSubstr}::boolean AND cl.phone = ${norm}))
      ORDER BY "isOverdueUnrecharged" DESC, cl.expires_on ASC, cl.name ASC
      LIMIT 5000`;

    return { days, cards: cards!, monthClients };
  });

  return c.json({
    year,
    month,
    filter,
    days: out.days.map((d) => ({ date: d["date"], count: Number(d["count"]), totalBillPaisa: Number(d["totalBillPaisa"]) })),
    summary: {
      expiringToday: Number(out.cards.expiring_today ?? 0),
      expiringTomorrow: Number(out.cards.expiring_tomorrow ?? 0),
      expiredUnrecharged: Number(out.cards.expired_unrecharged ?? 0),
      expiringThisMonth: Number(out.cards.expiring_this_month ?? 0),
    },
    monthClients: out.monthClients.map((r) => ({
      ...sanitizeForReseller(user, r),
      billPaisa: Number(r["billPaisa"] ?? 0),
      duePaisa: Number(r["duePaisa"] ?? 0),
    })),
  });
});

clearedBilling.get("/expiry-calendar/day/:date", requirePermission("billing.view"), async (c) => {
  const user = c.get("user");
  const date = c.req.param("date");
  const today = dhakaToday();
  const branchScope = getBranchScope(user);

  const items = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    return tx<Record<string, unknown>[]>`
      SELECT cl.id, cl.name, cl.pppoe_username AS "pppoeUsername", cl.phone AS mobile,
             cl.is_online AS "isOnline",
             pk.name AS "packageName", GREATEST(0, pk.price_paisa - cl.discount_paisa) AS "billPaisa", cl.due_paisa AS "duePaisa",
             (cl.due_paisa = 0) AS paid, cl.status, cl.client_type AS "clientType",
             to_char(cl.expires_on, 'YYYY-MM-DD') AS "expiresOn"
      FROM clients cl
      JOIN packages pk ON pk.id = cl.package_id
      WHERE cl.deleted_at IS NULL AND cl.is_inactive = false
        AND cl.client_type NOT IN ('free', 'vip')
        AND cl.expires_on = ${date}::date
        AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
        AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))
      ORDER BY cl.name`;
  });

  return c.json({
    date,
    items: items.map((r) => ({
      ...sanitizeForReseller(user, r),
      canMakeInactive: r["status"] === "expired" && String(r["expiresOn"]) < today,
    })),
  });
});

clearedBilling.post(
  "/expiry-calendar/bulk-action",
  requirePermission("billing.collect"),
  zValidator("json", z.object({
    action: z.enum(["sms", "make_inactive"]),
    clientIds: z.array(z.string().uuid()).min(1).max(10_000),
    templateCode: z.string().default("expire_reminder"),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const count = await tenantTx(c.get("deps").sql, user, async (tx) => {
      for (const cid of b.clientIds) {
        await assertClientInScope(tx, user, cid);
      }
      if (b.action === "sms") {
        for (const cid of b.clientIds) {
          await enqueue(tx, user.tenantId, "notify.sms", { template: b.templateCode, clientId: cid });
        }
        return b.clientIds.length;
      }
      const res = await tx`
        UPDATE clients SET is_inactive = true, inactive_at = now(),
          status = CASE WHEN is_blocked THEN 'blocked' ELSE 'inactive' END,
          version = version + 1
        WHERE id = ANY(${b.clientIds}::uuid[]) AND status = 'expired' AND expires_on < (now() AT TIME ZONE 'Asia/Dhaka')::date
        RETURNING id`;
      return res.length;
    });
    return c.json({ ok: true, affected: count });
  },
);

/* ───────── Module 10: Due & Auto-Disconnect ───────── */
clearedBilling.get("/due", requirePermission("billing.view"), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const popId = c.req.query("popId")?.trim() || null;
  const zoneId = c.req.query("zoneId")?.trim() || null;
  const areaId = c.req.query("areaId")?.trim() || null;
  const sq = normalizeSearchQuery(c.req.query("q"));
  const like = sq.like;
  const norm = sq.q;
  const normLike = sq.phoneDigits ? `%${sq.phoneDigits}%` : null;

  const { rows, areasWithDue } = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    const dueAreas = await tx<{ id: string; name: string; dueCount: number }[]>`
      SELECT a.id, a.name, COUNT(*)::int AS "dueCount"
      FROM clients cl
      JOIN areas a ON a.id = cl.area_id
      WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.client_type <> 'free' AND cl.due_paisa > 0 AND cl.is_inactive = false
        AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
        AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))
      GROUP BY a.id, a.name
      ORDER BY a.name ASC`;

    const dueRows = await tx<Record<string, unknown>[]>`
      SELECT cl.id, cl.code, cl.name, cl.phone, cl.pppoe_username AS "pppoeUsername",
             cl.is_online AS "isOnline",
             cl.pop_id AS "popId", pop.name AS "popName",
             cl.zone_id AS "zoneId", z.name AS "zoneName",
             cl.area_id AS "areaId", a.name AS "areaName",
             cl.client_type AS "clientType", cl.status, cl.due_paisa AS "duePaisa",
             cl.advance_paisa AS "advancePaisa",
             pk.name AS "packageName", pk.price_paisa AS "packagePricePaisa",
             GREATEST(0, pk.price_paisa - cl.discount_paisa) AS "monthlyBillPaisa",
             to_char(cl.expires_on, 'YYYY-MM-DD') AS "expiresOn",
             to_char(cl.promise_until, 'YYYY-MM-DD') AS "promiseUntil",
             GREATEST(0, (now() AT TIME ZONE 'Asia/Dhaka')::date - COALESCE(cl.expires_on, (now() AT TIME ZONE 'Asia/Dhaka')::date)) AS "overdueDays"
      FROM clients cl
      JOIN packages pk ON pk.id = cl.package_id
      LEFT JOIN pops pop ON pop.id = cl.pop_id
      LEFT JOIN zones z ON z.id = cl.zone_id
      LEFT JOIN areas a ON a.id = cl.area_id
      WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.client_type <> 'free' AND cl.due_paisa > 0 AND cl.is_inactive = false
        AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
        AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))
        AND (${popId}::uuid IS NULL OR cl.pop_id = ${popId})
        AND (${zoneId}::uuid IS NULL OR cl.zone_id = ${zoneId})
        AND (${areaId}::uuid IS NULL OR cl.area_id = ${areaId})
        AND (${like}::text IS NULL OR cl.name ILIKE ${like} OR COALESCE(cl.pppoe_username::text, '') ILIKE ${like} OR LOWER(cl.code) = LOWER(${norm}) OR (${sq.allowPhoneSubstr}::boolean AND cl.phone LIKE ${normLike}) OR (NOT ${sq.allowPhoneSubstr}::boolean AND cl.phone = ${norm}))
      ORDER BY "overdueDays" DESC, cl.due_paisa DESC
      LIMIT 5000`;
    return { rows: dueRows, areasWithDue: dueAreas };
  });

  const items = rows.map((r) => {
    const d = Number(r["overdueDays"] ?? 0);
    const bucket = d <= 0 ? "current" : d <= 7 ? "1_7" : d <= 30 ? "8_30" : "30_plus";
    return {
      ...sanitizeForReseller(user, r),
      duePaisa: Number(r["duePaisa"] ?? 0),
      monthlyBillPaisa: Number(r["monthlyBillPaisa"] ?? 0),
      advancePaisa: Number(r["advancePaisa"] ?? 0),
      ageingBucket: bucket,
    };
  });

  const normalDue = items.filter((i: any) => i.clientType !== "vip");
  const vipDue = items.filter((i: any) => i.clientType === "vip");
  const normalTotalPaisa = normalDue.reduce((s: number, i: any) => s + Number(i.duePaisa ?? 0), 0);
  const vipTotalPaisa = vipDue.reduce((s: number, i: any) => s + Number(i.duePaisa ?? 0), 0);

  return c.json({
    items,
    normalDue,
    vipDue,
    areasWithDue,
    summary: {
      normalCount: normalDue.length,
      normalTotalPaisa,
      vipCount: vipDue.length,
      vipTotalPaisa,
      totalCount: items.length,
      totalDuePaisa: normalTotalPaisa + vipTotalPaisa,
    },
  });
});

clearedBilling.get("/special-lists", requirePermission("billing.view"), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const sq = normalizeSearchQuery(c.req.query("q"));
  const like = sq.like;
  const norm = sq.q;
  const normLike = sq.phoneDigits ? `%${sq.phoneDigits}%` : null;

  const rows = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    return tx<Record<string, unknown>[]>`
      SELECT cl.id, cl.code, cl.name, cl.phone, cl.pppoe_username AS "pppoeUsername",
             cl.is_online AS "isOnline", cl.client_type AS "clientType", cl.status,
             cl.due_paisa AS "duePaisa", cl.advance_paisa AS "advancePaisa",
             pk.name AS "packageName", GREATEST(0, pk.price_paisa - cl.discount_paisa) AS "monthlyBillPaisa",
             to_char(cl.expires_on, 'YYYY-MM-DD') AS "expiresOn"
      FROM clients cl
      JOIN packages pk ON pk.id = cl.package_id
      WHERE cl.deleted_at IS NULL AND cl.approval_status = 'approved' AND cl.is_inactive = false
        AND (cl.client_type IN ('free', 'vip') OR cl.advance_paisa > 0)
        AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope})
        AND (${ownerIds}::uuid[] IS NULL OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))
        AND (${like}::text IS NULL OR cl.name ILIKE ${like} OR COALESCE(cl.pppoe_username::text, '') ILIKE ${like} OR LOWER(cl.code) = LOWER(${norm}) OR (${sq.allowPhoneSubstr}::boolean AND cl.phone LIKE ${normLike}) OR (NOT ${sq.allowPhoneSubstr}::boolean AND cl.phone = ${norm}))
      ORDER BY cl.name`;
  });

  const normRows = rows.map((r) => ({
    ...sanitizeForReseller(user, r),
    duePaisa: Number(r["duePaisa"] ?? 0),
    advancePaisa: Number(r["advancePaisa"] ?? 0),
    monthlyBillPaisa: Number(r["monthlyBillPaisa"] ?? 0),
  }));

  return c.json({
    free: normRows.filter((r: any) => r.clientType === "free"),
    vip: normRows.filter((r: any) => r.clientType === "vip"),
    advance: normRows.filter((r: any) => Number(r.advancePaisa) > 0),
  });
});

clearedBilling.get("/due/resellers", requirePermission("resellers.view"), async (c) => {
  const user = c.get("user");
  const sq = normalizeSearchQuery(c.req.query("q"));
  const like = sq.like;
  const norm = sq.q;
  const normLike = sq.phoneDigits ? `%${sq.phoneDigits}%` : null;
  const rows = await tenantTx(c.get("deps").sql, user, (tx) => tx<{
    id: string; name: string; email: string; role: string;
    phone: string | null; client_count: string;
    invoice_paisa: string; paid_paisa: string; balance_paisa: string;
  }[]>`
    SELECT u.id, u.name, u.email::text AS email, u.role, rp.phone,
           (SELECT COUNT(*) FROM clients c WHERE c.reseller_id = u.id AND c.deleted_at IS NULL AND c.approval_status = 'approved') AS client_count,
           COALESCE((SELECT SUM(rl.amount_paisa) FROM reseller_ledger rl WHERE rl.reseller_id = u.id AND rl.kind = 'invoice'), 0) AS invoice_paisa,
           COALESCE((SELECT SUM(rl.amount_paisa) FROM reseller_ledger rl WHERE rl.reseller_id = u.id AND rl.kind = 'payment'), 0) AS paid_paisa,
           COALESCE((SELECT SUM(CASE WHEN rl.kind = 'invoice' THEN rl.amount_paisa WHEN rl.kind = 'payment' THEN -rl.amount_paisa ELSE rl.amount_paisa END)
                     FROM reseller_ledger rl WHERE rl.reseller_id = u.id), 0) AS balance_paisa
    FROM users u
    LEFT JOIN reseller_profiles rp ON rp.user_id = u.id
    WHERE u.role IN ('reseller', 'sub_reseller', 'retailer') AND u.deleted_at IS NULL
      AND (${isResellerRole(user.role) ? user.userId : null}::uuid IS NULL OR u.parent_user_id = ${user.userId})
      AND (${like}::text IS NULL OR u.name ILIKE ${like} OR u.email::text ILIKE ${like} OR (${sq.allowPhoneSubstr}::boolean AND rp.phone LIKE ${normLike}) OR (NOT ${sq.allowPhoneSubstr}::boolean AND rp.phone = ${norm}))
    ORDER BY balance_paisa DESC, u.name ASC`);

  return c.json({
    items: rows.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      role: r.role,
      phone: r.phone,
      clientCount: Number(r.client_count),
      invoicePaisa: Number(r.invoice_paisa),
      paidPaisa: Number(r.paid_paisa),
      duePaisa: Math.max(0, Number(r.balance_paisa)),
    })),
  });
});

clearedBilling.get("/due/reminders", requirePermission("billing.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, name, offset_days AS "offsetDays", template_code AS "templateCode", active
    FROM staged_reminders ORDER BY offset_days`);
  return c.json({ items });
});

clearedBilling.post(
  "/due/reminders",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(80),
    offsetDays: z.number().int().min(-30).max(60),
    templateCode: z.string().trim().min(1).max(64),
    active: z.boolean().default(true),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, (tx) => tx`
      INSERT INTO staged_reminders (tenant_id, name, offset_days, template_code, active)
      VALUES (${user.tenantId}, ${b.name}, ${b.offsetDays}, ${b.templateCode}, ${b.active})
      ON CONFLICT (tenant_id, offset_days) DO UPDATE
        SET name = EXCLUDED.name, template_code = EXCLUDED.template_code, active = EXCLUDED.active
      RETURNING id, name, offset_days AS "offsetDays", template_code AS "templateCode", active`);
    return c.json(row, 201);
  },
);

import {
  allocatePaymentWithMode,
  calculateAdvanceCoverage,
  computeCycleChangeGap,
  computeDateToDateRenewal,
  computeFixedDateRenewal,
  computeProRataFirstBill,
  dhakaToday,
  parseDate,
  type DateStr,
  type DueMode,
} from "@isp/domain";
import { isClientMacNoMikrotik, resolveOwnerPromiseDays } from "./client-code.js";
import { appendActivity, enqueue } from "./ledger.js";
import type { Tx } from "./tenant.js";
import { checkAndCreditReferralBonus, redeemOfferVoucher } from "./vouchers.js";

export type PaymentMethodV2 =
  | "cash"
  | "bkash"
  | "nagad"
  | "rocket"
  | "upay"
  | "bank"
  | "sslcommerz"
  | "shurjopay"
  | "gateway"
  | "voucher"
  | "other";

export interface CollectV2Input {
  tenantId: string;
  clientId: string;
  amountPaisa: number;
  method: PaymentMethodV2;
  channel?: "manual" | "gateway" | "pay_system" | "webhook";
  receivingNumber?: string | null;
  collectorId?: string | null;
  trxId?: string | null;
  discountPaisa?: number;
  discountType?: "this_month" | "permanent";
  paymentDate: DateStr;
  idempotencyKey: string;
  mode?: "auto" | "recharge" | "due";
  promiseDate?: DateStr | null;
}

export interface CollectV2Result {
  paymentId: string;
  paidPriorDuePaisa: number;
  paidCurrentBillPaisa: number;
  remainingDuePaisa: number;
  finalAdvancePaisa: number;
  monthsExtended: number;
  newExpiresOn: DateStr | null;
  reactivated: boolean;
}

/**
 * Module 8.2 & 8.5 payment settlement:
 * - Enforces tenant due_mode (1 = clear oldest Due first, 2 = Due stays separate).
 * - Advance extends validity ONLY in whole months.
 * - Auto-reconnects Expired clients when bill is settled.
 */
export async function collectPaymentV2(tx: Tx, p: CollectV2Input): Promise<CollectV2Result> {
  if (!Number.isInteger(p.amountPaisa) || p.amountPaisa <= 0) {
    throw new RangeError("amountPaisa must be a positive integer");
  }

  const [seen] = await tx<{ response: CollectV2Result }[]>`
    SELECT response FROM idempotency_keys WHERE tenant_id = ${p.tenantId} AND key = ${p.idempotencyKey}`;
  if (seen) return seen.response;

  const [tenant] = await tx<{ due_mode: number }[]>`
    SELECT due_mode FROM tenants WHERE id = ${p.tenantId}`;
  const dueMode = (tenant?.due_mode === 2 ? 2 : 1) as DueMode;

  const [client] = await tx<{
    id: string;
    status: string;
    client_type: string;
    billing_system: string;
    bill_day: number;
    due_paisa: string;
    advance_paisa: string;
    discount_paisa: string;
    expires_on: string | null;
    price_paisa: string;
    is_blocked: boolean;
    is_mac_user: boolean;
    router_id: string | null;
    reseller_id: string | null;
    sub_reseller_id: string | null;
  }[]>`
    SELECT c.id, c.status, c.client_type, COALESCE(c.billing_system, 'fixed_date') AS billing_system,
           c.bill_day, c.due_paisa, c.advance_paisa,
           c.discount_paisa, to_char(c.expires_on, 'YYYY-MM-DD') AS expires_on,
           p.price_paisa, c.is_blocked, COALESCE(c.is_mac_user, false) AS is_mac_user,
           c.router_id, c.reseller_id, c.sub_reseller_id
    FROM clients c
    JOIN packages p ON p.id = c.package_id
    WHERE c.id = ${p.clientId} AND c.tenant_id = ${p.tenantId} AND c.deleted_at IS NULL
    FOR UPDATE`;
  if (!client) throw new Error("client not found");
  if (client.is_blocked && p.mode !== "due") {
    throw new Error("Client is Blocked/Locked — Merchant must unblock before recharging");
  }

  const monthlyBillPaisa = Math.max(0, Number(client.price_paisa) - Number(client.discount_paisa) - (p.discountPaisa ?? 0));
  if ((p.discountPaisa ?? 0) > Math.max(0, Number(client.price_paisa) - Number(client.discount_paisa))) {
    throw new RangeError("Discount cannot exceed the bill");
  }

  // Open invoices: oldest earlier months = priorDue; latest open = currentMonthBill
  const openInvoices = await tx<{ id: string; due_paisa: string; period: string }[]>`
    SELECT id, due_paisa, to_char(period, 'YYYY-MM-DD') AS period
    FROM invoices
    WHERE client_id = ${p.clientId} AND status IN ('open', 'partial')
    ORDER BY period ASC
    FOR UPDATE`;

  let currentMonthBillPaisa = 0;
  let priorDuePaisa = 0;
  const currentInvoice = openInvoices.length > 0 ? openInvoices[openInvoices.length - 1]! : null;
  const priorInvoices = openInvoices.length > 1 ? openInvoices.slice(0, -1) : [];

  if (currentInvoice) {
    currentMonthBillPaisa = Math.max(0, Number(currentInvoice.due_paisa) - (p.discountPaisa ?? 0));
  }
  for (const inv of priorInvoices) {
    priorDuePaisa += Number(inv.due_paisa);
  }
  // If client has raw due_paisa without open invoices (e.g. imported), treat excess as priorDue
  const invoiceDueSum = (currentInvoice ? Number(currentInvoice.due_paisa) : 0) + priorDuePaisa;
  if (Number(client.due_paisa) > invoiceDueSum) {
    priorDuePaisa += Number(client.due_paisa) - invoiceDueSum;
  }

  const mode = p.mode ?? "auto";

  if (mode === "due") {
    const dueBefore = Number(client.due_paisa);
    if (p.amountPaisa > dueBefore) {
      throw new Error("due payment amount exceeds total due");
    }
    const remainingDue = dueBefore - p.amountPaisa;
    let rem = p.amountPaisa;
    for (const inv of openInvoices) {
      if (rem <= 0) break;
      const take = Math.min(rem, Number(inv.due_paisa));
      await tx`
        UPDATE invoices
        SET due_paisa = due_paisa - ${take},
            status = CASE WHEN due_paisa - ${take} = 0 THEN 'paid' ELSE 'partial' END
        WHERE id = ${inv.id}`;
      rem -= take;
    }

    let recvName: string | null = null;
    let recvRole: string | null = null;
    let recvPanel: string | null = null;
    if (p.collectorId) {
      const [u] = await tx<{ name: string; role: string }[]>`SELECT name, role FROM users WHERE id = ${p.collectorId}`;
      if (u) {
        recvName = u.name;
        recvRole = u.role;
        recvPanel = u.role === "reseller" || u.role === "sub_reseller" ? "reseller" : "merchant";
      }
    }
    const [pay] = await tx<{ id: string }[]>`
      INSERT INTO payments (
        tenant_id, client_id, amount_paisa, method, channel, receiving_number, trx_id,
        collector_id, received_by_name, received_by_role, received_by_panel, discount_paisa, received_at
      )
      VALUES (
        ${p.tenantId}, ${p.clientId}, ${p.amountPaisa}, ${p.method}, ${p.channel ?? "manual"},
        ${p.receivingNumber ?? null}, ${p.trxId ?? null}, ${p.collectorId ?? null},
        ${recvName}, ${recvRole}, ${recvPanel}, 0, now()
      )
      RETURNING id`;

    await tx`
      UPDATE clients
      SET due_paisa = ${remainingDue},
          promise_until = COALESCE(${p.promiseDate ?? null}::date, promise_until),
          version = version + 1
      WHERE id = ${p.clientId}`;

    await appendActivity(tx, p.tenantId, {
      actorId: p.collectorId ?? null,
      action: "payment.due_collected",
      entity: "client",
      entityId: p.clientId,
      diff: { paymentId: pay!.id, amountPaisa: p.amountPaisa, fromDue: dueBefore, toDue: remainingDue, promiseDate: p.promiseDate ?? null },
    });

    const result: CollectV2Result = {
      paymentId: pay!.id,
      paidPriorDuePaisa: p.amountPaisa,
      paidCurrentBillPaisa: 0,
      remainingDuePaisa: remainingDue,
      finalAdvancePaisa: Number(client.advance_paisa),
      monthsExtended: 0,
      newExpiresOn: client.expires_on,
      reactivated: false,
    };
    await tx`
      INSERT INTO idempotency_keys (tenant_id, key, response)
      VALUES (${p.tenantId}, ${p.idempotencyKey}, ${tx.json(result as unknown as never)})
      ON CONFLICT DO NOTHING`;
    return result;
  }

  if (mode === "recharge") {
    if (p.amountPaisa !== monthlyBillPaisa) {
      throw new Error(`recharge amount must equal payable bill (${monthlyBillPaisa} paisa)`);
    }
    const newExpiresOn =
      client.billing_system === "date_to_date"
        ? computeDateToDateRenewal(p.paymentDate, client.expires_on, 1)
        : computeFixedDateRenewal(client.bill_day, p.paymentDate, client.expires_on, 1);
    const reactivated = client.status === "expired" && !client.is_blocked;
    const newStatus = reactivated ? "active" : client.status === "due" ? "active" : client.status;
    const nextCyclePromiseDays = await resolveOwnerPromiseDays(tx, p.tenantId, client.reseller_id, client.sub_reseller_id);
    const macNoRouter = await isClientMacNoMikrotik(tx, p.tenantId, client);

    if (currentInvoice) {
      await tx`
        UPDATE invoices
        SET due_paisa = GREATEST(0, due_paisa - ${monthlyBillPaisa + (p.discountPaisa ?? 0)}),
            status = 'paid'
        WHERE id = ${currentInvoice.id}`;
    }

    let recvName: string | null = null;
    let recvRole: string | null = null;
    let recvPanel: string | null = null;
    if (p.collectorId) {
      const [u] = await tx<{ name: string; role: string }[]>`SELECT name, role FROM users WHERE id = ${p.collectorId}`;
      if (u) {
        recvName = u.name;
        recvRole = u.role;
        recvPanel = u.role === "reseller" || u.role === "sub_reseller" ? "reseller" : "merchant";
      }
    }
    const [pay] = await tx<{ id: string }[]>`
      INSERT INTO payments (
        tenant_id, client_id, amount_paisa, method, channel, receiving_number, trx_id,
        collector_id, received_by_name, received_by_role, received_by_panel, discount_paisa, received_at
      )
      VALUES (
        ${p.tenantId}, ${p.clientId}, ${p.amountPaisa}, ${p.method}, ${p.channel ?? "manual"},
        ${p.receivingNumber ?? null}, ${p.trxId ?? null}, ${p.collectorId ?? null},
        ${recvName}, ${recvRole}, ${recvPanel}, ${p.discountPaisa ?? 0}, now()
      )
      RETURNING id`;

    await tx`
      UPDATE clients
      SET expires_on = ${newExpiresOn},
          grace_days = ${nextCyclePromiseDays},
          status = ${newStatus},
          version = version + 1
      WHERE id = ${p.clientId}`;

    await checkAndCreditReferralBonus(tx, p.tenantId, p.clientId, p.collectorId ?? null).catch(() => {});

    if (reactivated && !macNoRouter) {
      await enqueue(tx, p.tenantId, "net.enable", { clientId: p.clientId, reason: "recharge_reactivated" });
      await enqueue(tx, p.tenantId, "notify.sms", { template: "payment_received", clientId: p.clientId, paymentId: pay!.id });
    }
    await appendActivity(tx, p.tenantId, {
      actorId: p.collectorId ?? null,
      action: "payment.recharged",
      entity: "client",
      entityId: p.clientId,
      diff: { paymentId: pay!.id, amountPaisa: p.amountPaisa, newExpiresOn, fromStatus: client.status, toStatus: newStatus },
    });

    const result: CollectV2Result = {
      paymentId: pay!.id,
      paidPriorDuePaisa: 0,
      paidCurrentBillPaisa: p.amountPaisa,
      remainingDuePaisa: Number(client.due_paisa),
      finalAdvancePaisa: Number(client.advance_paisa),
      monthsExtended: 1,
      newExpiresOn,
      reactivated,
    };
    await tx`
      INSERT INTO idempotency_keys (tenant_id, key, response)
      VALUES (${p.tenantId}, ${p.idempotencyKey}, ${tx.json(result as unknown as never)})
      ON CONFLICT DO NOTHING`;
    return result;
  }

  const settled = allocatePaymentWithMode({
    amountPaisa: p.amountPaisa,
    dueMode,
    priorDuePaisa,
    currentMonthBillPaisa,
    monthlyBillPaisa,
    existingAdvancePaisa: Number(client.advance_paisa),
  });

  // Update invoices
  if (currentInvoice && settled.paidCurrentBillPaisa > 0) {
    const payCur = Math.min(Number(currentInvoice.due_paisa), settled.paidCurrentBillPaisa + (p.discountPaisa ?? 0));
    await tx`
      UPDATE invoices
      SET due_paisa = GREATEST(0, due_paisa - ${payCur}),
          status = CASE WHEN due_paisa - ${payCur} <= 0 THEN 'paid' ELSE 'partial' END
      WHERE id = ${currentInvoice.id}`;
  }

  let remPriorPay = settled.paidPriorDuePaisa;
  for (const inv of priorInvoices) {
    if (remPriorPay <= 0) break;
    const take = Math.min(remPriorPay, Number(inv.due_paisa));
    await tx`
      UPDATE invoices
      SET due_paisa = due_paisa - ${take},
          status = CASE WHEN due_paisa - ${take} = 0 THEN 'paid' ELSE 'partial' END
      WHERE id = ${inv.id}`;
    remPriorPay -= take;
  }

  const monthsExtended = settled.monthsExtendedFromBill + settled.monthsExtendedFromAdvance;
  const newExpiresOn =
    monthsExtended > 0
      ? client.billing_system === "date_to_date"
        ? computeDateToDateRenewal(p.paymentDate, client.expires_on, monthsExtended)
        : computeFixedDateRenewal(client.bill_day, p.paymentDate, client.expires_on, monthsExtended)
      : client.expires_on;

  const remainingDuePaisa = settled.remainingPriorDuePaisa + settled.remainingCurrentBillPaisa;
  const reactivated = client.status === "expired" && !client.is_blocked && (monthsExtended > 0 || remainingDuePaisa === 0);
  const newStatus = reactivated ? "active" : client.status === "due" && remainingDuePaisa === 0 ? "active" : client.status;
  const nextCyclePromiseDays =
    monthsExtended > 0 ? await resolveOwnerPromiseDays(tx, p.tenantId, client.reseller_id, client.sub_reseller_id) : null;
  const macNoRouter = await isClientMacNoMikrotik(tx, p.tenantId, client);

  let recvName: string | null = null;
  let recvRole: string | null = null;
  let recvPanel: string | null = null;
  if (p.collectorId) {
    const [u] = await tx<{ name: string; role: string }[]>`
      SELECT name, role FROM users WHERE id = ${p.collectorId}`;
    if (u) {
      recvName = u.name;
      recvRole = u.role;
      recvPanel = u.role === "reseller" || u.role === "sub_reseller" ? "reseller" : "merchant";
    }
  }

  const [pay] = await tx<{ id: string }[]>`
    INSERT INTO payments (
      tenant_id, client_id, amount_paisa, method, channel, receiving_number, trx_id,
      collector_id, received_by_name, received_by_role, received_by_panel, discount_paisa, received_at
    )
    VALUES (
      ${p.tenantId}, ${p.clientId}, ${p.amountPaisa}, ${p.method}, ${p.channel ?? "manual"},
      ${p.receivingNumber ?? null}, ${p.trxId ?? null}, ${p.collectorId ?? null},
      ${recvName}, ${recvRole}, ${recvPanel}, ${p.discountPaisa ?? 0}, now()
    )
    RETURNING id`;

  await tx`
    UPDATE clients
    SET due_paisa = ${remainingDuePaisa},
        advance_paisa = ${settled.finalAdvancePaisa},
        expires_on = ${newExpiresOn},
        grace_days = COALESCE(${nextCyclePromiseDays}, grace_days),
        status = ${newStatus},
        version = version + 1
    WHERE id = ${p.clientId}`;

  // skip line toggle on MAC-without-MikroTik clients
  void macNoRouter;

  if ((p.discountPaisa ?? 0) > 0) {
    await tx`
      INSERT INTO client_discounts (tenant_id, client_id, discount_type, amount_paisa, given_by)
      VALUES (${p.tenantId}, ${p.clientId}, ${p.discountType ?? "this_month"}, ${p.discountPaisa!}, ${p.collectorId ?? null})`;
  }

  if (reactivated) {
    await enqueue(tx, p.tenantId, "net.enable", { clientId: p.clientId, reason: "payment_reactivated" });
    await enqueue(tx, p.tenantId, "notify.sms", { template: "payment_received", clientId: p.clientId, paymentId: pay!.id });
  }

  await appendActivity(tx, p.tenantId, {
    actorId: p.collectorId ?? null,
    action: "payment.collected",
    entity: "client",
    entityId: p.clientId,
    diff: {
      paymentId: pay!.id,
      amountPaisa: p.amountPaisa,
      priorDuePaisa: settled.paidPriorDuePaisa,
      advancePaisa: Math.max(0, p.amountPaisa - settled.paidPriorDuePaisa - settled.paidCurrentBillPaisa),
      dueMode,
      fromDue: Number(client.due_paisa),
      toDue: remainingDuePaisa,
      fromStatus: client.status,
      toStatus: newStatus,
    },
  });

  const result: CollectV2Result = {
    paymentId: pay!.id,
    paidPriorDuePaisa: settled.paidPriorDuePaisa,
    paidCurrentBillPaisa: settled.paidCurrentBillPaisa,
    remainingDuePaisa,
    finalAdvancePaisa: settled.finalAdvancePaisa,
    monthsExtended,
    newExpiresOn,
    reactivated,
  };

  await tx`
    INSERT INTO idempotency_keys (tenant_id, key, response)
    VALUES (${p.tenantId}, ${p.idempotencyKey}, ${tx.json(result as unknown as never)})
    ON CONFLICT DO NOTHING`;

  return result;
}

/**
 * Module 8.4: Billing-cycle change (e.g. 20th -> 1st) with pro-rata gap charge and optional Merchant waiver.
 */
export async function changeClientBillingCycle(
  tx: Tx,
  input: {
    tenantId: string;
    actorId: string;
    clientId: string;
    newBillDay: number;
    today: DateStr;
    waiveGapCharge: boolean;
  },
) {
  const [client] = await tx<{ id: string; bill_day: number; price_paisa: string; discount_paisa: string }[]>`
    SELECT c.id, c.bill_day, p.price_paisa, c.discount_paisa
    FROM clients c JOIN packages p ON p.id = c.package_id
    WHERE c.id = ${input.clientId} AND c.tenant_id = ${input.tenantId} AND c.deleted_at IS NULL FOR UPDATE`;
  if (!client) throw new Error("client not found");

  const { y, m } = parseDate(input.today);
  const monthlyPrice = Math.max(0, Number(client.price_paisa) - Number(client.discount_paisa));
  const gap = computeCycleChangeGap(monthlyPrice, client.bill_day, input.newBillDay, y, m, input.waiveGapCharge);

  await tx`
    UPDATE clients
    SET bill_day = ${input.newBillDay},
        due_paisa = due_paisa + ${gap.gapChargePaisa},
        version = version + 1
    WHERE id = ${input.clientId}`;

  await appendActivity(tx, input.tenantId, {
    actorId: input.actorId,
    action: "client.cycle_changed",
    entity: "client",
    entityId: input.clientId,
    diff: { fromBillDay: client.bill_day, toBillDay: input.newBillDay, ...gap },
  });

  return gap;
}

/**
 * Module 8.1 (4): Pro-rata first bill when a client joins mid-month.
 */
export async function createProRataFirstInvoice(
  tx: Tx,
  tenantId: string,
  clientId: string,
  monthlyPricePaisa: number,
  joinDate: DateStr,
  billDay: number,
) {
  const pr = computeProRataFirstBill(monthlyPricePaisa, joinDate, billDay);
  if (pr.amountPaisa <= 0) return pr;

  const ym = joinDate.slice(0, 7).replace("-", "");
  const [cnt] = await tx<{ value: string }[]>`
    INSERT INTO counters (tenant_id, name, value) VALUES (${tenantId}, ${`invoice_${ym}`}, 1)
    ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1 RETURNING value`;
  const no = `INV-${ym}-${String(Number(cnt!.value)).padStart(5, "0")}`;

  await tx`
    INSERT INTO invoices (tenant_id, client_id, invoice_no, period, total_paisa, due_paisa, status)
    VALUES (${tenantId}, ${clientId}, ${no}, ${joinDate}, ${pr.amountPaisa}, ${pr.amountPaisa}, 'open')
    ON CONFLICT (client_id, period) DO NOTHING`;

  await tx`
    UPDATE clients
    SET due_paisa = due_paisa + ${pr.amountPaisa},
        expires_on = ${pr.nextBillDate},
        version = version + 1
    WHERE id = ${clientId}`;

  return pr;
}

/**
 * Module 8.3 & 10: Daily 11:59 auto-expire job.
 * - Free clients: exempt from everything.
 * - VIP clients: Due accrues, NEVER auto-disconnected.
 * - No-Expire clients: never expire.
 * - Due-run clients: stay active until due_run_until.
 * - Blocked / Inactive clients: untouched.
 */
/**
 * Module 8.3 & Part 3 Promise Days & Part 11 MAC rule:
 * - Free clients: exempt from everything.
 * - VIP clients: Due accrues, NEVER auto-disconnected.
 * - No-Expire / Blocked / Inactive clients: untouched.
 * - MAC clients without MikroTik: line is NEVER disabled; billing status transitions to 'due' after expires_on.
 * - Normal PPPoE clients: line goes off at 11:59 AM on expires_on + grace_days (Promise Days 0-5 snapshot).
 */
export async function runAutoExpire1159(tx: Tx, tenantId: string, today: DateStr): Promise<number> {
  // MAC-without-MikroTik: status -> 'due' on expiry pass, NEVER 'expired' and NEVER net.disable
  await tx`
    UPDATE clients c
    SET status = 'due', version = c.version + 1
    FROM (
      SELECT c2.id
      FROM clients c2
      LEFT JOIN reseller_profiles rp ON rp.user_id = COALESCE(c2.sub_reseller_id, c2.reseller_id) AND rp.tenant_id = c2.tenant_id
      WHERE c2.tenant_id = ${tenantId}
        AND c2.deleted_at IS NULL
        AND c2.approval_status = 'approved'
        AND c2.client_type = 'regular'
        AND c2.status = 'active'
        AND c2.due_paisa > 0
        AND c2.expires_on IS NOT NULL
        AND c2.expires_on < ${today}::date
        AND (
          (COALESCE(c2.is_mac_user, false) AND c2.router_id IS NULL)
          OR (COALESCE(rp.is_mac_partner, false) AND NOT COALESCE(rp.has_own_mikrotik, false))
        )
    ) m
    WHERE c.id = m.id`;

  const rows = await tx<{ id: string; status: string }[]>`
    UPDATE clients c
    SET status = 'expired', version = c.version + 1
    WHERE c.tenant_id = ${tenantId}
      AND c.deleted_at IS NULL
      AND c.is_blocked = false
      AND c.is_inactive = false
      AND c.no_expire = false
      AND c.approval_status = 'approved'
      AND c.client_type = 'regular'
      AND c.status IN ('active', 'due')
      AND c.due_paisa > 0
      AND c.expires_on IS NOT NULL
      AND (c.expires_on + COALESCE(c.grace_days, 0)) <= ${today}::date
      AND (c.due_run_until IS NULL OR c.due_run_until < ${today}::date)
      AND NOT (COALESCE(c.is_mac_user, false) AND c.router_id IS NULL)
      AND NOT EXISTS (
        SELECT 1 FROM reseller_profiles rp
        WHERE rp.tenant_id = c.tenant_id
          AND rp.user_id = COALESCE(c.sub_reseller_id, c.reseller_id)
          AND rp.is_mac_partner = true AND rp.has_own_mikrotik = false
      )
    RETURNING c.id, c.status`;

  for (const r of rows) {
    await enqueue(tx, tenantId, "net.disable", { clientId: r.id, reason: "auto_expire_1159" });
    await enqueue(tx, tenantId, "notify.sms", { template: "expire_notice", clientId: r.id });
  }
  if (rows.length > 0) {
    await appendActivity(tx, tenantId, {
      action: "billing.auto_expire_1159",
      entity: "billing",
      entityId: today,
      diff: { count: rows.length },
    });
  }
  return rows.length;
}

export async function applyClientAdvance(
  tx: Tx,
  opts: {
    tenantId: string;
    actorId: string;
    clientId: string;
    target: "bill" | "due";
    amountPaisa: number;
    today: DateStr;
  },
) {
  if (!Number.isInteger(opts.amountPaisa) || opts.amountPaisa <= 0) {
    throw new Error("amount must be positive");
  }
  const [cl] = await tx<{
    id: string;
    status: string;
    is_blocked: boolean;
    bill_day: number;
    advance_paisa: string;
    due_paisa: string;
    discount_paisa: string;
    expires_on: string | null;
    price_paisa: string;
  }[]>`
    SELECT c.id, c.status, c.is_blocked, c.bill_day, c.advance_paisa, c.due_paisa,
           c.discount_paisa, to_char(c.expires_on, 'YYYY-MM-DD') AS expires_on, p.price_paisa
    FROM clients c
    JOIN packages p ON p.id = c.package_id
    WHERE c.id = ${opts.clientId} AND c.tenant_id = ${opts.tenantId} AND c.deleted_at IS NULL
    FOR UPDATE`;
  if (!cl) throw new Error("client not found");

  const advBefore = Number(cl.advance_paisa);
  if (opts.amountPaisa > advBefore) {
    throw new Error("amount exceeds available advance");
  }

  const [u] = await tx<{ name: string; role: string }[]>`
    SELECT name, role FROM users WHERE id = ${opts.actorId}`;
  const recvName = u?.name ?? null;
  const recvRole = u?.role ?? null;
  const recvPanel = u?.role === "reseller" || u?.role === "sub_reseller" ? "reseller" : "merchant";

  if (opts.target === "due") {
    const dueBefore = Number(cl.due_paisa);
    const applied = Math.min(opts.amountPaisa, dueBefore);
    const newAdv = advBefore - applied;
    const newDue = dueBefore - applied;

    await tx`
      UPDATE clients
      SET advance_paisa = ${newAdv}, due_paisa = ${newDue}, version = version + 1
      WHERE id = ${opts.clientId}`;

    const [pay] = await tx<{ id: string }[]>`
      INSERT INTO payments (
        tenant_id, client_id, amount_paisa, method, channel, collector_id,
        received_by_name, received_by_role, received_by_panel, received_at, from_advance
      )
      VALUES (
        ${opts.tenantId}, ${opts.clientId}, ${applied}, 'other', 'manual', ${opts.actorId},
        ${recvName}, ${recvRole}, ${recvPanel}, now(), true
      )
      RETURNING id`;

    await appendActivity(tx, opts.tenantId, {
      actorId: opts.actorId,
      action: "payment.advance_applied",
      entity: "client",
      entityId: opts.clientId,
      diff: { paymentId: pay!.id, payDuePaisa: applied, target: "due", appliedPaisa: applied, fromAdvance: advBefore, toAdvance: newAdv, fromDue: dueBefore, toDue: newDue },
    });

    return {
      target: "due" as const,
      appliedPaisa: applied,
      monthsExtended: 0,
      newExpiresOn: cl.expires_on,
      reactivated: false,
      advancePaisa: newAdv,
      duePaisa: newDue,
    };
  }

  // target === "bill": full month extends +1 month and reactivates; partial (< monthly bill) MUST NOT recharge
  const monthlyBillPaisa = Math.max(0, Number(cl.price_paisa) - Number(cl.discount_paisa));
  if (monthlyBillPaisa > 0 && opts.amountPaisa < monthlyBillPaisa) {
    throw new Error(`Advance stays in Advance until a full monthly bill (${Math.round(monthlyBillPaisa / 100)} Taka) accumulates`);
  }
  const fullMonthCovered = true;
  const applied = monthlyBillPaisa > 0 ? Math.floor(opts.amountPaisa / monthlyBillPaisa) * monthlyBillPaisa : opts.amountPaisa;
  const monthsExtended = monthlyBillPaisa > 0 ? Math.floor(opts.amountPaisa / monthlyBillPaisa) : 1;
  const newAdv = advBefore - applied;
  const newExpiresOn = computeFixedDateRenewal(cl.bill_day, opts.today, cl.expires_on, monthsExtended);
  const reactivated = cl.status === "expired" && !cl.is_blocked;
  const newStatus = reactivated ? "active" : cl.status;

  await tx`
    UPDATE clients
    SET advance_paisa = ${newAdv},
        expires_on = ${newExpiresOn},
        status = ${newStatus},
        version = version + 1
    WHERE id = ${opts.clientId}`;

  await tx`
    INSERT INTO payments (
      tenant_id, client_id, amount_paisa, method, channel, collector_id,
      received_by_name, received_by_role, received_by_panel, received_at, from_advance
    )
    VALUES (
      ${opts.tenantId}, ${opts.clientId}, ${applied}, 'other', 'manual', ${opts.actorId},
      ${recvName}, ${recvRole}, ${recvPanel}, now(), true
    )`;

  if (reactivated) {
    await enqueue(tx, opts.tenantId, "net.enable", { clientId: opts.clientId, reason: "advance_bill_reactivated" });
  }
  await appendActivity(tx, opts.tenantId, {
    actorId: opts.actorId,
    action: "payment.advance_applied",
    entity: "client",
    entityId: opts.clientId,
    diff: { target: "bill", appliedPaisa: applied, monthsExtended, newExpiresOn, fromAdvance: advBefore, toAdvance: newAdv },
  });

  return {
    target: "bill" as const,
    appliedPaisa: applied,
    monthsExtended,
    newExpiresOn,
    reactivated,
    advancePaisa: newAdv,
    duePaisa: Number(cl.due_paisa),
  };
}

export async function depositClientAdvance(
  tx: Tx,
  opts: {
    tenantId: string;
    actorId: string;
    clientId: string;
    amountPaisa: number;
    method: PaymentMethodV2;
    trxId?: string | null;
    autoRechargeWhenFull?: boolean;
    today: DateStr;
  },
) {
  if (!Number.isInteger(opts.amountPaisa) || opts.amountPaisa <= 0) {
    throw new RangeError("amount must be positive");
  }
  const [cl] = await tx<{
    id: string;
    status: string;
    is_blocked: boolean;
    billing_system: string;
    bill_day: number;
    advance_paisa: string;
    due_paisa: string;
    discount_paisa: string;
    expires_on: string | null;
    price_paisa: string;
    reseller_id: string | null;
    sub_reseller_id: string | null;
    router_id: string | null;
    is_mac_user: boolean;
  }[]>`
    SELECT c.id, c.status, c.is_blocked, COALESCE(c.billing_system, 'fixed_date') AS billing_system,
           c.bill_day, c.advance_paisa, c.due_paisa, c.discount_paisa,
           to_char(c.expires_on, 'YYYY-MM-DD') AS expires_on, p.price_paisa,
           c.reseller_id, c.sub_reseller_id, c.router_id, COALESCE(c.is_mac_user, false) AS is_mac_user
    FROM clients c
    JOIN packages p ON p.id = c.package_id
    WHERE c.id = ${opts.clientId} AND c.tenant_id = ${opts.tenantId} AND c.deleted_at IS NULL
    FOR UPDATE`;
  if (!cl) throw new Error("client not found");

  const [u] = await tx<{ name: string; role: string }[]>`
    SELECT name, role FROM users WHERE id = ${opts.actorId}`;
  const recvName = u?.name ?? null;
  const recvRole = u?.role ?? null;
  const recvPanel = u && (u.role === "reseller" || u.role === "sub_reseller" || u.role === "retailer") ? "reseller" : "merchant";

  const [pay] = await tx<{ id: string }[]>`
    INSERT INTO payments (
      tenant_id, client_id, amount_paisa, method, channel, trx_id, collector_id,
      received_by_name, received_by_role, received_by_panel, received_at
    )
    VALUES (
      ${opts.tenantId}, ${opts.clientId}, ${opts.amountPaisa}, ${opts.method}, 'manual',
      ${opts.trxId ?? null}, ${opts.actorId}, ${recvName}, ${recvRole}, ${recvPanel}, now()
    )
    RETURNING id`;

  const monthlyBillPaisa = Math.max(0, Number(cl.price_paisa) - Number(cl.discount_paisa));
  const poolPaisa = Number(cl.advance_paisa) + opts.amountPaisa;
  const thisMonth = opts.today.slice(0, 7);
  const [alreadyThisMonth] = await tx<{ id: string }[]>`
    SELECT id FROM payments
    WHERE tenant_id = ${opts.tenantId} AND client_id = ${opts.clientId}
      AND billing_month = ${thisMonth} AND COALESCE(is_reversed, false) = false
    LIMIT 1`;

  let finalAdvancePaisa = poolPaisa;
  let monthsExtended = 0;
  let newExpiresOn = cl.expires_on;
  let reactivated = false;
  let newStatus = cl.status;

  // Never recharges until a full monthly bill accumulates (poolPaisa >= monthlyBillPaisa)
  if (opts.autoRechargeWhenFull && !alreadyThisMonth && monthlyBillPaisa > 0 && poolPaisa >= monthlyBillPaisa) {
    monthsExtended = Math.floor(poolPaisa / monthlyBillPaisa);
    finalAdvancePaisa = poolPaisa % monthlyBillPaisa;
    newExpiresOn =
      cl.billing_system === "date_to_date"
        ? computeDateToDateRenewal(opts.today, cl.expires_on, monthsExtended)
        : computeFixedDateRenewal(cl.bill_day, opts.today, cl.expires_on, monthsExtended);
    reactivated = cl.status === "expired" && !cl.is_blocked;
    if (reactivated) newStatus = "active";
  }

  await tx`
    UPDATE clients
    SET advance_paisa = ${finalAdvancePaisa},
        expires_on = ${newExpiresOn},
        status = ${newStatus},
        version = version + 1
    WHERE id = ${opts.clientId}`;

  if (reactivated && !(await isClientMacNoMikrotik(tx, opts.tenantId, cl))) {
    await enqueue(tx, opts.tenantId, "net.enable", { clientId: opts.clientId, reason: "advance_accumulated_reactivated" });
  }

  await appendActivity(tx, opts.tenantId, {
    actorId: opts.actorId,
    action: monthsExtended > 0 ? "payment.advance_auto_recharged" : "payment.advance_deposited",
    entity: "client",
    entityId: opts.clientId,
    diff: {
      paymentId: pay!.id,
      depositedPaisa: opts.amountPaisa,
      finalAdvancePaisa,
      monthsExtended,
      newExpiresOn,
      reactivated,
    },
  });

  const coverage = calculateAdvanceCoverage(finalAdvancePaisa, monthlyBillPaisa);
  return {
    paymentId: pay!.id,
    depositedPaisa: opts.amountPaisa,
    monthlyBillPaisa,
    finalAdvancePaisa,
    monthsExtended,
    newExpiresOn,
    reactivated,
    coverage,
  };
}

export interface RechargeClientInput {
  tenantId: string;
  clientId: string;
  collectorId: string;
  billingMonth: string;
  monthsCount?: number;
  paymentMethodUi: "cash" | "bkash_personal" | "nagad_personal" | "gateway" | "pay_system";
  paidAmountPaisa: number;
  advanceExtraPaisa?: number;
  payDuePaisa?: number;
  couponCode?: string | null;
  voucherCode?: string | null;
  voucherDoor?: "client_app" | "portal" | "website" | "office";
  manualDiscountPaisa?: number;
  manualDiscountReason?: string | null;
  trxId?: string | null;
  senderNumber?: string | null;
  receivingNumber?: string | null;
  note?: string | null;
  promiseDate?: DateStr | null;
  sendSms?: boolean;
  requireReferences?: boolean;
  paymentDate: DateStr;
  idempotencyKey: string;
  isTest?: boolean;
}

function lastDayOfMonth(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  if (!y || !m) return `${ym}-28`;
  const d = new Date(Date.UTC(y, m, 0));
  return d.toISOString().slice(0, 10);
}

function makeReceiptNo(paymentDate: string, paymentId: string): string {
  const ymd = paymentDate.replace(/-/g, "").slice(0, 8);
  const tail = paymentId.replace(/-/g, "").slice(0, 6).toUpperCase();
  return `RCP-${ymd}-${tail}`;
}

export async function rechargeClientV2(tx: Tx, p: RechargeClientInput) {
  const [dup] = await tx<{ response: unknown }[]>`
    SELECT response FROM idempotency_keys
    WHERE tenant_id = ${p.tenantId} AND key = ${p.idempotencyKey}`;
  if (dup) return dup.response;

  const [cl] = await tx<{
    id: string;
    bill_day: number;
    billing_system: string;
    status: string;
    client_type: string;
    is_blocked: boolean;
    is_mac_user: boolean;
    router_id: string | null;
    reseller_id: string | null;
    sub_reseller_id: string | null;
    due_paisa: string;
    advance_paisa: string;
    discount_paisa: string;
    expires_on: DateStr | null;
    price_paisa: string;
  }[]>`
    SELECT c.id, c.bill_day, COALESCE(c.billing_system, 'fixed_date') AS billing_system,
           c.status, c.client_type, c.is_blocked, COALESCE(c.is_mac_user, false) AS is_mac_user,
           c.router_id, c.reseller_id, c.sub_reseller_id,
           c.due_paisa, c.advance_paisa, c.discount_paisa,
           to_char(c.expires_on, 'YYYY-MM-DD') AS expires_on,
           pk.price_paisa
    FROM clients c JOIN packages pk ON pk.id = c.package_id
    WHERE c.id = ${p.clientId} AND c.tenant_id = ${p.tenantId} AND c.deleted_at IS NULL
    FOR UPDATE OF c`;
  if (!cl) throw new Error("client not found");
  if (cl.is_blocked) {
    throw new Error("Client is Blocked/Locked — Merchant must unblock before recharging");
  }

  const [tConf] = await tx<{ partial_due_cap_paisa: string }[]>`
    SELECT partial_due_cap_paisa FROM tenants WHERE id = ${p.tenantId}`;
  const partialDueCap = Number(tConf?.partial_due_cap_paisa ?? 20000);

  const monthlyBill = Math.max(0, Number(cl.price_paisa) - Number(cl.discount_paisa));

  let couponDiscount = 0;
  let appliedCoupon: string | null = null;
  let appliedVoucherId: string | null = null;
  if (p.couponCode && p.couponCode.trim()) {
    const [cpn] = await tx<{ code: string; discount_paisa: string; min_bill_paisa: string }[]>`
      SELECT code::text, discount_paisa, min_bill_paisa
      FROM coupons
      WHERE tenant_id = ${p.tenantId} AND code = ${p.couponCode.trim()} AND active = true
        AND (expires_at IS NULL OR expires_at >= (now() AT TIME ZONE 'Asia/Dhaka')::date)
      LIMIT 1`;
    if (!cpn) throw new Error("Invalid or expired coupon code");
    if (monthlyBill < Number(cpn.min_bill_paisa)) throw new Error("Bill does not meet coupon minimum");
    if (Number(cpn.discount_paisa) > monthlyBill) {
      throw new RangeError("Coupon discount cannot exceed the monthly bill");
    }
    couponDiscount = Number(cpn.discount_paisa);
    appliedCoupon = cpn.code;
  } else if (p.voucherCode && p.voucherCode.trim()) {
    const vRes = await redeemOfferVoucher(tx, {
      tenantId: p.tenantId,
      clientId: p.clientId,
      code: p.voucherCode.trim(),
      billPaisa: monthlyBill,
      door: p.voucherDoor ?? "office",
      commitRedeem: true,
    });
    if (!vRes.ok) throw new Error(vRes.error);
    couponDiscount = vRes.discountPaisa;
    appliedCoupon = p.voucherCode.trim().toUpperCase();
    appliedVoucherId = vRes.voucherId;
  }

  const monthsCount = Math.max(1, Math.min(12, Math.trunc(p.monthsCount ?? 1)));
  if (p.requireReferences && p.paymentMethodUi !== "cash") {
    if (!p.trxId || !p.trxId.trim()) {
      throw new Error("Transaction ID is required for this payment method");
    }
    if (!p.senderNumber || !p.senderNumber.trim()) {
      throw new Error("Sender number is required for this payment method");
    }
  }
  if ((p.manualDiscountPaisa ?? 0) > 0 && !(p.manualDiscountReason ?? "").trim()) {
    throw new Error("Manual discount reason is required");
  }

  // Point 20 & §6.1: Coupon/Discount once, then VAT = (Bill - Discount) * vat_percent when VAT enabled (> 0)
  const totalBillForMonths = monthlyBill * monthsCount;
  if ((p.manualDiscountPaisa ?? 0) > totalBillForMonths) {
    throw new RangeError("Discount cannot exceed the bill");
  }
  const discountPaisa = couponDiscount > 0 ? couponDiscount : (p.manualDiscountPaisa ?? 0);
  const subtotalAfterDiscount = Math.max(0, totalBillForMonths - discountPaisa);
  const [mpVat] = await tx<{ vat_enabled: boolean; vat_percent: string }[]>`
    SELECT COALESCE(vat_enabled, false) AS vat_enabled, COALESCE(vat_percent, 0)::text AS vat_percent
    FROM merchant_profiles WHERE tenant_id = ${p.tenantId} LIMIT 1`;
  const vatPercent = mpVat?.vat_enabled && Number(mpVat.vat_percent ?? 0) > 0 ? Number(mpVat.vat_percent) : 0;
  const vatPaisa = vatPercent > 0 ? Math.round((subtotalAfterDiscount * vatPercent) / 100) : 0;
  const payablePaisa = subtotalAfterDiscount + vatPaisa;

  const [prevSameMonth] = await tx<{ id: string }[]>`
    SELECT id FROM payments
    WHERE tenant_id = ${p.tenantId}
      AND client_id = ${p.clientId}
      AND billing_month = ${p.billingMonth}
      AND COALESCE(is_reversed, false) = false
    LIMIT 1`;
  const monthEnd = lastDayOfMonth(p.billingMonth);
  const coveredByExpiry =
    Number(cl.due_paisa) === 0 &&
    cl.status === "active" &&
    cl.expires_on !== null &&
    cl.expires_on > monthEnd;
  const totalIncomingWithAdv =
    p.paidAmountPaisa + Math.max(0, p.advanceExtraPaisa ?? 0) + Number(cl.advance_paisa);
  const isAlreadyPaidMonth =
    Boolean(prevSameMonth) ||
    (coveredByExpiry && totalIncomingWithAdv <= payablePaisa);

  const dbMethod: PaymentMethodV2 =
    p.paymentMethodUi === "bkash_personal"
      ? "bkash"
      : p.paymentMethodUi === "nagad_personal"
        ? "nagad"
        : p.paymentMethodUi === "gateway"
          ? "gateway"
          : p.paymentMethodUi === "pay_system"
            ? "bkash"
            : "cash";
  const dbChannel =
    p.paymentMethodUi === "gateway"
      ? "gateway"
      : p.paymentMethodUi === "pay_system"
        ? "pay_system"
        : "manual";

  const [u] = await tx<{ name: string; role: string }[]>`SELECT name, role FROM users WHERE id = ${p.collectorId}`;
  const recvName = u?.name ?? null;
  const recvRole = u?.role ?? null;
  const recvPanel = u && (u.role === "reseller" || u.role === "sub_reseller" || u.role === "retailer") ? "reseller" : "merchant";

  // Rule 6: Recharging an already-paid month (with monthsCount === 1) ALWAYS goes to Advance (never re-extends expires_on)
  if (isAlreadyPaidMonth && monthsCount === 1) {
    const payDuePaisa = Math.max(0, Math.min(Number(cl.due_paisa), p.payDuePaisa ?? 0));
    const advExtra = Math.max(0, p.advanceExtraPaisa ?? 0);
    const addedToAdvance = Math.max(0, p.paidAmountPaisa) + advExtra;
    if (addedToAdvance + payDuePaisa <= 0) {
      throw new Error("payment amount must be positive");
    }
    const finalAdvance = Number(cl.advance_paisa) + addedToAdvance;
    const newDue = Math.max(0, Number(cl.due_paisa) - payDuePaisa);
    const totalCashCollected = addedToAdvance + payDuePaisa;

    const [pay] = await tx<{ id: string }[]>`
      INSERT INTO payments (
        tenant_id, client_id, amount_paisa, vat_percent, vat_paisa, method, channel,
        receiving_number, sender_number, trx_id,
        collector_id, received_by_name, received_by_role, received_by_panel, discount_paisa,
        manual_discount_reason, note, payment_date, months_count,
        coupon_code, billing_month, is_test, received_at
      )
      VALUES (
        ${p.tenantId}, ${p.clientId}, ${totalCashCollected}, 0, 0, ${dbMethod}, ${dbChannel},
        ${p.receivingNumber ?? null}, ${p.senderNumber?.trim() || null}, ${p.trxId?.trim() || null}, ${p.collectorId},
        ${recvName}, ${recvRole}, ${recvPanel}, 0,
        ${null}, ${p.note?.trim() || null}, ${p.paymentDate}::date, 1,
        NULL, ${p.billingMonth}, ${p.isTest ?? false}, now()
      )
      RETURNING id`;
    const receiptNo = makeReceiptNo(p.paymentDate, pay!.id);
    await tx`UPDATE payments SET receipt_no = ${receiptNo} WHERE id = ${pay!.id}`;

    await tx`
      UPDATE clients
      SET due_paisa = ${newDue},
          advance_paisa = ${finalAdvance},
          version = version + 1
      WHERE id = ${p.clientId}`;

    await appendActivity(tx, p.tenantId, {
      actorId: p.collectorId,
      action: "payment.second_recharge_to_advance",
      entity: "client",
      entityId: p.clientId,
      diff: {
        paymentId: pay!.id,
        receiptNo,
        billingMonth: p.billingMonth,
        paymentDate: p.paymentDate,
        addedToAdvancePaisa: addedToAdvance,
        finalAdvancePaisa: finalAdvance,
        payDuePaisa,
        newDuePaisa: newDue,
      },
    });

    const result = {
      paymentId: pay!.id,
      receiptNo,
      billingMonth: p.billingMonth,
      monthsCount: 1,
      paymentDate: p.paymentDate,
      method: p.paymentMethodUi,
      receivedByName: recvName,
      monthlyBillPaisa: monthlyBill,
      discountPaisa: 0,
      subtotalAfterDiscountPaisa: monthlyBill,
      vatPercent: 0,
      vatPaisa: 0,
      couponCode: null,
      payablePaisa: 0,
      totalCollectedPaisa: totalCashCollected,
      overpaymentPaisa: addedToAdvance,
      partialDueAddedPaisa: 0,
      newDuePaisa: newDue,
      advanceMonthsAdded: 0,
      finalAdvancePaisa: finalAdvance,
      monthsExtended: 0,
      newExpiresOn: cl.expires_on,
      reactivated: false,
      secondRechargeToAdvance: true,
      alreadyPaidToAdvance: true,
      advanceCoverage: calculateAdvanceCoverage(finalAdvance, monthlyBill),
    };
    await tx`
      INSERT INTO idempotency_keys (tenant_id, key, response)
      VALUES (${p.tenantId}, ${p.idempotencyKey}, ${tx.json(result as unknown as never)})
      ON CONFLICT DO NOTHING`;
    return result;
  }

  const existingAdv = Number(cl.advance_paisa);
  const dueOnlyPayment = p.paidAmountPaisa === 0 && (p.payDuePaisa ?? 0) > 0 && (p.advanceExtraPaisa ?? 0) === 0;

  let partialDueAdded = 0;
  let advUsedForBill = 0;
  let overpaymentPaisa = 0;
  let advanceInput = 0;
  let advanceMonths = 0;
  let finalAdvance = existingAdv;
  let totalMonthsExtended = 0;
  let newExpiresOn = cl.expires_on;

  const payDuePaisa = Math.max(0, Math.min(Number(cl.due_paisa), p.payDuePaisa ?? 0));

  if (!dueOnlyPayment) {
    advUsedForBill = p.paidAmountPaisa < payablePaisa ? Math.min(existingAdv, payablePaisa - p.paidAmountPaisa) : 0;
    const coveredForMonths = p.paidAmountPaisa + advUsedForBill;
    partialDueAdded = monthsCount === 1 ? Math.max(0, payablePaisa - coveredForMonths) : 0;
    if (partialDueAdded > partialDueCap) {
      throw new Error(`Partial due (৳${Math.round(partialDueAdded / 100)}) exceeds tenant cap (৳${Math.round(partialDueCap / 100)})`);
    }
    if (monthsCount > 1 && coveredForMonths < payablePaisa) {
      throw new Error(`Multi-month recharge (${monthsCount} months) requires full payment of ৳${Math.round(payablePaisa / 100)}`);
    }

    overpaymentPaisa = Math.max(0, p.paidAmountPaisa - payablePaisa);
    advanceInput = overpaymentPaisa + Math.max(0, p.advanceExtraPaisa ?? 0);
    const totalAdvPool = Math.max(0, existingAdv - advUsedForBill) + advanceInput;
    advanceMonths = monthlyBill > 0 ? Math.floor(totalAdvPool / monthlyBill) : 0;
    finalAdvance = monthlyBill > 0 ? totalAdvPool % monthlyBill : totalAdvPool;
    totalMonthsExtended = monthsCount + advanceMonths;
    newExpiresOn =
      cl.billing_system === "date_to_date"
        ? computeDateToDateRenewal(p.paymentDate, cl.expires_on, totalMonthsExtended)
        : computeFixedDateRenewal(cl.bill_day, p.paymentDate, cl.expires_on, totalMonthsExtended);
  }
  const newDue = Math.max(0, Number(cl.due_paisa) - payDuePaisa) + partialDueAdded;

  const reactivated = !dueOnlyPayment && cl.status === "expired" && !cl.is_blocked;
  const newStatus = reactivated ? "active" : cl.status === "due" && newDue === 0 ? "active" : cl.status;
  const nextCyclePromiseDays = await resolveOwnerPromiseDays(tx, p.tenantId, cl.reseller_id, cl.sub_reseller_id);
  const macNoRouter = await isClientMacNoMikrotik(tx, p.tenantId, cl);

  const totalCashCollected = p.paidAmountPaisa + Math.max(0, p.advanceExtraPaisa ?? 0) + payDuePaisa;

  const [pay] = await tx<{ id: string }[]>`
    INSERT INTO payments (
      tenant_id, client_id, amount_paisa, vat_percent, vat_paisa, method, channel,
      receiving_number, sender_number, trx_id,
      collector_id, received_by_name, received_by_role, received_by_panel, discount_paisa,
      manual_discount_reason, note, payment_date, months_count,
      coupon_code, billing_month, is_test, received_at
    )
    VALUES (
      ${p.tenantId}, ${p.clientId}, ${totalCashCollected}, ${vatPercent}, ${vatPaisa}, ${dbMethod}, ${dbChannel},
      ${p.receivingNumber ?? null}, ${p.senderNumber?.trim() || null}, ${p.trxId?.trim() || null}, ${p.collectorId},
      ${recvName}, ${recvRole}, ${recvPanel}, ${discountPaisa},
      ${p.manualDiscountReason?.trim() || null}, ${p.note?.trim() || null}, ${p.paymentDate}::date, ${monthsCount},
      ${appliedCoupon}, ${p.billingMonth}, ${p.isTest ?? false}, now()
    )
    RETURNING id`;
  const receiptNo = makeReceiptNo(p.paymentDate, pay!.id);
  await tx`UPDATE payments SET receipt_no = ${receiptNo} WHERE id = ${pay!.id}`;

  if (vatPaisa > 0) {
    await tx`
      INSERT INTO vat_ledger (tenant_id, client_id, payment_id, bill_paisa, discount_paisa, vat_percent, vat_paisa, billing_month)
      VALUES (${p.tenantId}, ${p.clientId}, ${pay!.id}, ${totalBillForMonths}, ${discountPaisa}, ${vatPercent}, ${vatPaisa}, ${p.billingMonth})`;
  }

  await tx`
    UPDATE clients
    SET due_paisa = ${newDue},
        advance_paisa = ${finalAdvance},
        expires_on = ${newExpiresOn},
        grace_days = ${nextCyclePromiseDays},
        promise_until = COALESCE(${p.promiseDate ?? null}::date, promise_until),
        status = ${newStatus},
        version = version + 1
    WHERE id = ${p.clientId}`;

  if (discountPaisa > 0) {
    await tx`
      INSERT INTO client_discounts (tenant_id, client_id, discount_type, amount_paisa, given_by, reason)
      VALUES (${p.tenantId}, ${p.clientId}, 'this_month', ${discountPaisa}, ${p.collectorId}, ${appliedCoupon ? `coupon:${appliedCoupon}` : (p.manualDiscountReason?.trim() || 'recharge_discount')})`;
  }

  if (appliedVoucherId) {
    await tx`UPDATE offer_vouchers SET redeemed_payment_id = ${pay!.id} WHERE id = ${appliedVoucherId}`;
  }
  await checkAndCreditReferralBonus(tx, p.tenantId, p.clientId, p.collectorId).catch(() => {});

  if (reactivated && !macNoRouter) {
    await enqueue(tx, p.tenantId, "net.enable", { clientId: p.clientId, reason: "recharge_reactivated" });
  }
  if (p.sendSms !== false) {
    const [smsW] = await tx<{ balance_paisa: string }[]>`
      SELECT balance_paisa FROM sms_wallets WHERE tenant_id = ${p.tenantId} LIMIT 1`;
    if (Number(smsW?.balance_paisa ?? 0) > 0) {
      await enqueue(tx, p.tenantId, "notify.sms", { template: "payment_received", clientId: p.clientId, paymentId: pay!.id });
    }
  }

  await appendActivity(tx, p.tenantId, {
    actorId: p.collectorId,
    action: "payment.recharged",
    entity: "client",
    entityId: p.clientId,
    diff: {
      paymentId: pay!.id,
      receiptNo,
      billingMonth: p.billingMonth,
      monthsCount,
      paymentDate: p.paymentDate,
      payablePaisa,
      paidAmountPaisa: p.paidAmountPaisa,
      discountPaisa,
      manualDiscountReason: p.manualDiscountReason?.trim() || null,
      couponCode: appliedCoupon,
      partialDueAdded,
      payDuePaisa,
      advanceInput,
      monthsExtended: totalMonthsExtended,
      newDuePaisa: newDue,
      finalAdvancePaisa: finalAdvance,
      newExpiresOn,
    },
  });

  const result = {
    paymentId: pay!.id,
    receiptNo,
    billingMonth: p.billingMonth,
    monthsCount,
    paymentDate: p.paymentDate,
    method: p.paymentMethodUi,
    receivedByName: recvName,
    monthlyBillPaisa: monthlyBill,
    discountPaisa,
    subtotalAfterDiscountPaisa: subtotalAfterDiscount,
    vatPercent,
    vatPaisa,
    couponCode: appliedCoupon,
    payablePaisa,
    totalCollectedPaisa: totalCashCollected,
    partialDueAddedPaisa: partialDueAdded,
    newDuePaisa: newDue,
    advanceMonthsAdded: advanceMonths,
    finalAdvancePaisa: finalAdvance,
    monthsExtended: totalMonthsExtended,
    newExpiresOn,
    reactivated,
    secondRechargeToAdvance: false,
    alreadyPaidToAdvance: false,
    overpaymentPaisa,
    advanceCoverage: calculateAdvanceCoverage(finalAdvance, monthlyBill),
  };

  await tx`
    INSERT INTO idempotency_keys (tenant_id, key, response)
    VALUES (${p.tenantId}, ${p.idempotencyKey}, ${tx.json(result as unknown as never)})
    ON CONFLICT DO NOTHING`;

  return result;
}

function rollbackMonthDate(dateStr: string | null, months = 1): string | null {
  if (!dateStr) return null;
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateStr;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 - months, Number(m[3])));
  return d.toISOString().slice(0, 10);
}

/**
 * §6.2 Refund / Payment Reversal (never deletes original payment):
 * - Partial or full refund <= unrefunded amount, mandatory reason, collector Cash-in-Hand debit
 * - Current open month: full refund rolls back added validity (and expires if past); partial adds shortfall to Due
 * - Closed month: money/ledger only, no validity change
 */
export async function refundPaymentV2(
  tx: Tx,
  input: {
    tenantId: string;
    paymentId: string;
    actorId: string;
    amountPaisa: number;
    method: "cash" | "bkash" | "nagad" | "bank" | "gateway";
    reason: string;
    today?: DateStr;
  },
) {
  const today = input.today ?? dhakaToday();
  const [pay] = await tx<{
    id: string;
    client_id: string;
    collector_id: string | null;
    amount_paisa: string;
    refunded_paisa: string;
    is_reversed: boolean;
    pay_month: string;
  }[]>`
    SELECT id, client_id, collector_id, amount_paisa::text, COALESCE(refunded_paisa, 0)::text AS refunded_paisa,
           is_reversed, to_char(received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') AS pay_month
    FROM payments WHERE id = ${input.paymentId} AND tenant_id = ${input.tenantId} FOR UPDATE`;
  if (!pay) throw new Error("payment not found");
  if (pay.is_reversed) throw new Error("payment is already reversed/fully refunded");

  const origAmt = Number(pay.amount_paisa);
  const alreadyRefunded = Number(pay.refunded_paisa ?? 0);
  const remainingRefundable = Math.max(0, origAmt - alreadyRefunded);
  if (input.amountPaisa <= 0 || input.amountPaisa > remainingRefundable) {
    throw new Error(`Refund amount must be between 1 and ${remainingRefundable} paisa`);
  }

  const [cl] = await tx<{
    id: string;
    status: string;
    is_blocked: boolean;
    expires_on: string | null;
    due_paisa: string;
  }[]>`
    SELECT id, status, is_blocked, to_char(expires_on, 'YYYY-MM-DD') AS expires_on, due_paisa::text
    FROM clients WHERE id = ${pay.client_id} AND tenant_id = ${input.tenantId} FOR UPDATE`;
  if (!cl) throw new Error("client not found");

  const nextRefunded = alreadyRefunded + input.amountPaisa;
  const fullRefund = nextRefunded >= origAmt;
  const isClosedMonth = pay.pay_month !== today.slice(0, 7);
  let rolledBackValidity = false;
  const prevExpires = cl.expires_on;

  await tx`
    UPDATE payments
    SET refunded_paisa = ${nextRefunded},
        is_reversed = ${fullRefund},
        replace_reason = COALESCE(replace_reason, ${input.reason})
    WHERE id = ${pay.id}`;

  if (!isClosedMonth) {
    if (fullRefund && cl.expires_on) {
      const rolledExpires = rollbackMonthDate(cl.expires_on, 1);
      const nextStatus = rolledExpires && rolledExpires < today && !cl.is_blocked ? "expired" : cl.status;
      await tx`
        UPDATE clients
        SET expires_on = ${rolledExpires}::date,
            status = ${nextStatus},
            version = version + 1
        WHERE id = ${cl.id}`;
      rolledBackValidity = true;
      if (nextStatus === "expired") {
        await enqueue(tx, input.tenantId, "net.disable", { clientId: cl.id, reason: "refund_rolled_back_expiry" });
      }
    } else if (!fullRefund) {
      await tx`
        UPDATE clients
        SET due_paisa = due_paisa + ${input.amountPaisa}, version = version + 1
        WHERE id = ${cl.id}`;
    }
  }

  // Deduct from collector cash ledger if payment was taken by staff
  if (pay.collector_id) {
    const [u] = await tx<{ role: string }[]>`SELECT role FROM users WHERE id = ${pay.collector_id}`;
    if (u && u.role !== "reseller" && u.role !== "sub_reseller" && u.role !== "retailer") {
      await tx`
        INSERT INTO employee_cash_ledger (tenant_id, employee_id, kind, amount_paisa, direction, note, actor_id)
        VALUES (${input.tenantId}, ${pay.collector_id}, 'collection', ${input.amountPaisa}, -1, ${`Refund (${pay.id.slice(0, 8)}): ${input.reason}`}, ${input.actorId})`;
    }
  }

  const [ref] = await tx<{ id: string }[]>`
    INSERT INTO payment_refunds (
      tenant_id, payment_id, client_id, collector_id, amount_paisa, method, reason,
      rolled_back_validity, previous_expires_on, closed_month, created_by
    )
    VALUES (
      ${input.tenantId}, ${pay.id}, ${pay.client_id}, ${pay.collector_id}, ${input.amountPaisa},
      ${input.method}, ${input.reason}, ${rolledBackValidity}, ${prevExpires}::date, ${isClosedMonth}, ${input.actorId}
    )
    RETURNING id`;

  await appendActivity(tx, input.tenantId, {
    actorId: input.actorId,
    action: "payment.refunded",
    entity: "payment",
    entityId: pay.id,
    diff: {
      refundId: ref!.id,
      clientId: pay.client_id,
      amountPaisa: input.amountPaisa,
      method: input.method,
      reason: input.reason,
      rolledBackValidity,
      closedMonth: isClosedMonth,
    },
  });

  return {
    refundId: ref!.id,
    paymentId: pay.id,
    clientId: pay.client_id,
    amountPaisa: input.amountPaisa,
    method: input.method,
    rolledBackValidity,
    closedMonth: isClosedMonth,
  };
}

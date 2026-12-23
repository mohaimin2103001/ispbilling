import { hashPassword } from "@isp/crypto";
import { creditDays, planCyclePaisa, planMonthlyPaisa, slidingCapacity, type BillingCycle, type PlanPricing } from "@isp/domain";
import { appendActivity } from "./ledger.js";
import { topUpSmsWallet } from "./sms.js";
import type { Sql, Tx } from "./tenant.js";

/** Everything here runs on the restricted `isp_platform` connection. */

export class PlatformError extends Error {
  constructor(readonly code: "not_found" | "conflict" | "invalid", message: string) {
    super(message);
    this.name = "PlatformError";
  }
}

export interface PlanRow {
  code: string;
  name: string;
  pricing: PlanPricing;
  pricePaisa: number;
  clientLimit: number | null;
  staffLimit: number | null;
  branchLimit: number | null;
  routerLimit: number | null;
  resellerLimit: number | null;
  features: string[];
  isPublic: boolean;
  sort: number;
}

export async function listPlans(sql: Sql | Tx, onlyPublic = false): Promise<PlanRow[]> {
  const rows = await sql<(Omit<PlanRow, "pricePaisa"> & { pricePaisa: string })[]>`
    SELECT code, name, pricing, price_paisa AS "pricePaisa", client_limit AS "clientLimit", staff_limit AS "staffLimit",
           branch_limit AS "branchLimit", router_limit AS "routerLimit", reseller_limit AS "resellerLimit",
           features, is_public AS "isPublic", sort
    FROM plans WHERE (${onlyPublic} = false OR is_public) ORDER BY sort, code`;
  return rows.map((r) => ({ ...r, pricePaisa: Number(r.pricePaisa) }));
}

export interface EntitlementRow {
  planCode: string;
  planName: string;
  chosenPlanCode: string;
  state: "free" | "trial" | "trial_ended" | "active" | "grace" | "expired" | "suspended";
  endsAt: Date | null;
  features: string[];
  clientLimit: number | null;
  staffLimit: number | null;
  branchLimit: number | null;
  routerLimit: number | null;
  resellerLimit: number | null;
}

export async function getEntitlements(sql: Sql | Tx, tenantId: string): Promise<EntitlementRow | null> {
  const [r] = await sql<EntitlementRow[]>`
    SELECT plan_code AS "planCode", plan_name AS "planName", chosen_plan_code AS "chosenPlanCode", state, ends_at AS "endsAt", features,
           client_limit AS "clientLimit", staff_limit AS "staffLimit", branch_limit AS "branchLimit",
           router_limit AS "routerLimit", reseller_limit AS "resellerLimit"
    FROM tenant_entitlements(${tenantId})`;
  return r ?? null;
}

/** What a plan costs; throws when it cannot be bought online. */
export function quotePlan(plan: PlanRow, capacity: number | null, cycle: BillingCycle) {
  const cap = plan.pricing === "sliding" ? slidingCapacity(capacity ?? 0) : plan.clientLimit;
  const monthly = planMonthlyPaisa(plan, cap);
  if (monthly === null || monthly <= 0) throw new PlatformError("invalid", "This plan cannot be bought online");
  return { capacity: cap, monthlyPaisa: monthly, totalPaisa: planCyclePaisa(monthly, cycle) };
}

export async function createPlatformAdmin(sql: Sql, a: { email: string; name: string; role: string; password: string; mustChange?: boolean }) {
  if (a.password.length < 12) throw new PlatformError("invalid", "Super admin password must be at least 12 characters");
  const hash = await hashPassword(a.password);
  const [r] = await sql<{ id: string }[]>`
    INSERT INTO platform_admins (email, name, role, password_hash, must_change_password)
    VALUES (${a.email}, ${a.name}, ${a.role}, ${hash}, ${a.mustChange ?? false})
    ON CONFLICT (email) DO NOTHING RETURNING id`;
  if (!r) throw new PlatformError("conflict", "An admin with this email already exists");
  return r.id;
}

export async function platformAudit(
  tx: Sql | Tx,
  a: { adminId: string | null; action: string; tenantId?: string | null; target?: string | null; detail?: unknown; ip?: string | null },
) {
  await tx`
    INSERT INTO platform_audit_log (admin_id, action, tenant_id, target, detail, ip)
    VALUES (${a.adminId}, ${a.action}, ${a.tenantId ?? null}, ${a.target ?? null}, ${tx.json((a.detail ?? {}) as never)}, ${a.ip ?? null})`;
}

const DAY = 86_400_000;

export function addMonths(d: Date, months: number): Date {
  const out = new Date(d);
  const day = out.getUTCDate();
  out.setUTCDate(1);
  out.setUTCMonth(out.getUTCMonth() + months);
  // 31 January + 1 month is the last day of February, not 3 March.
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, last));
  return out;
}

/** When the new period ends. Renewing adds time; changing plan converts the unused days. */
export function nextPeriodEnd(i: {
  now: Date;
  currentEnd: Date | null;
  samePlan: boolean;
  oldMonthlyPaisa: number;
  newMonthlyPaisa: number;
  cycle: BillingCycle;
}): Date {
  const months = i.cycle === "yearly" ? 12 : 1;
  const running = i.currentEnd !== null && i.currentEnd > i.now;
  if (running && i.samePlan) return addMonths(i.currentEnd!, months);
  const daysLeft = running ? Math.floor((i.currentEnd!.getTime() - i.now.getTime()) / DAY) : 0;
  return new Date(addMonths(i.now, months).getTime() + creditDays(daysLeft, i.oldMonthlyPaisa, i.newMonthlyPaisa) * DAY);
}

interface PaymentRow {
  id: string;
  tenant_id: string;
  status: string;
  kind: "plan" | "service" | "sms";
  amount_paisa: string;
  description: string;
  plan_code: string | null;
  capacity: number | null;
  billing_cycle: BillingCycle | null;
  service_code: string | null;
  quantity: number | null;
}

async function lockPendingPayment(tx: Tx, id: string): Promise<PaymentRow> {
  const [p] = await tx<PaymentRow[]>`
    SELECT id, tenant_id, status, kind, amount_paisa, description, plan_code, capacity, billing_cycle, service_code, quantity
    FROM platform_payments WHERE id = ${id} FOR UPDATE`;
  if (!p) throw new PlatformError("not_found", "Payment not found");
  if (p.status !== "pending") throw new PlatformError("conflict", `This payment was already ${p.status}`);
  return p;
}

/** Money was received: mark it paid and give the merchant what they bought, in one step. */
export async function approvePlatformPayment(tx: Tx, id: string, adminId: string, note?: string | null) {
  const p = await lockPendingPayment(tx, id);
  let periodEnd: Date | null = null;
  if (p.kind === "plan") {
    const [t] = await tx<{ status: string; plan_code: string; plan_capacity: number | null; plan_expires_at: Date | null }[]>`
      SELECT status, plan_code, plan_capacity, plan_expires_at FROM tenants WHERE id = ${p.tenant_id} FOR UPDATE`;
    const plans = new Map((await listPlans(tx)).map((x) => [x.code, x]));
    const next = plans.get(p.plan_code!)!;
    const current = plans.get(t!.plan_code);
    const cycle = p.billing_cycle ?? "monthly";
    const cap = next.pricing === "sliding" ? slidingCapacity(p.capacity ?? 0) : null;
    // A trial costs nothing, so it has no value to carry over.
    const paidNow = t!.status === "active" && t!.plan_expires_at !== null;
    periodEnd = nextPeriodEnd({
      now: new Date(),
      currentEnd: paidNow ? t!.plan_expires_at : null,
      samePlan: t!.plan_code === next.code && (cap === null || cap === t!.plan_capacity),
      oldMonthlyPaisa: current && paidNow ? (planMonthlyPaisa(current, t!.plan_capacity) ?? 0) : 0,
      newMonthlyPaisa: planMonthlyPaisa(next, cap) ?? 0,
      cycle,
    });
    await tx`
      UPDATE tenants
      SET plan_code = ${next.code}, plan_capacity = COALESCE(${cap}, plan_capacity), billing_cycle = ${cycle}, plan_expires_at = ${periodEnd},
          status = CASE WHEN status = 'trial' THEN 'active' ELSE status END, trial_ends_at = NULL
      WHERE id = ${p.tenant_id}`;
  } else if (p.kind === "service") {
    const [cat] = await tx<{ stackable: boolean }[]>`SELECT stackable FROM extra_services_catalog WHERE code = ${p.service_code}`;
    const qty = p.quantity ?? 1;
    await tx`
      INSERT INTO merchant_extra_services AS m (tenant_id, service_code, active, quantity)
      VALUES (${p.tenant_id}, ${p.service_code}, true, ${qty})
      ON CONFLICT (tenant_id, service_code) DO UPDATE
      SET quantity = CASE WHEN ${Boolean(cat?.stackable)} AND m.active THEN m.quantity + ${qty} ELSE ${qty} END, active = true, activated_at = now()`;
  } else {
    await topUpSmsWallet(tx, p.tenant_id, Number(p.amount_paisa), "topup");
  }
  await tx`
    UPDATE platform_payments
    SET status = 'paid', paid_at = now(), reviewed_by = ${adminId}, reviewed_at = now(), review_note = ${note ?? null}, period_end = ${periodEnd}
    WHERE id = ${id}`;
  await appendActivity(tx, p.tenant_id, {
    action: "subscription.payment_approved",
    entity: "platform_payment",
    entityId: id,
    diff: { description: p.description, amountPaisa: Number(p.amount_paisa), periodEnd },
  });
  return { tenantId: p.tenant_id, kind: p.kind, amountPaisa: Number(p.amount_paisa), periodEnd };
}

export async function rejectPlatformPayment(tx: Tx, id: string, adminId: string, note: string) {
  const p = await lockPendingPayment(tx, id);
  await tx`
    UPDATE platform_payments SET status = 'rejected', reviewed_by = ${adminId}, reviewed_at = now(), review_note = ${note} WHERE id = ${id}`;
  await appendActivity(tx, p.tenant_id, {
    action: "subscription.payment_rejected",
    entity: "platform_payment",
    entityId: id,
    diff: { description: p.description, note },
  });
  return { tenantId: p.tenant_id, amountPaisa: Number(p.amount_paisa) };
}

/** Background jobs report here; the console shows a job that went quiet. */
export async function heartbeat(sql: Sql | Tx, name: string, detail: unknown = {}) {
  await sql`
    INSERT INTO platform_heartbeats (name, at, detail) VALUES (${name}, now(), ${sql.json(detail as never)})
    ON CONFLICT (name) DO UPDATE SET at = now(), detail = EXCLUDED.detail`;
}

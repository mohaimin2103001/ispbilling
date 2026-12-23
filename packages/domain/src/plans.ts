import type { Paisa } from "./money.js";
import { vendorMonthlyBill } from "./pricing.js";

/** Modules a plan can switch on or off. Everything not listed here is in every plan. */
export const PLAN_FEATURES = [
  "sms", "accounts", "inventory", "resellers", "olt", "bandwidth", "ip_log", "payroll", "vouchers", "field_schedule",
  "customer_app", "backup", "assets", "gis_map", "network_diagram", "call_center", "ai_assistant", "remote_router", "white_label",
] as const;
export type PlanFeature = (typeof PLAN_FEATURES)[number];

/** Pay for 10 months, use 12. */
export const YEARLY_PAID_MONTHS = 10;
export const PLAN_GRACE_DAYS = 7;
/** Smallest and largest client capacity sold on the sliding plan. */
export const SLIDING_MIN_CLIENTS = 1000;
export const SLIDING_MAX_CLIENTS = 50_000;

export type PlanPricing = "free" | "flat" | "sliding" | "custom";
export type BillingCycle = "monthly" | "yearly";

export function slidingCapacity(clients: number): number {
  const n = Math.ceil(Math.max(SLIDING_MIN_CLIENTS, clients) / 100) * 100;
  return Math.min(SLIDING_MAX_CLIENTS, n);
}

/** Price of one month; null when the plan is priced by talking to us. */
export function planMonthlyPaisa(plan: { pricing: PlanPricing; pricePaisa: number }, capacity: number | null): Paisa | null {
  switch (plan.pricing) {
    case "free":
      return 0;
    case "flat":
      return plan.pricePaisa;
    case "sliding":
      return Math.max(plan.pricePaisa, vendorMonthlyBill(slidingCapacity(capacity ?? 0)));
    case "custom":
      return null;
  }
}

export function planCyclePaisa(monthly: Paisa, cycle: BillingCycle): Paisa {
  return cycle === "yearly" ? monthly * YEARLY_PAID_MONTHS : monthly;
}

/**
 * A merchant who changes plan early keeps the value of the days already paid for,
 * turned into days of the new plan (rounded down).
 */
export function creditDays(daysLeft: number, oldMonthly: Paisa, newMonthly: Paisa): number {
  if (daysLeft <= 0 || oldMonthly <= 0 || newMonthly <= 0) return 0;
  return Math.floor((daysLeft * oldMonthly) / newMonthly);
}

/** Sub-addresses nobody may take. */
export const RESERVED_SLUGS = new Set([
  "admin", "api", "app", "www", "mail", "smtp", "ftp", "blog", "help", "docs", "status", "support", "billing", "login", "signup",
  "platform", "root", "system", "autonovaq", "isp", "test", "demo", "static", "cdn", "assets", "portal", "dashboard", "pricing",
]);

export function slugFromName(name: string): string {
  const s = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
  return s.length >= 3 ? s : "";
}

export const isValidSlug = (s: string) => /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/.test(s) && !s.includes("--") && !RESERVED_SLUGS.has(s);

/** 01712345678, +8801712345678, ০১৭… → +8801712345678; null when it is not a Bangladeshi mobile number. */
export function normalizeBdMobile(raw: string): string | null {
  const latin = raw.replace(/[০-৯]/g, (d) => String("০১২৩৪৫৬৭৮৯".indexOf(d))).replace(/[\s-]/g, "");
  const m = /^(?:\+?88)?(01[3-9]\d{8})$/.exec(latin);
  return m ? `+88${m[1]}` : null;
}

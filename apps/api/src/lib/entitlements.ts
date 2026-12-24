import type { PlanFeature } from "@isp/domain";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../context.js";

/** Which module an address belongs to (after /v1/merchant). The first match wins. */
const GATES: [prefix: string, feature: PlanFeature][] = [
  ["/olts", "olt"],
  ["/resellers", "resellers"],
  ["/reseller-csv-pending", "resellers"],
  ["/bandwidth", "bandwidth"],
  ["/alerts/abnormal-bandwidth", "bandwidth"],
  ["/ip-logs", "ip_log"],
  ["/employees/payroll", "payroll"],
  ["/vouchers", "vouchers"],
  ["/schedules", "field_schedule"],
  ["/customer-app", "customer_app"],
  ["/client-app", "customer_app"],
  ["/backup", "backup"],
  ["/assets", "assets"],
  ["/gis", "gis_map"],
  ["/network-diagram", "network_diagram"],
  ["/cti", "call_center"],
  ["/ai-assistant", "ai_assistant"],
  ["/remote-tunnel", "remote_router"],
  ["/sms", "sms"],
  ["/accounts", "accounts"],
  ["/inventory", "inventory"],
  ["/store", "customer_app"],
];

export function featureForPath(path: string): PlanFeature | null {
  for (const [prefix, feature] of GATES) if (path === prefix || path.startsWith(`${prefix}/`)) return feature;
  return null;
}

const BASE = "/v1/merchant";

export const requirePlanFeature = createMiddleware<AppEnv>(async (c, next) => {
  const feature = featureForPath(c.req.path.slice(BASE.length));
  const { entitlements } = c.get("user");
  if (feature && !entitlements.features.has(feature)) {
    return c.json(
      { type: "about:blank", title: `The ${entitlements.planName} plan does not include this module`, status: 402, code: "plan_feature", feature, plan: entitlements.planCode },
      402,
    );
  }
  await next();
});

/** Turns the database's plan_limit error into an answer the screen can explain. */
export function planLimitError(err: unknown): { resource: string; limit: number } | null {
  const e = err as { code?: string; message?: string } | null;
  if (e?.code !== "PT402") return null;
  const m = /plan_limit:(\w+):(\d+)/.exec(e.message ?? "");
  return m ? { resource: m[1]!, limit: Number(m[2]) } : null;
}

import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { StockError } from "@isp/db";
import type { AppEnv, Deps } from "./context.js";
import { resellerGuard } from "./lib/reseller.js";
import { csrfOriginCheck, isAllowedWebOrigin, requireAuth } from "./middleware.js";
import { planLimitError, requirePlanFeature } from "./lib/entitlements.js";
import { CodedError } from "./lib/errors.js";
import { auth } from "./routes/auth.js";
import { billing } from "./routes/billing.js";
import { clearedBilling } from "./routes/cleared-billing.js";
import { clients } from "./routes/clients.js";
import { clientsV2 } from "./routes/clients-v2.js";
import { cti } from "./routes/cti.js";
import { dec14Modules } from "./routes/dec14-modules.js";
import { hooks } from "./routes/hooks.js";
import { hotspot } from "./routes/hotspot.js";
import { messaging } from "./routes/messaging.js";
import { mikrotik } from "./routes/mikrotik.js";
import { network } from "./routes/network.js";
import { online } from "./routes/online.js";
import { activity, trash } from "./routes/ops.js";
import { employees } from "./routes/employees.js";
import { accounts, inventory, sms } from "./routes/ops2.js";
import { bankAccounts } from "./routes/bank-accounts.js";
import { alerts } from "./routes/alerts.js";
import { pbxHook, voiceAudio } from "./routes/outside.js";
import { packages } from "./routes/packages.js";
import { payments } from "./routes/payments.js";
import { platform } from "./routes/platform.js";
import { platformOps } from "./routes/platform-ops.js";
import { profileSettings } from "./routes/profile-settings.js";
import { publicPortal } from "./routes/public-portal.js";
import { publicSaas } from "./routes/public-saas.js";
import { remoteTunnelMerchant, remoteTunnelPublic } from "./routes/remote-tunnel.js";
import { reports } from "./routes/reports.js";
import { resellers } from "./routes/resellers.js";
import { stock, store } from "./routes/stock.js";
import { subscription } from "./routes/subscription.js";
import { tickets } from "./routes/tickets.js";

export function createApp(deps: Deps) {
  const app = new Hono<AppEnv>();

  app.use("*", secureHeaders());
  app.use(
    "*",
    cors({
      origin: (origin) => (isAllowedWebOrigin(origin, deps.webOrigin) ? origin : null),
      credentials: true,
      allowHeaders: ["content-type", "authorization", "idempotency-key", "x-device-id", "x-portal-token"],
    }),
  );
  app.use("*", async (c, next) => {
    c.set("deps", deps);
    c.header("x-request-id", c.req.header("x-request-id") ?? crypto.randomUUID());
    await next();
  });
  app.use("*", csrfOriginCheck);

  app.get("/health", async (c) => {
    await deps.sql`SELECT 1`;
    return c.json({ ok: true });
  });

  app.route("/v1/auth", auth);

  const merchant = new Hono<AppEnv>();
  merchant.use("*", requireAuth);
  merchant.use("*", requirePlanFeature);
  merchant.use("*", resellerGuard);
  merchant.route("/", subscription);
  merchant.route("/clients", clientsV2);
  merchant.route("/clients", clients);
  merchant.route("/packages", packages);
  merchant.route("/billing", billing);
  merchant.route("/billing", clearedBilling);
  merchant.route("/", mikrotik);
  merchant.route("/hotspot", hotspot);
  merchant.route("/alerts", alerts);
  merchant.route("/online", online);
  merchant.route("/", network);
  merchant.route("/payments", payments);
  merchant.route("/tickets", tickets);
  merchant.route("/trash", trash);
  merchant.route("/activity", activity);
  merchant.route("/employees", employees);
  merchant.route("/inventory", stock);
  merchant.route("/inventory", inventory);
  merchant.route("/store", store);
  merchant.route("/accounts", accounts);
  merchant.route("/accounts", bankAccounts);
  merchant.route("/sms", messaging);
  merchant.route("/sms", sms);
  merchant.route("/", profileSettings);
  merchant.route("/reports", reports);
  merchant.route("/resellers", resellers);
  merchant.route("/cti", cti);
  merchant.route("/", dec14Modules);
  merchant.route("/", platformOps);
  merchant.route("/remote-tunnel", remoteTunnelMerchant);
  app.route("/v1/merchant", merchant);
  app.route("/v1/public/remote-tunnel", remoteTunnelPublic);

  app.route("/v1/public", voiceAudio);
  app.route("/v1/public", publicPortal);
  app.route("/v1/public", publicSaas);
  app.route("/v1/platform", platform);

  // Machine-to-machine, authenticated by HMAC signature instead of a session.
  app.route("/v1/hooks", hooks);
  app.route("/v1/pbx-hook", pbxHook);

  // RFC 9457 problem+json; never leak internals.
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return c.json(
        { type: "about:blank", title: err.message, status: err.status, ...(err instanceof CodedError ? { code: err.code } : {}) },
        err.status,
      );
    }
    if (err instanceof StockError) {
      return c.json({ type: "about:blank", title: err.message, status: err.status, code: err.code, ...err.info }, err.status);
    }
    const full = planLimitError(err);
    if (full) {
      return c.json(
        { type: "about:blank", title: `Your plan allows ${full.limit} ${full.resource}`, status: 402, code: "plan_limit", ...full },
        402,
      );
    }
    console.error(err);
    return c.json({ type: "about:blank", title: "internal error", status: 500 }, 500);
  });
  app.notFound((c) => c.json({ type: "about:blank", title: "not found", status: 404 }, 404));

  return app;
}

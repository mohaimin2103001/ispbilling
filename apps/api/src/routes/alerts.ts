import { acknowledgeNetworkAlert, listNetworkAlerts, tenantTx } from "@isp/db";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../context.js";
import { getBranchScope, requireAnyPermission } from "../middleware.js";

export const alerts = new Hono<AppEnv>();

alerts.get("/", requireAnyPermission("mikrotik.view", "olt.view"), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const data = await tenantTx(c.get("deps").sql, user, (tx) =>
    listNetworkAlerts(tx, user.tenantId, branchScope),
  );
  return c.json(data);
});

alerts.post("/:id/acknowledge", requireAnyPermission("mikrotik.manage", "olt.manage"), async (c) => {
  const user = c.get("user");
  const alertId = c.req.param("id");
  const branchScope = getBranchScope(user);
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    try {
      const updated = await acknowledgeNetworkAlert(tx, user.tenantId, alertId, user.userId, user.name);
      const data = await listNetworkAlerts(tx, user.tenantId, branchScope);
      return { alert: updated, summary: data.summary };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg === "alert_not_found") throw new HTTPException(404, { message: "Alert not found" });
      if (msg === "already_resolved") throw new HTTPException(409, { message: "Alert already resolved" });
      throw e;
    }
  });
  return c.json(out);
});

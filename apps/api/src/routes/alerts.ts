import { isResellerRole } from "@isp/authz";
import { acknowledgeNetworkAlert, listNetworkAlerts, tenantTx } from "@isp/db";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../context.js";
import { getBranchScope, getResellerScopeIds, requireAnyPermission } from "../middleware.js";

export const alerts = new Hono<AppEnv>();

alerts.get("/", requireAnyPermission("mikrotik.view", "olt.view"), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const base = await listNetworkAlerts(tx, user.tenantId, branchScope);
    if (!isResellerRole(user.role)) return base;
    const [rp] = await tx<{ allowed_router_id: string | null; allowed_olt_ids: string[] | null }[]>`
      SELECT allowed_router_id, allowed_olt_ids FROM reseller_profiles WHERE user_id = ${user.userId}`;
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    const ownedRows = ownerIds
      ? await tx<{ id: string }[]>`
          SELECT id FROM clients WHERE deleted_at IS NULL
            AND (${subOnly} AND sub_reseller_id = ANY(${ownerIds}::uuid[])
              OR NOT ${subOnly} AND (reseller_id = ANY(${ownerIds}::uuid[]) OR sub_reseller_id = ANY(${ownerIds}::uuid[])))`
      : [];
    const ownedClients = new Set(ownedRows.map((r: { id: string }) => r.id));
    const allowedOltSet = new Set(rp?.allowed_olt_ids ?? []);
    const allowedRouter = rp?.allowed_router_id ?? null;
    const matchAlert = (a: { routerId: string | null; oltId: string | null; clientId: string | null }) => {
      if (a.clientId && !ownedClients.has(a.clientId)) return false;
      return Boolean((allowedRouter && a.routerId === allowedRouter) || (a.oltId && allowedOltSet.has(a.oltId)));
    };
    const open = base.open.filter(matchAlert);
    const resolved = base.resolved.filter(matchAlert);
    return {
      open,
      resolved,
      summary: {
        openCount: open.length,
        criticalCount: open.filter((x) => x.severity === "critical").length,
        resolvedCount: resolved.length,
      },
    };
  });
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

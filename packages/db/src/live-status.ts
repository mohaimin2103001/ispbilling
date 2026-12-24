import type { Tx } from "./tenant.js";

/**
 * A router that cannot be reached says nothing about its clients, so the last known "online" must not
 * stay on screen. Clients who have a session on another router that does answer keep their status.
 */
export async function markRouterClientsUnknown(tx: Tx, tenantId: string, routerId: string): Promise<void> {
  await tx`
    UPDATE clients c
    SET is_online = NULL
    WHERE c.tenant_id = ${tenantId} AND c.deleted_at IS NULL AND c.is_online IS NOT NULL
      AND (c.router_id = ${routerId}
           OR EXISTS (SELECT 1 FROM open_sessions s WHERE s.client_id = c.id AND s.router_id = ${routerId}))
      AND NOT EXISTS (
        SELECT 1 FROM open_sessions s JOIN routers r ON r.id = s.router_id
        WHERE s.client_id = c.id AND s.router_id <> ${routerId} AND r.poll_reachable IS TRUE)`;
  await tx`UPDATE routers SET online_users = 0, offline_users = 0 WHERE id = ${routerId} AND (online_users <> 0 OR offline_users <> 0)`;
}

/** After a good read, everybody on the router who has no session anywhere is really offline. */
export async function settleRouterClientsOffline(tx: Tx, tenantId: string, routerId: string): Promise<void> {
  await tx`
    UPDATE clients c
    SET is_online = false
    WHERE c.tenant_id = ${tenantId} AND c.deleted_at IS NULL AND c.router_id = ${routerId}
      AND COALESCE(c.is_mac_user, false) = false AND c.is_online IS DISTINCT FROM false
      AND NOT EXISTS (SELECT 1 FROM open_sessions s WHERE s.client_id = c.id)`;
}

/** The ONUs stay listed, but an OLT that cannot be read does not tell which of them are up. */
export async function markOltOnusUnknown(tx: Tx, oltId: string): Promise<void> {
  await tx`UPDATE olt_onus SET status = 'unknown' WHERE olt_id = ${oltId} AND status <> 'unknown'`;
}

import type { Tx } from "./tenant.js";

/** A PPPoE user whose router sits behind an ONU. */
export interface OnuUser {
  /** null: this user is on the MikroTik but was never added as a client */
  clientId: string | null;
  clientName: string | null;
  clientCode: string | null;
  pppoeUsername: string | null;
  ipAddress: string | null;
  routerMac: string | null;
  routerVendor: string | null;
  online: boolean;
}

export interface OnuUserScope {
  branchId?: string | null;
  /** reseller ids whose customers may be seen; null = everyone */
  ownerIds?: string[] | null;
  subOnly?: boolean;
}

/**
 * The OLT knows which devices sit behind which ONU; the MikroTik knows which PPPoE user logged in from a device.
 * The device's MAC address (MikroTik "caller ID") joins the two. One ONU can feed several users through a switch.
 * The client the ONU is linked to comes first.
 */
export async function listOnuUsers(
  tx: Tx,
  where: { oltId: string } | { onuId: string },
  scope: OnuUserScope = {},
): Promise<Map<string, OnuUser[]>> {
  const oltId = "oltId" in where ? where.oltId : null;
  const onuId = "onuId" in where ? where.onuId : null;
  const branchId = scope.branchId ?? null;
  const ownerIds = scope.ownerIds ?? null;
  const subOnly = scope.subOnly ?? false;
  const rows = await tx<(OnuUser & { onuId: string })[]>`
    WITH picked AS (
      SELECT id, client_id, cpe_macs, COALESCE(match_source, 'manual') AS source FROM olt_onus
      WHERE (${oltId}::uuid IS NULL OR olt_id = ${oltId}) AND (${onuId}::uuid IS NULL OR id = ${onuId})
    ), live AS (
      SELECT DISTINCT ON (upper(mac_address)) upper(mac_address) AS mac, client_id, pppoe_username, assigned_ip
      FROM open_sessions WHERE mac_address IS NOT NULL
      ORDER BY upper(mac_address), last_seen_at DESC
    ), known AS (
      SELECT DISTINCT ON (upper(last_caller_id_mac)) upper(last_caller_id_mac) AS mac, id
      FROM clients WHERE last_caller_id_mac IS NOT NULL AND deleted_at IS NULL
      ORDER BY upper(last_caller_id_mac), last_seen_at DESC NULLS LAST
    ), found AS (
      -- Whoever is logged in from the device now counts, not who used it before.
      SELECT p.id AS onu_id, p.client_id AS linked, m.mac,
             CASE WHEN l.mac IS NULL THEN k.id ELSE COALESCE(l.client_id, named.id) END AS client_id,
             l.pppoe_username::text AS pppoe, l.assigned_ip, (l.mac IS NOT NULL) AS online
      FROM picked p
      CROSS JOIN LATERAL unnest(p.cpe_macs) AS m(mac)
      LEFT JOIN live l ON l.mac = m.mac
      LEFT JOIN known k ON k.mac = m.mac
      LEFT JOIN clients named ON named.pppoe_username = l.pppoe_username AND named.deleted_at IS NULL
      UNION ALL
      -- Linked by hand, or the OLT lists no devices.
      SELECT p.id, p.client_id, COALESCE(upper(s.mac_address), upper(c.last_caller_id_mac)), c.id, NULL, s.assigned_ip, (s.client_id IS NOT NULL)
      FROM picked p
      JOIN clients c ON c.id = p.client_id
      LEFT JOIN LATERAL (
        SELECT client_id, mac_address, assigned_ip FROM open_sessions WHERE client_id = c.id ORDER BY last_seen_at DESC LIMIT 1
      ) s ON true
      WHERE p.source = 'manual' OR cardinality(p.cpe_macs) = 0
    )
    SELECT f.onu_id AS "onuId", c.id AS "clientId", c.name AS "clientName", c.code AS "clientCode",
           COALESCE(f.pppoe, c.pppoe_username::text) AS "pppoeUsername", host(f.assigned_ip) AS "ipAddress",
           f.mac AS "routerMac", mac_vendor(f.mac) AS "routerVendor", f.online
    FROM found f
    LEFT JOIN clients c ON c.id = f.client_id AND c.deleted_at IS NULL
    -- A device nobody ever logged in from (a switch, a phone) is not a user.
    WHERE (c.id IS NOT NULL OR f.pppoe IS NOT NULL)
      AND (${branchId}::uuid IS NULL OR c.id IS NULL OR c.branch_id = ${branchId})
      AND (${ownerIds}::uuid[] IS NULL
           OR c.sub_reseller_id = ANY(${ownerIds}::uuid[])
           OR (c.reseller_id = ANY(${ownerIds}::uuid[]) AND (NOT ${subOnly}::boolean OR c.sub_reseller_id IS NULL)))
    ORDER BY f.onu_id, (c.id IS NOT NULL AND c.id = f.linked) DESC, (c.id IS NOT NULL) DESC, f.online DESC, f.mac`;
  const out = new Map<string, OnuUser[]>();
  for (const { onuId: id, ...user } of rows) {
    const list = out.get(id) ?? [];
    if (!list.some((x) => x.pppoeUsername === user.pppoeUsername)) list.push(user);
    out.set(id, list);
  }
  return out;
}

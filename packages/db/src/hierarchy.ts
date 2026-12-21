import type { Tx } from "./tenant.js";

export interface ResolvedHierarchyPath {
  branchId: string | null;
  popId: string | null;
  zoneId: string | null;
  areaId: string | null;
}

/**
 * Resolves a guaranteed non-null branch_id for a tenant using priority:
 * explicitBranchId -> popBranchId -> router's branch -> userBranchId -> tenant's primary branch.
 */
export async function resolveDefaultBranchId(
  tx: Tx,
  tenantId: string,
  opts: {
    explicitBranchId?: string | null;
    popBranchId?: string | null;
    routerId?: string | null;
    userBranchId?: string | null;
  } = {},
): Promise<string> {
  if (opts.explicitBranchId) {
    const [b] = await tx<{ id: string }[]>`
      SELECT id FROM branches WHERE id = ${opts.explicitBranchId} AND tenant_id = ${tenantId}`;
    if (!b) throw new Error("invalid_branch");
    return b.id;
  }
  if (opts.popBranchId) return opts.popBranchId;
  if (opts.routerId) {
    const [r] = await tx<{ branch_id: string | null }[]>`
      SELECT branch_id FROM routers WHERE id = ${opts.routerId} AND tenant_id = ${tenantId}`;
    if (r?.branch_id) return r.branch_id;
  }
  if (opts.userBranchId) return opts.userBranchId;
  const [def] = await tx<{ id: string }[]>`
    SELECT b.id
    FROM branches b
    WHERE b.tenant_id = ${tenantId}
    ORDER BY (SELECT COUNT(*) FROM clients c WHERE c.branch_id = b.id AND c.deleted_at IS NULL) DESC,
             b.created_at ASC
    LIMIT 1`;
  if (def) return def.id;
  const [created] = await tx<{ id: string }[]>`
    INSERT INTO branches (tenant_id, name) VALUES (${tenantId}, 'Main') RETURNING id`;
  return created!.id;
}

/**
 * Validates and resolves the lowest supplied level in Branch -> POP -> Zone -> Area
 * so pop_id, zone_id, and area_id stored on a client row are always consistent.
 */
export async function resolveHierarchyPath(
  tx: Tx,
  tenantId: string,
  input: { popId?: string | null; zoneId?: string | null; areaId?: string | null },
): Promise<ResolvedHierarchyPath> {
  if (input.areaId) {
    const [a] = await tx<{ area_id: string; zone_id: string | null; pop_id: string; branch_id: string }[]>`
      SELECT a.id AS area_id, a.zone_id, COALESCE(z.pop_id, a.pop_id) AS pop_id, p.branch_id
      FROM areas a
      LEFT JOIN zones z ON z.id = a.zone_id
      JOIN pops p ON p.id = COALESCE(z.pop_id, a.pop_id)
      WHERE a.id = ${input.areaId} AND a.tenant_id = ${tenantId}`;
    if (!a) throw new Error("invalid_area");
    if (input.zoneId && a.zone_id && a.zone_id !== input.zoneId) throw new Error("area_zone_mismatch");
    if (input.popId && a.pop_id !== input.popId) throw new Error("area_pop_mismatch");
    return { branchId: a.branch_id, popId: a.pop_id, zoneId: a.zone_id, areaId: a.area_id };
  }
  if (input.zoneId) {
    const [z] = await tx<{ zone_id: string; pop_id: string; branch_id: string }[]>`
      SELECT z.id AS zone_id, z.pop_id, p.branch_id
      FROM zones z
      JOIN pops p ON p.id = z.pop_id
      WHERE z.id = ${input.zoneId} AND z.tenant_id = ${tenantId}`;
    if (!z) throw new Error("invalid_zone");
    if (input.popId && z.pop_id !== input.popId) throw new Error("zone_pop_mismatch");
    return { branchId: z.branch_id, popId: z.pop_id, zoneId: z.zone_id, areaId: null };
  }
  if (input.popId) {
    const [p] = await tx<{ pop_id: string; branch_id: string }[]>`
      SELECT id AS pop_id, branch_id FROM pops WHERE id = ${input.popId} AND tenant_id = ${tenantId}`;
    if (!p) throw new Error("invalid_pop");
    return { branchId: p.branch_id, popId: p.pop_id, zoneId: null, areaId: null };
  }
  return { branchId: null, popId: null, zoneId: null, areaId: null };
}

export async function getHierarchyOverview(
  tx: Tx,
  tenantId: string,
  opts: { branchScope: string | null; branchFilter?: string | null },
) {
  const effectiveBranch = opts.branchScope ?? opts.branchFilter ?? null;

  const branches = await tx<{ id: string; name: string; createdAt: string }[]>`
    SELECT id, name, created_at AS "createdAt"
    FROM branches
    WHERE tenant_id = ${tenantId}
      AND (${opts.branchScope}::uuid IS NULL OR id = ${opts.branchScope})
    ORDER BY name ASC`;

  const pops = await tx<{
    id: string;
    branchId: string;
    branchName: string;
    name: string;
    note: string | null;
  }[]>`
    SELECT p.id, p.branch_id AS "branchId", b.name AS "branchName", p.name, p.note
    FROM pops p
    JOIN branches b ON b.id = p.branch_id
    WHERE p.tenant_id = ${tenantId}
      AND (${effectiveBranch}::uuid IS NULL OR p.branch_id = ${effectiveBranch})
    ORDER BY b.name ASC, p.name ASC`;

  const zones = await tx<{
    id: string;
    popId: string;
    popName: string;
    branchId: string;
    branchName: string;
    name: string;
    note: string | null;
  }[]>`
    SELECT z.id, z.pop_id AS "popId", p.name AS "popName", p.branch_id AS "branchId",
           b.name AS "branchName", z.name, z.note
    FROM zones z
    JOIN pops p ON p.id = z.pop_id
    JOIN branches b ON b.id = p.branch_id
    WHERE z.tenant_id = ${tenantId}
      AND (${effectiveBranch}::uuid IS NULL OR p.branch_id = ${effectiveBranch})
    ORDER BY p.name ASC, z.name ASC`;

  const areas = await tx<{
    id: string;
    zoneId: string | null;
    zoneName: string | null;
    popId: string;
    popName: string;
    branchId: string;
    branchName: string;
    name: string;
    note: string | null;
  }[]>`
    SELECT a.id, a.zone_id AS "zoneId", z.name AS "zoneName",
           COALESCE(z.pop_id, a.pop_id) AS "popId", p.name AS "popName",
           p.branch_id AS "branchId", b.name AS "branchName",
           a.name, a.note
    FROM areas a
    LEFT JOIN zones z ON z.id = a.zone_id
    JOIN pops p ON p.id = COALESCE(z.pop_id, a.pop_id)
    JOIN branches b ON b.id = p.branch_id
    WHERE a.tenant_id = ${tenantId}
      AND (${effectiveBranch}::uuid IS NULL OR p.branch_id = ${effectiveBranch})
    ORDER BY p.name ASC, COALESCE(z.name, ''), a.name ASC`;

  const clients = await tx<{
    id: string;
    areaId: string | null;
    zoneId: string | null;
    popId: string | null;
    branchId: string | null;
    duePaisa: string;
    paidPaisa: string;
  }[]>`
    SELECT
      cl.id,
      cl.area_id AS "areaId",
      COALESCE(a.zone_id, cl.zone_id) AS "zoneId",
      COALESCE(z.pop_id, a.pop_id, cl.pop_id) AS "popId",
      COALESCE(p.branch_id, cl.branch_id) AS "branchId",
      CASE WHEN cl.client_type = 'free' THEN '0' ELSE cl.due_paisa::text END AS "duePaisa",
      COALESCE((SELECT SUM(pay.amount_paisa) FROM payments pay WHERE pay.client_id = cl.id AND COALESCE(pay.is_reversed, false) = false), 0)::text AS "paidPaisa"
    FROM clients cl
    LEFT JOIN areas a ON a.id = cl.area_id
    LEFT JOIN zones z ON z.id = COALESCE(a.zone_id, cl.zone_id)
    LEFT JOIN pops p ON p.id = COALESCE(z.pop_id, a.pop_id, cl.pop_id)
    WHERE cl.tenant_id = ${tenantId} AND cl.deleted_at IS NULL AND cl.approval_status = 'approved'`;

  const popMap = new Map<string, { clients: number; col: number; due: number; zoneCount: number }>();
  const zoneMap = new Map<string, { clients: number; col: number; due: number; areaCount: number }>();
  const areaMap = new Map<string, { clients: number; col: number; due: number }>();

  for (const p of pops) popMap.set(p.id, { clients: 0, col: 0, due: 0, zoneCount: 0 });
  for (const z of zones) {
    zoneMap.set(z.id, { clients: 0, col: 0, due: 0, areaCount: 0 });
    const pm = popMap.get(z.popId);
    if (pm) pm.zoneCount++;
  }
  for (const a of areas) {
    areaMap.set(a.id, { clients: 0, col: 0, due: 0 });
    if (a.zoneId) {
      const zm = zoneMap.get(a.zoneId);
      if (zm) zm.areaCount++;
    }
  }

  let clientsMapped = 0;
  for (const cl of clients) {
    if (effectiveBranch && cl.branchId !== effectiveBranch) continue;
    const due = Number(cl.duePaisa || 0);
    const col = Number(cl.paidPaisa || 0);
    if (cl.areaId && areaMap.has(cl.areaId)) {
      clientsMapped++;
      const am = areaMap.get(cl.areaId)!;
      am.clients++;
      am.col += col;
      am.due += due;
    }
    if (cl.zoneId && zoneMap.has(cl.zoneId)) {
      const zm = zoneMap.get(cl.zoneId)!;
      zm.clients++;
      zm.col += col;
      zm.due += due;
    }
    if (cl.popId && popMap.has(cl.popId)) {
      const pm = popMap.get(cl.popId)!;
      pm.clients++;
      pm.col += col;
      pm.due += due;
    }
  }

  const enrichedPops = pops.map((p) => {
    const s = popMap.get(p.id)!;
    return {
      ...p,
      zoneCount: s.zoneCount,
      clientCount: s.clients,
      totalCollectionPaisa: s.col,
      totalDuePaisa: s.due,
    };
  });

  const enrichedZones = zones.map((z) => {
    const s = zoneMap.get(z.id)!;
    return {
      ...z,
      areaCount: s.areaCount,
      clientCount: s.clients,
      totalCollectionPaisa: s.col,
      totalDuePaisa: s.due,
    };
  });

  const enrichedAreas = areas.map((a) => {
    const s = areaMap.get(a.id)!;
    return {
      ...a,
      clientCount: s.clients,
      totalCollectionPaisa: s.col,
      totalDuePaisa: s.due,
    };
  });

  const firstArea = enrichedAreas[0];
  const firstZone = enrichedZones[0];
  const firstPop = enrichedPops[0];
  const samplePath = firstArea
    ? {
        branchName: firstArea.branchName,
        popName: firstArea.popName,
        zoneName: firstArea.zoneName ?? "—",
        areaName: firstArea.name,
      }
    : firstZone
      ? {
          branchName: firstZone.branchName,
          popName: firstZone.popName,
          zoneName: firstZone.name,
          areaName: null,
        }
      : firstPop
        ? {
            branchName: firstPop.branchName,
            popName: firstPop.name,
            zoneName: null,
            areaName: null,
          }
        : null;

  return {
    collectionScope: "all_time" as const,
    summary: {
      totalPops: enrichedPops.length,
      totalZones: enrichedZones.length,
      totalAreas: enrichedAreas.length,
      clientsMapped,
    },
    samplePath,
    branches,
    pops: enrichedPops,
    zones: enrichedZones,
    areas: enrichedAreas,
  };
}

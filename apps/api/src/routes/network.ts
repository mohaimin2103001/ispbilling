import { isResellerRole } from "@isp/authz";
import { decrypt, encrypt, sha256Hex } from "@isp/crypto";
import { keepDeleted,
  appendActivity,
  getHierarchyOverview,
  getIpLogLive,
  listIpLogHistory,
  listOnuUsers,
  normalizeRouterEndpoint,
  readOlt,
  loadOltAccess,
  loadOltRouter,
  applyOltReading,
  canRebootOnu,
  rebootOnu,
  OLT_DRIVERS,
  raiseOrUpdateNetworkAlert,
  resolveDefaultBranchId,
  resolveHierarchyPath,
  resolveOltConnectivityAlert,
  resellerPackageRules,
  resolveSessionSnapshot,
  reverseSearchIpLogs,
  runRouterUserSync,
  snmpGetSystemInfo,
  syncOltOnus,
  tenantTx,
} from "@isp/db";
import { detectOltVendorProfile, normalizeMac, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { OnuUser, Tx } from "@isp/db";
import type { AppEnv, AuthUser } from "../context.js";
import { reachesAllBranches, assertClientInScope, getBranchScope, getResellerScopeIds, normalizeSearchQuery, requireAnyPermission, requirePermission, sanitizeForReseller, SESSION_COOKIE } from "../middleware.js";
import { orderBy, pageSizeOf } from "../lib/lists.js";
import { requireResellerPlace, resellerPlace } from "../lib/reseller.js";
import { tenantDek } from "../secrets.js";

export const network = new Hono<AppEnv>();

/* ───────── Global Search (Merchant searches across all branches without switching branch; Employees limited by allowed branches + specific clients + clients.view) ───────── */
network.get("/search", async (c) => {
  const user = c.get("user");
  if (!user.permissions.has("clients.view")) return c.json({ items: [] });
  const sq = normalizeSearchQuery(c.req.query("q") ?? "");
  if (!sq.q || sq.q.length < 2) return c.json({ items: [] });
  const branchScope = getBranchScope(user);
  const isEmployee = user.role !== "merchant" && !isResellerRole(user.role);
  const like = sq.like;
  const norm = sq.q;
  const normLike = sq.phoneDigits ? `%${sq.phoneDigits}%` : null;

  const rows = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    const [empScope] = isEmployee
      ? await tx<{ specific_clients_only: boolean; has_branches: boolean }[]>`
          SELECT u.specific_clients_only,
                 EXISTS (SELECT 1 FROM employee_branches eb WHERE eb.user_id = u.id) AS has_branches
          FROM users u WHERE u.id = ${user.userId}`
      : [];
    const specificUid = empScope?.specific_clients_only ? user.userId : null;
    const empBranchUid = isEmployee && !reachesAllBranches(user) && empScope?.has_branches ? user.userId : null;
    const everywhere = reachesAllBranches(user);
    const singleBranchScope = isEmployee && !everywhere && !empScope?.has_branches ? branchScope : null;
    return tx<Record<string, unknown>[]>`
      SELECT c.id, c.code, c.name, c.phone, c.pppoe_username AS "pppoeUsername",
             c.branch_id AS "branchId", b.name AS "branchName", c.status, c.is_online AS "isOnline",
             (${user.branchId ?? null}::uuid IS NOT NULL AND c.branch_id IS DISTINCT FROM ${user.branchId ?? null}::uuid) AS "otherBranch"
      FROM clients c
      LEFT JOIN branches b ON b.id = c.branch_id
      WHERE c.deleted_at IS NULL
        AND c.approval_status = 'approved'
        AND (${singleBranchScope}::uuid IS NULL OR c.branch_id = ${singleBranchScope})
        AND (${empBranchUid}::uuid IS NULL OR EXISTS (SELECT 1 FROM employee_branches eb WHERE eb.user_id = ${empBranchUid} AND eb.branch_id = c.branch_id))
        AND (${ownerIds}::uuid[] IS NULL OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[]) AND c.sub_reseller_id IS NULL))
        AND (${specificUid}::uuid IS NULL OR EXISTS (SELECT 1 FROM employee_clients ec WHERE ec.user_id = ${specificUid} AND ec.client_id = c.id))
        AND (
          c.name ILIKE ${like}
          OR c.pppoe_username::text ILIKE ${like}
          OR LOWER(c.code) = LOWER(${norm})
          OR (${sq.allowPhoneSubstr}::boolean AND c.phone LIKE ${normLike})
          OR (NOT ${sq.allowPhoneSubstr}::boolean AND c.phone = ${norm})
        )
      ORDER BY c.name LIMIT 25`;
  });
  return c.json({ items: rows.map((r) => sanitizeForReseller(user, r)) });
});

/** Who made this device? Any signed-in user may ask: the list is public knowledge, not customer data. */
network.get("/mac-vendor/:mac", async (c) => {
  const mac = normalizeMac(c.req.param("mac"));
  if (!mac) throw new HTTPException(400, { message: "not a MAC address" });
  const [row] = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx<{ vendor: string | null }[]>`SELECT mac_vendor(${mac}) AS vendor`);
  return c.json({ mac, vendor: row?.vendor ?? null });
});

/* ───────── Branch Access & Entry (Backend-Enforced) ───────── */
network.get("/branches/accessible", async (c) => {
  const user = c.get("user");
  if (isResellerRole(user.role)) throw new HTTPException(403, { message: "resellers cannot access branches" });

  const items = await tenantTx(c.get("deps").sql, user, async (tx) => {
    if (user.role === "merchant") {
      return tx`
        SELECT b.id, b.name, b.address,
               COUNT(cl.id)::int AS "clientCount",
               (SELECT u2.id FROM users u2 WHERE u2.managed_branch_id = b.id AND u2.active = true LIMIT 1) AS "managerId",
               (SELECT u2.name FROM users u2 WHERE u2.managed_branch_id = b.id AND u2.active = true LIMIT 1) AS "managerName"
        FROM branches b
        LEFT JOIN clients cl ON cl.branch_id = b.id AND cl.deleted_at IS NULL AND cl.is_inactive = false
        GROUP BY b.id, b.name, b.address
        ORDER BY b.name`;
    }
    return tx`
      SELECT DISTINCT b.id, b.name, b.address,
             (SELECT COUNT(*)::int FROM clients cl WHERE cl.branch_id = b.id AND cl.deleted_at IS NULL AND cl.is_inactive = false) AS "clientCount",
             (SELECT u2.id FROM users u2 WHERE u2.managed_branch_id = b.id AND u2.active = true LIMIT 1) AS "managerId",
             (SELECT u2.name FROM users u2 WHERE u2.managed_branch_id = b.id AND u2.active = true LIMIT 1) AS "managerName"
      FROM branches b
      LEFT JOIN employee_branches eb ON eb.branch_id = b.id AND eb.user_id = ${user.userId}
      LEFT JOIN users u ON u.id = ${user.userId}
      WHERE ${reachesAllBranches(user)}
         OR eb.user_id IS NOT NULL
         OR u.managed_branch_id = b.id
         OR (NOT EXISTS (SELECT 1 FROM employee_branches eb2 WHERE eb2.user_id = ${user.userId}) AND (u.branch_id = b.id OR u.home_branch_id = b.id))
      ORDER BY b.name`;
  });

  return c.json({ currentBranchId: user.branchId, items });
});

network.post(
  "/branches/enter",
  zValidator("json", z.object({ branchId: z.string().uuid() })),
  async (c) => {
    const user = c.get("user");
    if (isResellerRole(user.role)) throw new HTTPException(403, { message: "resellers cannot access branches" });
    const { branchId } = c.req.valid("json");

    const header = c.req.header("authorization");
    const token = header?.startsWith("Bearer ") ? header.slice(7) : getCookie(c, SESSION_COOKIE);
    if (!token) throw new HTTPException(401, { message: "unauthenticated" });

    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [branch] = await tx<{ id: string; name: string }[]>`SELECT id, name FROM branches WHERE id = ${branchId}`;
      if (!branch) throw new HTTPException(404, { message: "branch not found" });

      if (!reachesAllBranches(user)) {
        const [allowed] = await tx<{ ok: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM employee_branches WHERE user_id = ${user.userId} AND branch_id = ${branchId}
            UNION
            SELECT 1 FROM users WHERE id = ${user.userId} AND managed_branch_id = ${branchId}
            UNION
            SELECT 1 FROM users WHERE id = ${user.userId} AND branch_id = ${branchId}
              AND NOT EXISTS (SELECT 1 FROM employee_branches WHERE user_id = ${user.userId})
          ) AS ok`;
        if (!allowed?.ok) throw new HTTPException(403, { message: "no permission to enter this branch" });
      }

      await tx`
        UPDATE sessions SET current_branch_id = ${branchId}
        WHERE token_hash = ${sha256Hex(token)}`;
      await tx`
        UPDATE users SET branch_id = ${branchId}
        WHERE id = ${user.userId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "branch.switched",
        entity: "branch",
        entityId: branchId,
        diff: { fromBranchId: user.branchId, toBranchId: branchId, toBranchName: branch.name },
      });
    });

    return c.json({ ok: true, branchId });
  },
);

network.post("/branches/exit", async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant") {
    throw new HTTPException(403, { message: "Only Merchant can switch back to All Branches view" });
  }
  const header = c.req.header("authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7) : getCookie(c, SESSION_COOKIE);
  if (!token) throw new HTTPException(401, { message: "unauthenticated" });
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    await tx`UPDATE sessions SET current_branch_id = NULL WHERE token_hash = ${sha256Hex(token)}`;
    await tx`UPDATE users SET branch_id = NULL WHERE id = ${user.userId}`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "branch.exited_to_all",
      entity: "branch",
      diff: { fromBranchId: user.branchId, toBranchId: null },
    });
  });
  return c.json({ ok: true, branchId: null });
});

network.put(
  "/employees/:id/branches",
  requirePermission("employees.manage"),
  zValidator("json", z.object({ branchIds: z.array(z.string().uuid()) })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") throw new HTTPException(403, { message: "only merchant can assign employee branches" });
    const employeeId = c.req.param("id");
    const { branchIds } = c.req.valid("json");

    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`DELETE FROM employee_branches WHERE user_id = ${employeeId}`;
      for (const bid of branchIds) {
        await tx`
          INSERT INTO employee_branches (tenant_id, user_id, branch_id)
          VALUES (${user.tenantId}, ${employeeId}, ${bid})
          ON CONFLICT DO NOTHING`;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "employee.branches_updated",
        entity: "user",
        entityId: employeeId,
        diff: { branchIds },
      });
    });

    return c.json({ ok: true, branchIds });
  },
);

/* ───────── Module 6: Hierarchy (Branch → POP → Zone → Area → Splitter Box) ───────── */
function throwIfUniqueViolation(e: unknown, msg: string): never {
  if (e && typeof e === "object" && "code" in e && e.code === "23505") {
    throw new HTTPException(409, { message: msg });
  }
  throw e;
}

network.get("/hierarchy/overview", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  if (isResellerRole(user.role)) throw new HTTPException(403, { message: "resellers cannot access branches" });
  const branchScope = getBranchScope(user);
  const rawBranch = c.req.query("branchId") ?? "";
  const branchFilter = rawBranch && /^[0-9a-f-]{36}$/i.test(rawBranch) ? rawBranch : null;
  const data = await tenantTx(c.get("deps").sql, user, (tx) =>
    getHierarchyOverview(tx, user.tenantId, { branchScope, branchFilter }),
  );
  return c.json(data);
});

network.get("/hierarchy/branches", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  if (isResellerRole(user.role)) throw new HTTPException(403, { message: "resellers cannot access branches" });
  const items = await tenantTx(c.get("deps").sql, user, (tx) => tx`
    SELECT b.id, b.name, b.address, b.created_at AS "createdAt",
           (SELECT u2.id FROM users u2 WHERE u2.managed_branch_id = b.id AND u2.active = true LIMIT 1) AS "managerId",
           (SELECT u2.name FROM users u2 WHERE u2.managed_branch_id = b.id AND u2.active = true LIMIT 1) AS "managerName"
    FROM branches b ORDER BY b.name`);
  return c.json({ items });
});

network.post(
  "/hierarchy/branches",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(80),
    address: z.string().trim().max(300).nullable().optional(),
    managerId: z.string().uuid().nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    if (isResellerRole(user.role)) throw new HTTPException(403, { message: "resellers cannot access branches" });
    const { name, address, managerId } = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [lim] = await tx<{ max_branches: number | null; cnt: string }[]>`
        SELECT t.max_branches, (SELECT COUNT(*) FROM branches) AS cnt
        FROM tenants t WHERE t.id = ${user.tenantId}`;
      if (lim?.max_branches != null && Number(lim.cnt) >= lim.max_branches) {
        throw new HTTPException(403, { message: `Branch limit reached (${lim.max_branches})` });
      }
      if (managerId) {
        const [emp] = await tx<{ id: string; home_branch_id: string | null; managed_branch_id: string | null }[]>`
          SELECT id, home_branch_id, managed_branch_id FROM users WHERE id = ${managerId} AND active = true`;
        if (!emp) throw new HTTPException(404, { message: "Selected manager employee not found" });
        if (emp.managed_branch_id) {
          throw new HTTPException(409, { message: "An employee can manage at most 1 branch" });
        }
      }

      const res = await tx<{ id: string; name: string; address: string | null }[]>`
        INSERT INTO branches (tenant_id, name, address) VALUES (${user.tenantId}, ${name}, ${address ?? null})
        RETURNING id, name, address`;
      if (managerId) {
        await tx`
          UPDATE users
          SET home_branch_id = COALESCE(home_branch_id, ${res[0]!.id}),
              managed_branch_id = ${res[0]!.id}
          WHERE id = ${managerId} AND (home_branch_id IS NULL OR home_branch_id = ${res[0]!.id})`;
        await tx`
          INSERT INTO employee_branches (tenant_id, user_id, branch_id)
          VALUES (${user.tenantId}, ${managerId}, ${res[0]!.id}) ON CONFLICT DO NOTHING`;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "hierarchy.branch_created",
        entity: "branch",
        entityId: res[0]!.id,
        diff: { name, address: address ?? null, managerId: managerId ?? null },
      });
      return res;
    }).catch((e) => throwIfUniqueViolation(e, "A Branch with this name already exists."));
    return c.json(row, 201);
  },
);

network.post(
  "/hierarchy/pops",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    branchId: z.string().uuid(),
    name: z.string().trim().min(1).max(80),
    note: z.string().trim().max(300).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [br] = await tx`SELECT id FROM branches WHERE id = ${b.branchId}`;
      if (!br) throw new HTTPException(404, { message: "Branch not found" });
      const [ins] = await tx<{ id: string; branchId: string; name: string; note: string | null }[]>`
        INSERT INTO pops (tenant_id, branch_id, name, note)
        VALUES (${user.tenantId}, ${b.branchId}, ${b.name}, ${b.note ?? null})
        RETURNING id, branch_id AS "branchId", name, note`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "hierarchy.pop_created",
        entity: "pop",
        entityId: ins!.id,
        diff: { name: b.name, branchId: b.branchId },
      });
      return ins!;
    }).catch((e) => throwIfUniqueViolation(e, "A POP with this name already exists in this Branch."));
    return c.json(row, 201);
  },
);

network.patch(
  "/hierarchy/pops/:id",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    branchId: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(80).optional(),
    note: z.string().trim().max(300).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cur] = await tx<{ id: string; branch_id: string; name: string; note: string | null }[]>`
        SELECT id, branch_id, name, note FROM pops WHERE id = ${id}`;
      if (!cur) throw new HTTPException(404, { message: "POP not found" });
      if (b.branchId) {
        const [br] = await tx`SELECT id FROM branches WHERE id = ${b.branchId}`;
        if (!br) throw new HTTPException(404, { message: "Branch not found" });
      }
      const nextBranch = b.branchId ?? cur.branch_id;
      const nextName = b.name ?? cur.name;
      const nextNote = b.note !== undefined ? b.note : cur.note;
      const [upd] = await tx<{ id: string; branchId: string; name: string; note: string | null }[]>`
        UPDATE pops SET branch_id = ${nextBranch}, name = ${nextName}, note = ${nextNote}
        WHERE id = ${id}
        RETURNING id, branch_id AS "branchId", name, note`;
      if (b.branchId && b.branchId !== cur.branch_id) {
        await tx`UPDATE clients SET branch_id = ${nextBranch}, version = version + 1 WHERE pop_id = ${id} AND deleted_at IS NULL`;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: b.branchId && b.branchId !== cur.branch_id ? "hierarchy.pop_moved" : "hierarchy.pop_updated",
        entity: "pop",
        entityId: id,
        diff: { fromName: cur.name, toName: nextName, fromBranchId: cur.branch_id, toBranchId: nextBranch },
      });
      return upd!;
    }).catch((e) => throwIfUniqueViolation(e, "A POP with this name already exists in this Branch."));
    return c.json(row);
  },
);

network.delete("/hierarchy/pops/:id", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cur] = await tx<{ id: string; name: string }[]>`SELECT id, name FROM pops WHERE id = ${id}`;
    if (!cur) throw new HTTPException(404, { message: "POP not found" });
    const [counts] = await tx<{ zones_cnt: string; clients_cnt: string }[]>`
      SELECT
        (SELECT COUNT(*) FROM zones WHERE pop_id = ${id})::text AS zones_cnt,
        (SELECT COUNT(*) FROM clients WHERE pop_id = ${id} AND deleted_at IS NULL)::text AS clients_cnt`;
    const zCnt = Number(counts?.zones_cnt ?? 0);
    const cCnt = Number(counts?.clients_cnt ?? 0);
    if (zCnt > 0 || cCnt > 0) {
      throw new HTTPException(409, {
        message: `This POP has ${zCnt} Zones and ${cCnt} clients. Move them first.`,
      });
    }
    await keepDeleted(tx, user.tenantId, user.userId, {
      section: "places", table: "pops", id, name: cur.name,
      children: [{ table: "areas", column: "pop_id" }, { table: "splitter_boxes", column: "pop_id" }],
    });
    await tx`DELETE FROM splitter_boxes WHERE pop_id = ${id}`;
    await tx`DELETE FROM areas WHERE pop_id = ${id} AND zone_id IS NULL`;
    await tx`DELETE FROM pops WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "hierarchy.pop_deleted",
      entity: "pop",
      entityId: id,
      diff: { name: cur.name },
    });
  });
  return c.json({ ok: true });
});

/** Zones and areas a reseller works with: the merchant's and its own side's, inside its POP (and its zone). */
async function resellerZones(tx: Tx, user: AuthUser) {
  const place = await requireResellerPlace(tx, user);
  const { ownerIds } = await getResellerScopeIds(tx, user);
  const [me] = await tx<{ parent_user_id: string | null }[]>`SELECT parent_user_id FROM users WHERE id = ${user.userId}`;
  const seen = [...(ownerIds ?? []), ...(me?.parent_user_id ? [me.parent_user_id] : [])];
  const zones = await tx<{ id: string; popId: string; name: string; note: string | null; own: boolean }[]>`
    SELECT z.id, z.pop_id AS "popId", z.name, z.note, COALESCE(z.reseller_id = ANY(${ownerIds}::uuid[]), false) AS own
    FROM zones z
    WHERE z.pop_id = ${place.popId} AND (${place.zoneId}::uuid IS NULL OR z.id = ${place.zoneId})
      AND (z.reseller_id IS NULL OR z.reseller_id = ANY(${seen}::uuid[]) OR z.id = ${place.zoneId})
    ORDER BY z.name`;
  const areas = await tx<{ id: string; popId: string; zoneId: string; name: string; note: string | null; own: boolean }[]>`
    SELECT a.id, a.pop_id AS "popId", a.zone_id AS "zoneId", a.name, a.note, COALESCE(a.reseller_id = ANY(${ownerIds}::uuid[]), false) AS own
    FROM areas a
    WHERE a.zone_id = ANY(${zones.map((z) => z.id)}::uuid[]) AND (a.reseller_id IS NULL OR a.reseller_id = ANY(${seen}::uuid[]))
    ORDER BY a.name`;
  return { place, ownerIds: ownerIds ?? [], zones, areas };
}

/** Merchant staff may change any zone or area; a reseller only those of its own side, inside its POP. */
async function assertPlaceEditable(tx: Tx, user: AuthUser, kind: "zones" | "areas", id: string | null, zoneId?: string) {
  if (!isResellerRole(user.role)) return;
  const mine = await resellerZones(tx, user);
  if ((id && !mine[kind].some((x) => x.id === id && x.own)) || (zoneId && !mine.zones.some((z2) => z2.id === zoneId))) {
    throw new HTTPException(403, { message: "Forbidden: not your zone or area" });
  }
}

/** The reseller's own page of zones and areas, with its own clients counted. */
network.get("/hierarchy/mine", requireAnyPermission("zones.manage", "areas.manage"), async (c) => {
  const user = c.get("user");
  if (!isResellerRole(user.role)) throw new HTTPException(403, { message: "Only for resellers" });
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { place, ownerIds, zones, areas } = await resellerZones(tx, user);
    const counts = await tx<{ zone_id: string | null; area_id: string | null; n: number }[]>`
      SELECT zone_id, area_id, COUNT(*)::int AS n FROM clients
      WHERE deleted_at IS NULL AND (reseller_id = ANY(${ownerIds}::uuid[]) OR sub_reseller_id = ANY(${ownerIds}::uuid[]))
      GROUP BY zone_id, area_id`;
    const sum = (match: (r: (typeof counts)[number]) => boolean) => counts.filter(match).reduce((s, r) => s + r.n, 0);
    return {
      place,
      clientCount: sum(() => true),
      zones: zones.map((z2) => ({ ...z2, clientCount: sum((r) => r.zone_id === z2.id) })),
      areas: areas.map((a) => ({ ...a, clientCount: sum((r) => r.area_id === a.id) })),
    };
  });
  return c.json(out);
});

network.post(
  "/hierarchy/zones",
  requireAnyPermission("settings.manage", "zones.manage"),
  zValidator("json", z.object({
    popId: z.string().uuid().optional(), // a reseller's zone always goes in its own POP
    name: z.string().trim().min(1).max(80),
    note: z.string().trim().max(300).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const asReseller = isResellerRole(user.role);
    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const popId = asReseller ? (await requireResellerPlace(tx, user)).popId : b.popId;
      const [pop] = popId ? await tx`SELECT id FROM pops WHERE id = ${popId}` : [];
      if (!pop || !popId) throw new HTTPException(404, { message: "POP not found" });
      const [ins] = await tx<{ id: string; popId: string; name: string; note: string | null }[]>`
        INSERT INTO zones (tenant_id, pop_id, name, note, reseller_id)
        VALUES (${user.tenantId}, ${popId}, ${b.name}, ${b.note ?? null}, ${asReseller ? user.userId : null})
        RETURNING id, pop_id AS "popId", name, note`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "hierarchy.zone_created",
        entity: "zone",
        entityId: ins!.id,
        diff: { name: b.name, popId },
      });
      return ins!;
    }).catch((e) => throwIfUniqueViolation(e, "A Zone with this name already exists under this POP."));
    return c.json(row, 201);
  },
);

network.patch(
  "/hierarchy/zones/:id",
  requireAnyPermission("settings.manage", "zones.manage"),
  zValidator("json", z.object({
    popId: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(80).optional(),
    note: z.string().trim().max(300).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cur] = await tx<{ id: string; pop_id: string; name: string; note: string | null }[]>`
        SELECT id, pop_id, name, note FROM zones WHERE id = ${id}`;
      if (!cur) throw new HTTPException(404, { message: "Zone not found" });
      await assertPlaceEditable(tx, user, "zones", id);
      const nextPop = isResellerRole(user.role) ? cur.pop_id : (b.popId ?? cur.pop_id);
      const [pop] = await tx<{ id: string; branch_id: string }[]>`
        SELECT id, branch_id FROM pops WHERE id = ${nextPop}`;
      if (!pop) throw new HTTPException(404, { message: "Target POP not found" });
      const nextName = b.name ?? cur.name;
      const nextNote = b.note !== undefined ? b.note : cur.note;
      const [upd] = await tx<{ id: string; popId: string; name: string; note: string | null }[]>`
        UPDATE zones SET pop_id = ${nextPop}, name = ${nextName}, note = ${nextNote}
        WHERE id = ${id}
        RETURNING id, pop_id AS "popId", name, note`;
      const moved = nextPop !== cur.pop_id;
      if (moved) {
        await tx`UPDATE areas SET pop_id = ${nextPop} WHERE zone_id = ${id}`;
        await tx`
          UPDATE clients
          SET pop_id = ${nextPop}, branch_id = ${pop.branch_id}, version = version + 1
          WHERE deleted_at IS NULL AND (zone_id = ${id} OR area_id IN (SELECT id FROM areas WHERE zone_id = ${id}))`;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: moved ? "hierarchy.zone_moved" : "hierarchy.zone_updated",
        entity: "zone",
        entityId: id,
        diff: { fromName: cur.name, toName: nextName, fromPopId: cur.pop_id, toPopId: nextPop },
      });
      return upd!;
    }).catch((e) => throwIfUniqueViolation(e, "A Zone with this name already exists under this POP."));
    return c.json(row);
  },
);

network.delete("/hierarchy/zones/:id", requireAnyPermission("settings.manage", "zones.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cur] = await tx<{ id: string; name: string }[]>`SELECT id, name FROM zones WHERE id = ${id}`;
    if (!cur) throw new HTTPException(404, { message: "Zone not found" });
    await assertPlaceEditable(tx, user, "zones", id);
    const [sub] = await tx`SELECT 1 FROM reseller_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.zone_id = ${id} AND u.deleted_at IS NULL LIMIT 1`;
    if (sub) throw new HTTPException(409, { message: "A sub-reseller works in this Zone. Move the sub-reseller first." });
    const [counts] = await tx<{ areas_cnt: string; clients_cnt: string }[]>`
      SELECT
        (SELECT COUNT(*) FROM areas WHERE zone_id = ${id})::text AS areas_cnt,
        (SELECT COUNT(*) FROM clients WHERE deleted_at IS NULL AND (zone_id = ${id} OR area_id IN (SELECT id FROM areas WHERE zone_id = ${id})))::text AS clients_cnt`;
    const aCnt = Number(counts?.areas_cnt ?? 0);
    const cCnt = Number(counts?.clients_cnt ?? 0);
    if (aCnt > 0 || cCnt > 0) {
      throw new HTTPException(409, {
        message: `This Zone has ${aCnt} Areas and ${cCnt} clients. Move them first.`,
      });
    }
    await keepDeleted(tx, user.tenantId, user.userId, { section: "places", table: "zones", id, name: cur.name });
    await tx`DELETE FROM zones WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "hierarchy.zone_deleted",
      entity: "zone",
      entityId: id,
      diff: { name: cur.name },
    });
  });
  return c.json({ ok: true });
});

network.post(
  "/hierarchy/areas",
  requireAnyPermission("settings.manage", "areas.manage"),
  zValidator("json", z.object({
    zoneId: z.string().uuid(),
    name: z.string().trim().min(1).max(80),
    note: z.string().trim().max(300).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [zRow] = await tx<{ id: string; pop_id: string }[]>`SELECT id, pop_id FROM zones WHERE id = ${b.zoneId}`;
      if (!zRow) throw new HTTPException(404, { message: "Zone not found" });
      await assertPlaceEditable(tx, user, "areas", null, b.zoneId);
      const [ins] = await tx<{ id: string; zoneId: string; popId: string; name: string; note: string | null }[]>`
        INSERT INTO areas (tenant_id, pop_id, zone_id, name, note, reseller_id)
        VALUES (${user.tenantId}, ${zRow.pop_id}, ${b.zoneId}, ${b.name}, ${b.note ?? null}, ${isResellerRole(user.role) ? user.userId : null})
        RETURNING id, zone_id AS "zoneId", pop_id AS "popId", name, note`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "hierarchy.area_created",
        entity: "area",
        entityId: ins!.id,
        diff: { name: b.name, zoneId: b.zoneId, popId: zRow.pop_id },
      });
      return ins!;
    }).catch((e) => throwIfUniqueViolation(e, "An Area with this name already exists under this Zone."));
    return c.json(row, 201);
  },
);

network.patch(
  "/hierarchy/areas/:id",
  requireAnyPermission("settings.manage", "areas.manage"),
  zValidator("json", z.object({
    zoneId: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(80).optional(),
    note: z.string().trim().max(300).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cur] = await tx<{ id: string; zone_id: string | null; pop_id: string; name: string; note: string | null }[]>`
        SELECT id, zone_id, pop_id, name, note FROM areas WHERE id = ${id}`;
      if (!cur) throw new HTTPException(404, { message: "Area not found" });
      await assertPlaceEditable(tx, user, "areas", id, b.zoneId);
      const nextZone = b.zoneId ?? cur.zone_id;
      if (!nextZone) throw new HTTPException(400, { message: "Area must belong to a Zone" });
      const [zRow] = await tx<{ id: string; pop_id: string; branch_id: string }[]>`
        SELECT z.id, z.pop_id, p.branch_id
        FROM zones z JOIN pops p ON p.id = z.pop_id
        WHERE z.id = ${nextZone}`;
      if (!zRow) throw new HTTPException(404, { message: "Target Zone not found" });
      const nextName = b.name ?? cur.name;
      const nextNote = b.note !== undefined ? b.note : cur.note;
      const [upd] = await tx<{ id: string; zoneId: string; popId: string; name: string; note: string | null }[]>`
        UPDATE areas SET zone_id = ${nextZone}, pop_id = ${zRow.pop_id}, name = ${nextName}, note = ${nextNote}
        WHERE id = ${id}
        RETURNING id, zone_id AS "zoneId", pop_id AS "popId", name, note`;
      const moved = b.zoneId !== undefined && b.zoneId !== cur.zone_id;
      if (moved) {
        await tx`
          UPDATE clients
          SET zone_id = ${nextZone}, pop_id = ${zRow.pop_id}, branch_id = ${zRow.branch_id}, version = version + 1
          WHERE area_id = ${id} AND deleted_at IS NULL`;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: moved ? "hierarchy.area_moved" : "hierarchy.area_updated",
        entity: "area",
        entityId: id,
        diff: { fromName: cur.name, toName: nextName, fromZoneId: cur.zone_id, toZoneId: nextZone },
      });
      return upd!;
    }).catch((e) => throwIfUniqueViolation(e, "An Area with this name already exists under this Zone."));
    return c.json(row);
  },
);

network.delete("/hierarchy/areas/:id", requireAnyPermission("settings.manage", "areas.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cur] = await tx<{ id: string; name: string }[]>`SELECT id, name FROM areas WHERE id = ${id}`;
    if (!cur) throw new HTTPException(404, { message: "Area not found" });
    await assertPlaceEditable(tx, user, "areas", id);
    const [counts] = await tx<{ clients_cnt: string }[]>`
      SELECT COUNT(*)::text AS clients_cnt FROM clients WHERE area_id = ${id} AND deleted_at IS NULL`;
    const cCnt = Number(counts?.clients_cnt ?? 0);
    if (cCnt > 0) {
      throw new HTTPException(409, {
        message: `This Area has ${cCnt} clients. Move them first.`,
      });
    }
    await keepDeleted(tx, user.tenantId, user.userId, { section: "places", table: "areas", id, name: cur.name });
    await tx`DELETE FROM areas WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "hierarchy.area_deleted",
      entity: "area",
      entityId: id,
      diff: { name: cur.name },
    });
  });
  return c.json({ ok: true });
});

network.post(
  "/hierarchy/splitter-boxes",
  requirePermission("settings.manage"),
  zValidator("json", z.object({ popId: z.string().uuid(), areaId: z.string().uuid().optional(), name: z.string().trim().min(1).max(80), capacity: z.number().int().positive().default(8) })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, (tx) => tx`
      INSERT INTO splitter_boxes (tenant_id, pop_id, area_id, name, capacity)
      VALUES (${user.tenantId}, ${b.popId}, ${b.areaId ?? null}, ${b.name}, ${b.capacity}) RETURNING id, name`);
    return c.json(row, 201);
  },
);

network.get("/hierarchy/options", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    if (isResellerRole(user.role)) {
      const place = await resellerPlace(tx, user.userId);
      const rules = await resellerPackageRules(tx, user.userId);
      const routers = await tx`
        SELECT id, name FROM routers
        WHERE reseller_id = ${user.userId} OR id = ANY(${(rules ?? []).map((r) => r.routerId).filter((x) => x !== null)}::uuid[]) ORDER BY name`;
      if (!place) return { pops: [], zones: [], areas: [], boxes: [], routers, place: null };
      const { zones, areas } = await resellerZones(tx, user);
      const boxes = await tx`SELECT id, pop_id AS "popId", area_id AS "areaId", name FROM splitter_boxes WHERE pop_id = ${place.popId} ORDER BY name`;
      return { pops: [{ id: place.popId, name: place.popName }], zones, areas, boxes, routers, place };
    }
    const routers = await tx`SELECT id, name FROM routers WHERE (${branchScope}::uuid IS NULL OR branch_id = ${branchScope}) ORDER BY name`;
    const pops = await tx`
      SELECT p.id, p.branch_id AS "branchId", b.name AS "branchName", p.name
      FROM pops p
      JOIN branches b ON b.id = p.branch_id
      WHERE (${branchScope}::uuid IS NULL OR p.branch_id = ${branchScope})
      ORDER BY p.name`;
    const zones = await tx`
      SELECT z.id, z.pop_id AS "popId", z.name
      FROM zones z
      JOIN pops p ON p.id = z.pop_id
      WHERE (${branchScope}::uuid IS NULL OR p.branch_id = ${branchScope})
      ORDER BY z.name`;
    const areas = await tx`
      SELECT a.id, COALESCE(z.pop_id, a.pop_id) AS "popId", a.zone_id AS "zoneId", a.name
      FROM areas a
      LEFT JOIN zones z ON z.id = a.zone_id
      JOIN pops p ON p.id = COALESCE(z.pop_id, a.pop_id)
      WHERE (${branchScope}::uuid IS NULL OR p.branch_id = ${branchScope})
      ORDER BY a.name`;
    const boxes = await tx`SELECT id, pop_id AS "popId", area_id AS "areaId", name FROM splitter_boxes ORDER BY name`;
    return { pops, zones, areas, boxes, routers, place: null };
  });
  return c.json(data);
});

network.get("/hierarchy/accounting", requirePermission("billing.view"), async (c) => {
  const user = c.get("user");
  if (isResellerRole(user.role)) throw new HTTPException(403, { message: "Forbidden: not available for resellers" });
  const branchScope = getBranchScope(user);
  const ov = await tenantTx(c.get("deps").sql, user, (tx) =>
    getHierarchyOverview(tx, user.tenantId, { branchScope }),
  );
  return c.json({
    items: ov.pops.map((p) => sanitizeForReseller(user, {
      popId: p.id,
      popName: p.name,
      clientCount: p.clientCount,
      totalDuePaisa: p.totalDuePaisa,
      totalCollectionPaisa: p.totalCollectionPaisa,
    })),
  });
});

/* ───────── Module 4: MikroTik & Sync ───────── */
/** The merchant's MikroTiks a reseller was given, only to look at: no address, no login, nothing to change. */
network.get("/my-routers", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  if (!isResellerRole(user.role)) throw new HTTPException(403, { message: "Only for resellers" });
  const items = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { ownerIds } = await getResellerScopeIds(tx, user);
    return tx`
      SELECT r.id, r.name, r.poll_reachable AS reachable,
             (SELECT COUNT(*)::int FROM clients c WHERE c.router_id = r.id AND c.deleted_at IS NULL
                AND (c.reseller_id = ANY(${ownerIds}::uuid[]) OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]))) AS "clientCount",
             CASE WHEN r.poll_reachable THEN (
               SELECT COUNT(DISTINCT c.id)::int FROM open_sessions os JOIN clients c ON c.id = os.client_id
               WHERE os.router_id = r.id AND c.deleted_at IS NULL
                 AND (c.reseller_id = ANY(${ownerIds}::uuid[]) OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]))) END AS "onlineCount",
             (SELECT jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'pricePaisa', p.price_paisa) ORDER BY p.price_paisa)
              FROM reseller_packages k JOIN packages p ON p.id = k.package_id
              WHERE k.reseller_id = ${user.userId} AND k.router_id = r.id) AS packages
      FROM routers r
      WHERE r.reseller_id IS DISTINCT FROM ${user.userId}
        AND r.id IN (SELECT router_id FROM reseller_packages WHERE reseller_id = ${user.userId})
      ORDER BY r.name`;
  });
  return c.json({ items });
});

network.get("/routers", requirePermission("mikrotik.view"), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const { items, summary } = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const rows = await tx<Record<string, unknown>[]>`
      SELECT r.id, r.branch_id AS "branchId", br.name AS "branchName", r.pop_id AS "popId", r.name,
             r.reseller_id AS "resellerId", (SELECT u.name FROM users u WHERE u.id = r.reseller_id) AS "resellerName", r.host, r.api_port AS "apiPort",
             r.use_tls AS "useTls",
             host(r.nat_public_ip) AS "natPublicIp",
             r.username, r.board_model AS "boardModel", r.routeros_version AS "routerosVersion",
             r.sync_interval_minutes AS "syncIntervalMinutes", r.auto_heal AS "autoHeal",
             r.status, COALESCE(r.poll_reachable, false) AS "pollReachable",
             r.last_seen AS "lastSeen", r.last_sync_at AS "lastSyncAt", r.last_sync_status AS "lastSyncStatus",
             (SELECT COUNT(*)::int FROM clients cl WHERE cl.router_id = r.id AND cl.deleted_at IS NULL AND cl.approval_status = 'approved') AS "totalUsers",
             CASE WHEN r.poll_reachable IS NOT TRUE THEN 0 ELSE (
               SELECT COUNT(*)::int FROM open_sessions os
               JOIN clients cl ON cl.id = os.client_id
               WHERE os.router_id = r.id AND cl.deleted_at IS NULL
             ) END AS "onlineUsers",
             CASE WHEN r.poll_reachable IS NOT TRUE THEN (
               SELECT COUNT(*)::int FROM clients cl WHERE cl.router_id = r.id AND cl.deleted_at IS NULL AND cl.approval_status = 'approved'
             ) ELSE 0 END AS "unknownUsers",
             (SELECT COUNT(*)::int FROM router_ppp_profiles rp WHERE rp.router_id = r.id AND rp.selected_for_sync = true AND rp.package_id IS NOT NULL) AS "syncedPackageCount"
      FROM routers r
      LEFT JOIN branches br ON br.id = r.branch_id
      WHERE (${branchScope}::uuid IS NULL OR r.branch_id = ${branchScope})
        AND (${isResellerRole(user.role) ? user.userId : null}::uuid IS NULL OR r.reseller_id = ${user.userId})
      ORDER BY r.name`;
    const mapped = rows.map((r) => {
      const total = Number(r["totalUsers"] ?? 0);
      const unknown = Number(r["unknownUsers"] ?? 0);
      const online = Math.min(total, Number(r["onlineUsers"] ?? 0));
      const offline = r["pollReachable"] === false ? 0 : Math.max(0, total - online);
      return sanitizeForReseller(user, { ...r, totalUsers: total, onlineUsers: online, offlineUsers: offline, unknownUsers: unknown });
    });
    const sum = {
      totalRouters: mapped.length,
      totalUsers: mapped.reduce((s, r) => s + Number(r["totalUsers"] ?? 0), 0),
      onlineUsers: mapped.reduce((s, r) => s + Number(r["onlineUsers"] ?? 0), 0),
      offlineUsers: mapped.reduce((s, r) => s + Number(r["offlineUsers"] ?? 0), 0),
      unknownUsers: mapped.reduce((s, r) => s + Number(r["unknownUsers"] ?? 0), 0),
    };
    return { items: mapped, summary: sum };
  });
  // Note: password_enc is NEVER selected or returned
  return c.json({ items, summary });
});

network.post(
  "/routers",
  requirePermission("mikrotik.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(80),
    host: z.string().trim().min(3).max(255),
    apiPort: z.number().int().min(1).max(65535).default(8728),
    username: z.string().trim().min(1).max(64).default("admin"),
    password: z.string().max(128).default(""),
    useTls: z.boolean().optional(),
    syncIntervalMinutes: z.union([z.literal(1), z.literal(5), z.literal(10), z.literal(30)]).default(5),
    popId: z.string().uuid().optional(),
    branchId: z.string().uuid().optional(),
    autoHeal: z.boolean().default(true),
    natPublicIp: z.string().trim().min(7).max(45).nullable().optional(),
    status: z.enum(["connected", "failed", "unknown", "online", "offline"]).default("unknown"),
    boardModel: z.string().max(120).nullable().optional(),
    routerosVersion: z.string().max(80).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const ep = normalizeRouterEndpoint(b.host, b.apiPort);
    const useTls = b.useTls ?? ep.port === 8729;
    const normalizedStatus = b.status === "online" ? "connected" : b.status === "offline" ? "failed" : b.status;
    const branchScope = getBranchScope(user);
    const asReseller = isResellerRole(user.role);
    const created = await tenantTx(c.get("deps").sql, user, async (tx) => {
      // A reseller's own MikroTik stands in the reseller's POP.
      const popId = asReseller ? (await requireResellerPlace(tx, user)).popId : (b.popId ?? null);
      const branchId = await resolveDefaultBranchId(tx, user.tenantId, {
        explicitBranchId: asReseller ? null : (b.branchId ?? null),
        popBranchId: asReseller ? (await resolveHierarchyPath(tx, user.tenantId, { popId })).branchId : null,
        userBranchId: branchScope,
      }).catch(() => {
        throw new HTTPException(400, { message: "Invalid branch" });
      });
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const [r] = await tx<{ id: string; status: string }[]>`
        INSERT INTO routers (tenant_id, branch_id, pop_id, name, host, api_port, username, use_tls, sync_interval_minutes, auto_heal, nat_public_ip, status, board_model, routeros_version, reseller_id)
        VALUES (${user.tenantId}, ${branchId}, ${popId}, ${b.name}, ${ep.host}, ${ep.port}, ${b.username}, ${useTls}, ${b.syncIntervalMinutes}, ${b.autoHeal}, ${b.natPublicIp ?? null}::inet, ${normalizedStatus}, ${b.boardModel ?? null}, ${b.routerosVersion ?? null}, ${asReseller ? user.userId : null})
        RETURNING id, status`;
      const enc = encrypt(b.password, dek);
      await tx`UPDATE routers SET password_enc = ${enc} WHERE id = ${r!.id}`;
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "router.created", entity: "router", entityId: r!.id, diff: { name: b.name, host: ep.host, syncIntervalMinutes: b.syncIntervalMinutes, useTls } });
      return r!;
    });
    return c.json(created, 201);
  },
);

network.post("/routers/:id/test", requirePermission("mikrotik.view"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const router = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [r] = await tx<{ id: string; host: string; api_port: number; status: string }[]>`
      SELECT id, host, api_port, status FROM routers WHERE id = ${id}`;
    return r;
  });
  if (!router) throw new HTTPException(404, { message: "router not found" });
  const pass = Boolean(router.host && router.api_port > 0);
  return c.json({
    ok: pass,
    reasonKey: pass ? "connection_ok" : "invalid_host_or_port",
  });
});

network.get("/routers/:id/profiles", requirePermission("mikrotik.view"), async (c) => {
  const id = c.req.param("id");
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, profile_name AS "profileName", rate_limit AS "rateLimit",
           selected_for_sync AS "selectedForSync", package_id AS "packageId"
    FROM router_ppp_profiles WHERE router_id = ${id} ORDER BY profile_name`);
  return c.json({ items });
});

network.post(
  "/routers/:id/sync-packages",
  requirePermission("mikrotik.sync"),
  zValidator("json", z.object({
    profiles: z.array(z.object({
      profileName: z.string().trim().min(1).max(80),
      rateLimit: z.string().optional(),
      priceTaka: z.number().nonnegative().default(500),
      realSpeedMbps: z.number().int().positive().default(10),
    })).min(1),
  })),
  async (c) => {
    const user = c.get("user");
    const routerId = c.req.param("id");
    const { profiles } = c.req.valid("json");
    const imported = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const out: { profileName: string; packageId: string }[] = [];
      for (const p of profiles) {
        const [pkg] = await tx<{ id: string }[]>`
          INSERT INTO packages (tenant_id, name, price_paisa, real_speed_mbps, display_speed_mbps, mikrotik_profile)
          VALUES (${user.tenantId}, ${p.profileName}, ${takaToPaisa(p.priceTaka)}, ${p.realSpeedMbps}, ${p.realSpeedMbps}, ${p.profileName})
          ON CONFLICT (tenant_id, name) DO UPDATE SET mikrotik_profile = EXCLUDED.mikrotik_profile
          RETURNING id`;
        await tx`
          INSERT INTO router_ppp_profiles (tenant_id, router_id, profile_name, rate_limit, selected_for_sync, package_id)
          VALUES (${user.tenantId}, ${routerId}, ${p.profileName}, ${p.rateLimit ?? null}, true, ${pkg!.id})
          ON CONFLICT (router_id, profile_name) DO UPDATE SET selected_for_sync = true, package_id = ${pkg!.id}`;
        out.push({ profileName: p.profileName, packageId: pkg!.id });
      }
      return out;
    });
    return c.json({ imported });
  },
);

network.post(
  "/routers/:id/sync-users",
  requirePermission("mikrotik.sync"),
  zValidator("json", z.object({
    routerUsers: z.array(z.object({
      username: z.string(),
      online: z.boolean(),
      profile: z.string(),
    })).default([]),
  })),
  async (c) => {
    const user = c.get("user");
    const routerId = c.req.param("id");
    const { routerUsers } = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, (tx) =>
      runRouterUserSync(tx, user.tenantId, routerId, user.userId, routerUsers),
    );
    return c.json(res);
  },
);

network.get("/routers/:id/sync-status", requirePermission("mikrotik.view"), async (c) => {
  const routerId = c.req.param("id");
  const [run] = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, kind, status, total_users AS "totalUsers", online_users AS "onlineUsers",
           offline_users AS "offlineUsers", restored_count AS "restoredCount",
           error_reason AS "errorReason", errors, started_at AS "startedAt", finished_at AS "finishedAt"
    FROM router_sync_runs WHERE router_id = ${routerId} ORDER BY started_at DESC LIMIT 1`);
  return c.json({ sync: run ?? null });
});

network.post("/routers/:id/sync-mac", requirePermission("mikrotik.sync"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  const count = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const macClients = await tx<{ id: string; mac_address: string | null; pppoe_username: string }[]>`
      SELECT id, mac_address, pppoe_username FROM clients
      WHERE deleted_at IS NULL AND is_mac_user = true AND is_blocked = false AND is_inactive = false`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "router.sync_mac_users",
      entity: "router",
      entityId: routerId,
      diff: { count: macClients.length },
    });
    return macClients.length;
  });
  return c.json({ ok: true, pushedMacUsers: count });
});

network.get("/routers/:id/sessions", requirePermission("mikrotik.view"), async (c) => {
  const routerId = c.req.param("id");
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, name, pppoe_username AS "pppoeUsername", status, is_online AS "isOnline", due_paisa AS "duePaisa"
    FROM clients
    WHERE deleted_at IS NULL AND is_inactive = false AND (router_id IS NULL OR router_id = ${routerId})`);
  const online = rows.filter((r) => Boolean(r["isOnline"]));
  const offline = rows
    .filter((r) => !r["isOnline"])
    .map((r) => ({
      ...r,
      offlineReasonType: r["status"] === "expired" ? "expired_unpaid" : "technical_problem",
      suggestedAction: r["status"] === "expired" ? "recharge" : "ticket_or_sms",
    }));
  return c.json({ total: rows.length, onlineCount: online.length, offlineCount: offline.length, online, offline });
});

/* ───────── Module 5: OLT / ONU ───────── */
network.get("/olts", requirePermission("olt.view"), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const isRes = isResellerRole(user.role);
  const { items, summary } = await tenantTx(c.get("deps").sql, user, async (tx) => {
    let allowedOltIds: string[] | null = null;
    if (isRes) {
      const [rp] = await tx<{ allowed_olt_ids: string[] | null }[]>`
        SELECT allowed_olt_ids FROM reseller_profiles WHERE user_id = ${user.userId}`;
      allowedOltIds = rp?.allowed_olt_ids ?? [];
    }
    const rows = await tx<{
      id: string;
      name: string;
      host: string;
      own: boolean;
      snmpPort: number;
      connectionMethod: string;
      username: string | null;
      routerId: string | null;
      routerName: string | null;
      popId: string | null;
      popName: string | null;
      brand: string;
      ponType: string;
      sysObjectId: string | null;
      sysDescr: string | null;
      status: string;
      lastSyncAt: string | null;
      lastSuccessfulSyncAt: string | null;
      syncIntervalMin: number;
      writeVerified: boolean;
      lastSyncStatus: string;
      lastSyncError: string | null;
      consecutiveAuthFailures: number;
      ponPortsCount: number;
      onlineOnus: number;
      totalOnus: number;
      weakOnus: number;
      extraOnus: number;
    }[]>`
      SELECT o.id, o.name, o.host, o.snmp_port AS "snmpPort", o.reseller_id IS NOT DISTINCT FROM ${user.userId} AS own,
             o.reseller_id AS "resellerId", (SELECT u.name FROM users u WHERE u.id = o.reseller_id) AS "resellerName",
             o.connection_method AS "connectionMethod", o.username,
             o.router_id AS "routerId", r.name AS "routerName",
             o.pop_id AS "popId", p.name AS "popName",
             o.driver, o.detected_driver AS "detectedDriver",
             o.brand, o.pon_type AS "ponType", o.sys_object_id AS "sysObjectId", o.sys_descr AS "sysDescr",
             o.status, o.last_sync_at AS "lastSyncAt",
             COALESCE(o.last_successful_sync_at, o.last_sync_at) AS "lastSuccessfulSyncAt",
             COALESCE(o.sync_interval_min, 30) AS "syncIntervalMin",
             COALESCE(o.write_verified, false) AS "writeVerified",
             o.last_sync_status AS "lastSyncStatus",
             o.last_sync_error AS "lastSyncError", o.consecutive_auth_failures AS "consecutiveAuthFailures",
             GREATEST(o.pon_ports_count, COALESCE(o.pon_port_count, 0), (SELECT COUNT(DISTINCT pon_port) FROM olt_onus u WHERE u.olt_id = o.id))::int AS "ponPortsCount",
             CASE WHEN o.status = 'online' THEN (SELECT COUNT(*) FILTER (WHERE u.status = 'online') FROM olt_onus u WHERE u.olt_id = o.id)::int ELSE 0 END AS "onlineOnus",
             (SELECT COUNT(*) FROM olt_onus u WHERE u.olt_id = o.id AND COALESCE(u.is_extra_user, false) = false)::int AS "totalOnus",
             (SELECT COUNT(*) FROM olt_onus u WHERE u.olt_id = o.id AND u.weak_signal = true AND u.status = 'online')::int AS "weakOnus",
             (SELECT COUNT(*) FROM olt_onus u WHERE u.olt_id = o.id AND COALESCE(u.is_extra_user, false) = true)::int AS "extraOnus"
      FROM olts o
      LEFT JOIN routers r ON r.id = o.router_id
      LEFT JOIN pops p ON p.id = o.pop_id
      WHERE (${branchScope}::uuid IS NULL OR o.branch_id = ${branchScope})
        AND (${allowedOltIds}::uuid[] IS NULL OR o.id = ANY(${allowedOltIds}::uuid[]) OR o.reseller_id = ${user.userId})
      ORDER BY o.created_at DESC`;
    if (isRes) {
      // On the merchant's OLT a reseller sees its own users only: no login details, and only its own ONUs are counted.
      const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
      for (const o of rows.filter((x) => !x.own)) {
        const ids = [...(await listOnuUsers(tx, { oltId: o.id }, { ownerIds, subOnly })).keys()];
        const [n] = await tx<{ online: number; weak: number }[]>`
          SELECT COUNT(*) FILTER (WHERE status = 'online')::int AS online, COUNT(*) FILTER (WHERE weak_signal AND status = 'online')::int AS weak
          FROM olt_onus WHERE id = ANY(${ids}::uuid[])`;
        Object.assign(o, { host: "", username: null, totalOnus: ids.length, onlineOnus: n!.online, weakOnus: n!.weak, extraOnus: 0 });
      }
    }

    const nowMs = Date.now();
    const enriched = rows.map((o) => {
      const unreachable = o.status !== "online";
      const lastOkMs = o.lastSuccessfulSyncAt ? new Date(o.lastSuccessfulSyncAt).getTime() : 0;
      const intervalMs = Math.max(5, Number(o.syncIntervalMin ?? 30)) * 60_000;
      const isStale = lastOkMs > 0 ? (nowMs - lastOkMs) > intervalMs * 2 : o.totalOnus > 0;
      const unknownOnus = unreachable ? Number(o.totalOnus) : 0;
      const onlineOnus = unreachable ? 0 : Number(o.onlineOnus);
      const offlineOnus = unreachable ? 0 : Math.max(0, Number(o.totalOnus) - onlineOnus);
      const staleOnus = isStale ? Number(o.totalOnus) : 0;
      return { ...o, isStale, staleOnus, onlineOnus, offlineOnus, unknownOnus };
    });

    const summary = {
      totalOlts: enriched.length,
      totalOnus: enriched.reduce((s, x) => s + Number(x.totalOnus), 0),
      onlineOnus: enriched.reduce((s, x) => s + Number(x.onlineOnus), 0),
      offlineOnus: enriched.reduce((s, x) => s + Number(x.offlineOnus), 0),
      unknownOnus: enriched.reduce((s, x) => s + Number(x.unknownOnus), 0),
      weakSignals: enriched.reduce((s, x) => s + Number(x.weakOnus), 0),
      extraOnus: enriched.reduce((s, x) => s + Number(x.extraOnus), 0),
      staleOnus: enriched.reduce((s, x) => s + Number(x.staleOnus), 0),
    };
    return { items: enriched, summary };
  });
  return c.json({ items, summary });
});

network.post(
  "/olts/test",
  requirePermission("olt.manage"),
  zValidator("json", z.object({
    host: z.string().trim().min(1).max(255),
    port: z.coerce.number().int().min(1).max(65535).optional(),
    snmpPort: z.coerce.number().int().min(1).max(65535).optional(),
    method: z.enum(["auto", "snmp", "telnet"]).default("auto"),
    driver: z.enum(["auto", ...OLT_DRIVERS]).default("auto"),
    community: z.string().trim().min(1).max(128).optional(),
    username: z.string().trim().max(64).optional(),
    password: z.string().max(128).optional(),
    routerId: z.string().uuid().optional(),
    // When editing: use the saved community or password for whatever was left blank.
    oltId: z.string().uuid().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const { kek, sql } = c.get("deps");
    const { saved, router } = await tenantTx(sql, user, async (tx) => ({
      saved: b.oltId ? (await loadOltAccess(tx, user.tenantId, kek, b.oltId))[0] : undefined,
      router: b.routerId ? await loadOltRouter(tx, user.tenantId, kek, b.routerId) : null,
    }));
    const { probe } = await readOlt(
      {
        host: b.host,
        port: b.port ?? b.snmpPort ?? (b.method === "telnet" ? 23 : 161),
        method: b.method,
        username: b.username,
        password: b.password ?? saved?.password,
        community: b.community ?? saved?.community ?? "public",
        driver: b.driver === "auto" ? null : b.driver,
        router,
      },
      { deadlineMs: 45_000 },
    );
    return c.json(probe);
  },
);

network.post(
  "/olts",
  requirePermission("olt.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(80),
    host: z.string().trim().min(3).max(255),
    port: z.coerce.number().int().min(1).max(65535).optional(),
    snmpPort: z.coerce.number().int().min(1).max(65535).optional(),
    connectionMethod: z.enum(["auto", "snmp", "telnet"]).default("auto"),
    driver: z.enum(["auto", ...OLT_DRIVERS]).default("auto"),
    community: z.string().trim().min(1).max(128).optional(),
    username: z.string().trim().max(64).nullable().optional(),
    password: z.string().max(128).nullable().optional(),
    routerId: z.string().uuid(),
    popId: z.string().uuid().nullable().optional(),
    status: z.enum(["online", "offline", "unknown", "failed"]).default("unknown"),
    expectedPonType: z.enum(["epon", "gpon"]).optional(),
    sysObjectId: z.string().nullable().optional(),
    sysDescr: z.string().nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const asReseller = isResellerRole(user.role);
    const profile = detectOltVendorProfile(b.sysObjectId ?? undefined);
    if (b.expectedPonType && profile.ponType !== "generic" && profile.ponType !== b.expectedPonType) {
      throw new HTTPException(400, { message: `PON type mismatch: detected ${profile.ponType.toUpperCase()} (${profile.brand}), not ${b.expectedPonType.toUpperCase()}` });
    }
    const port = b.port ?? b.snmpPort ?? (b.connectionMethod === "telnet" ? 23 : 161);
    const communityPlain = b.community ?? "public";

    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const popId = asReseller ? (await requireResellerPlace(tx, user)).popId : (b.popId ?? null);
      const branchId = asReseller ? (await resolveHierarchyPath(tx, user.tenantId, { popId })).branchId : getBranchScope(user);
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const commEnc = encrypt(communityPlain, dek);
      const passEnc = b.password ? encrypt(b.password, dek) : null;
      const [ins] = await tx<{ id: string; name: string; brand: string; ponType: string; status: string }[]>`
        INSERT INTO olts (
          tenant_id, branch_id, pop_id, router_id, name, host, snmp_port, snmp_community_enc,
          connection_method, username, password_enc,
          sys_object_id, sys_descr, brand, pon_type, status, driver, reseller_id
        )
        VALUES (
          ${user.tenantId}, ${branchId}, ${popId}, ${b.routerId},
          ${b.name}, ${b.host}, ${port}, ${commEnc},
          ${b.connectionMethod}, ${b.username ?? null}, ${passEnc},
          ${b.sysObjectId ?? null}, ${b.sysDescr ?? null}, ${profile.brand}, ${profile.ponType}, ${b.status}, ${b.driver}, ${asReseller ? user.userId : null}
        )
        RETURNING id, name, brand, pon_type AS "ponType", status`;

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "olt.created",
        entity: "olt",
        entityId: ins!.id,
        diff: { name: b.name, host: b.host, routerId: b.routerId, connectionMethod: b.connectionMethod, status: b.status },
      });

      return ins!;
    });

    // First full sync. If the OLT does not answer it stays saved, marked as failed.
    const { kek, sql } = c.get("deps");
    const [access] = await tenantTx(sql, user, (tx) => loadOltAccess(tx, user.tenantId, kek, row.id));
    const reading = await readOlt(access!, { timeoutMs: 2000, deadlineMs: 45_000 });
    if (!reading.probe.ok) {
      await tenantTx(sql, user, (tx) => tx`
        UPDATE olts
        SET last_sync_at = now(), last_sync_status = 'failed', last_sync_error = ${reading.probe.detail ?? "Sync failed"}
        WHERE id = ${row.id}`);
      return c.json({ ...row, lastSyncStatus: "failed", lastSyncError: reading.probe.detail ?? "Sync failed", lastSyncReason: reading.probe.reasonKey ?? null }, 201);
    }
    const res = await tenantTx(sql, user, (tx) => applyOltReading(tx, user.tenantId, access!, reading));
    return c.json({ ...row, status: res.status, brand: res.brand, found: res.found, lastSyncStatus: res.ok ? "done" : "failed", lastSyncError: res.error, lastSyncReason: res.reasonKey }, 201);
  },
);

network.patch(
  "/olts/:id",
  requirePermission("olt.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(80).optional(),
    host: z.string().trim().min(3).max(255).optional(),
    port: z.coerce.number().int().min(1).max(65535).optional(),
    snmpPort: z.coerce.number().int().min(1).max(65535).optional(),
    connectionMethod: z.enum(["auto", "snmp", "telnet"]).optional(),
    driver: z.enum(["auto", ...OLT_DRIVERS]).optional(),
    community: z.string().trim().min(1).max(128).optional(),
    username: z.string().trim().max(64).nullable().optional(),
    password: z.string().max(128).nullable().optional(),
    routerId: z.string().uuid().optional(),
    popId: z.string().uuid().nullable().optional(),
    status: z.enum(["online", "offline", "unknown", "failed"]).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const nextPort = b.port ?? b.snmpPort ?? null;
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const commEnc = b.community ? encrypt(b.community, dek) : null;
      const passEnc = b.password ? encrypt(b.password, dek) : null;
      if (isResellerRole(user.role)) {
        delete b.popId;
        const [own] = b.routerId ? await tx`SELECT 1 FROM routers WHERE id = ${b.routerId} AND reseller_id = ${user.userId}` : [{}];
        if (!own) throw new HTTPException(403, { message: "Forbidden: not your MikroTik" });
      }
      const resetFailures = Boolean(b.community || b.password);
      const r = await tx`
        UPDATE olts
        SET name = COALESCE(${b.name ?? null}, name),
            host = COALESCE(${b.host ?? null}, host),
            snmp_port = COALESCE(${nextPort}, snmp_port),
            connection_method = COALESCE(${b.connectionMethod ?? null}, connection_method),
            driver = COALESCE(${b.driver ?? null}, driver),
            snmp_community_enc = COALESCE(${commEnc}, snmp_community_enc),
            username = ${b.username !== undefined ? b.username : tx`username`},
            password_enc = COALESCE(${passEnc}, password_enc),
            consecutive_auth_failures = CASE WHEN ${resetFailures}::boolean THEN 0 ELSE consecutive_auth_failures END,
            router_id = COALESCE(${b.routerId ?? null}, router_id),
            pop_id = ${b.popId !== undefined ? b.popId : tx`pop_id`},
            status = COALESCE(${b.status ?? null}, status)
        WHERE id = ${id}`;
      if (!r.count) throw new HTTPException(404, { message: "OLT not found" });
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "olt.updated",
        entity: "olt",
        entityId: id,
        diff: { name: b.name, host: b.host, routerId: b.routerId, connectionMethod: b.connectionMethod, driver: b.driver },
      });
    });
    return c.json({ ok: true });
  },
);

network.post("/olts/:id/test", requirePermission("olt.view"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const { kek, sql } = c.get("deps");
  const [olt] = await tenantTx(sql, user, (tx) => loadOltAccess(tx, user.tenantId, kek, id));
  if (!olt) throw new HTTPException(404, { message: "OLT not found" });
  const { probe } = await readOlt(olt, { deadlineMs: 45_000 });
  const out = await tenantTx(sql, user, async (tx) => {
    await tx`
      UPDATE olts
      SET status = ${probe.ok ? "online" : "failed"},
          host = COALESCE(${probe.foundAt?.host ?? null}, host),
          snmp_port = COALESCE(${probe.foundAt?.port ?? null}, snmp_port),
          sys_object_id = COALESCE(${probe.sysObjectId}, sys_object_id),
          sys_descr = COALESCE(${probe.sysDescr}, sys_descr),
          brand = CASE WHEN ${probe.ok}::boolean THEN ${probe.brand} ELSE brand END,
          pon_type = CASE WHEN ${probe.ok}::boolean THEN ${probe.ponType} ELSE pon_type END,
          consecutive_auth_failures = CASE WHEN ${probe.reasonKey === "bad_credentials"}::boolean THEN consecutive_auth_failures + 1 WHEN ${probe.ok}::boolean THEN 0 ELSE consecutive_auth_failures END,
          last_sync_error = ${probe.ok ? null : (probe.detail ?? "Connection failed")}
      WHERE id = ${id}`;
    if (probe.ok) {
      await resolveOltConnectivityAlert(tx, user.tenantId, id);
    } else if (probe.reasonKey === "bad_credentials") {
      await tx`
        INSERT INTO olt_alerts (tenant_id, olt_id, alert_type, message_key, details)
        VALUES (${user.tenantId}, ${id}, 'login_failed', 'olt_login_failed', ${tx.json({ detail: probe.detail } as unknown as never)})`;
      await raiseOrUpdateNetworkAlert(tx, {
        tenantId: user.tenantId,
        category: "olt",
        alertType: "login_failed",
        severity: "critical",
        dedupKey: `olt:${id}:connectivity`,
        oltId: id,
        deviceName: olt.name,
        deviceIp: olt.host,
        reasonKey: "olt_login_failed",
        reasonText: probe.detail ?? "OLT login failed (invalid credentials or SNMP community)",
        details: { detail: probe.detail ?? "Login failed" },
      });
    } else {
      await raiseOrUpdateNetworkAlert(tx, {
        tenantId: user.tenantId,
        category: "olt",
        alertType: "olt_down",
        severity: "critical",
        dedupKey: `olt:${id}:connectivity`,
        oltId: id,
        deviceName: olt.name,
        deviceIp: olt.host,
        reasonKey: "olt_pop_down",
        reasonText: probe.detail ?? "OLT unreachable / POP down",
        details: { detail: probe.detail ?? "Connection failed" },
      });
    }
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "olt.tested",
      entity: "olt",
      entityId: id,
      diff: { ok: probe.ok, method: probe.methodUsed, reasonKey: probe.reasonKey ?? null },
    });
    return probe;
  });
  return c.json(out);
});

network.delete("/olts/:id", requirePermission("olt.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [olt] = await tx<{ name: string }[]>`SELECT name FROM olts WHERE id = ${id}`;
    if (!olt) throw new HTTPException(404, { message: "OLT not found" });
    await keepDeleted(tx, user.tenantId, user.userId, { section: "olt", table: "olts", id, name: olt.name, children: [{ table: "olt_onus", column: "olt_id" }] });
    await tx`DELETE FROM olts WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "olt.deleted",
      entity: "olt",
      entityId: id,
    });
  });
  return c.json({ ok: true });
});

network.post("/olts/:id/sync-now", requirePermission("olt.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const { kek, sql } = c.get("deps");
  const [access] = await tenantTx(sql, user, (tx) => loadOltAccess(tx, user.tenantId, kek, id));
  if (!access) throw new HTTPException(404, { message: "OLT not found" });
  const reading = await readOlt(access);
  const out = await tenantTx(sql, user, async (tx) => {
    const res = await applyOltReading(tx, user.tenantId, access, reading);
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: res.ok ? "olt.synced" : "olt.sync_failed",
      entity: "olt",
      entityId: id,
      diff: res.ok
        ? { status: res.status, brand: res.brand, driver: res.driver, found: res.found, newCount: res.newCount, goneCount: res.goneCount }
        : { error: res.error, reasonKey: res.reasonKey },
    });
    return res;
  });
  return c.json(out);
});

network.post(
  "/olts/:id/sync",
  requirePermission("olt.manage"),
  zValidator("json", z.object({
    reachable: z.boolean().default(true),
    readings: z.array(z.object({
      ponPort: z.string(),
      onuIndex: z.number().int().nonnegative(),
      macAddress: z.string().nullable().optional(),
      serialNumber: z.string().nullable().optional(),
      routerMac: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      onuModel: z.string().nullable().optional(),
      status: z.enum(["online", "offline", "los", "dying_gasp"]),
      rawRxPower: z.number().nullable().optional(),
      rawTxPower: z.number().nullable().optional(),
      distanceMeters: z.number().int().nonnegative().nullable().optional(),
      voltageV: z.number().nullable().optional(),
      temperatureC: z.number().nullable().optional(),
      offlineReason: z.string().nullable().optional(),
      isExtraUser: z.boolean().optional(),
    })).default([]),
  })),
  async (c) => {
    const user = c.get("user");
    const oltId = c.req.param("id");
    const b = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, (tx) =>
      syncOltOnus(
        tx,
        user.tenantId,
        oltId,
        b.reachable,
        b.readings.map((r) => ({
          ponPort: r.ponPort,
          onuIndex: r.onuIndex,
          macAddress: r.macAddress ?? null,
          serialNumber: r.serialNumber ?? null,
          routerMac: r.routerMac ?? null,
          description: r.description ?? null,
          onuModel: r.onuModel ?? null,
          status: r.status,
          rawRxPower: r.rawRxPower ?? null,
          rawTxPower: r.rawTxPower ?? null,
          distanceMeters: r.distanceMeters ?? null,
          voltageV: r.voltageV ?? null,
          temperatureC: r.temperatureC ?? null,
          offlineReason: r.offlineReason ?? null,
          isExtraUser: r.isExtraUser ?? false,
        })),
      ),
    );
    return c.json(res);
  },
);

network.get("/olts/:id/onus", requirePermission("olt.view"), async (c) => {
  const user = c.get("user");
  const oltId = c.req.param("id");
  const matched = c.req.query("matched");
  const extra = c.req.query("extra");
  const q = (c.req.query("q") ?? "").trim();
  const sq = normalizeSearchQuery(q);
  const like = sq.like;
  const norm = sq.q;
  const normLike = sq.phoneDigits ? `%${sq.phoneDigits}%` : null;
  const branchScope = getBranchScope(user);
  const isRes = isResellerRole(user.role);
  const result = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [own] = isRes ? await tx`SELECT 1 FROM olts WHERE id = ${oltId} AND reseller_id = ${user.userId}` : [];
    // Behind its own OLT a reseller sees everything, like the merchant does.
    const { ownerIds, subOnly } = own ? { ownerIds: null, subOnly: false } : await getResellerScopeIds(tx, user);
    if (isRes && !own) {
      const [rp] = await tx<{ allowed_olt_ids: string[] | null }[]>`
        SELECT allowed_olt_ids FROM reseller_profiles WHERE user_id = ${user.userId}`;
      if (!(rp?.allowed_olt_ids ?? []).includes(oltId)) {
        throw new HTTPException(403, { message: "Forbidden: OLT not assigned to reseller" });
      }
    }
    const [olt] = await tx<{
      status: string;
      sync_interval_min: number | null;
      last_successful_sync_at: string | null;
      last_sync_at: string | null;
      write_verified: boolean;
    }[]>`
      SELECT status, sync_interval_min, last_successful_sync_at::text, last_sync_at::text, COALESCE(write_verified, false) AS write_verified
      FROM olts WHERE id = ${oltId}`;
    const oltUnreachable = olt ? olt.status !== "online" : false;
    const syncMin = Number(olt?.sync_interval_min ?? 30);
    const lastOk = olt?.last_successful_sync_at ?? olt?.last_sync_at ?? null;
    const isStale = lastOk ? (Date.now() - new Date(lastOk).getTime()) > syncMin * 2 * 60_000 : false;

    const [cnt] = await tx<{ extraCount: number; activeCount: number }[]>`
      SELECT COUNT(*) FILTER (WHERE COALESCE(is_extra_user, false) = true)::int AS "extraCount",
             COUNT(*) FILTER (WHERE COALESCE(is_extra_user, false) = false)::int AS "activeCount"
      FROM olt_onus WHERE olt_id = ${oltId}`;

    const users = await listOnuUsers(tx, { oltId }, { branchId: branchScope, ownerIds, subOnly });
    const withUsers = [...users.keys()];
    const withClient = withUsers.filter((id) => users.get(id)!.some((u) => u.clientId));
    const needle = q.toLowerCase();
    const found = withUsers.filter((id) => needle && users.get(id)!.some((u) =>
      [u.pppoeUsername, u.clientName, u.clientCode, u.ipAddress].some((v) => v?.toLowerCase().includes(needle))));

    const rows = await tx<Record<string, unknown>[]>`
      SELECT o.id, o.pon_port AS "ponPort", o.onu_index AS "onuIndex", o.mac_address AS "macAddress",
             o.serial_number AS "serialNumber", COALESCE(NULLIF(o.vendor, 'Unknown'), mac_vendor(o.mac_address), 'Unknown') AS vendor, o.vlan,
             o.ip_address AS "ipAddress",
             o.status, o.rx_power_dbm AS "rxPowerDbm", o.tx_power_dbm AS "txPowerDbm",
             o.weak_signal AS "weakSignal",
             COALESCE(o.distance_m, o.distance_meters) AS "distanceMeters",
             o.voltage_v AS "voltageV", o.temperature_c AS "temperatureC",
             o.onu_model AS "onuModel",
             o.router_mac AS "routerMac", mac_vendor(o.router_mac) AS "routerVendor",
             COALESCE(o.match_source, CASE WHEN o.client_id IS NOT NULL THEN 'manual' ELSE 'unmatched' END) AS "matchSource",
             COALESCE(o.offline_reason, o.last_down_cause) AS "offlineReason",
             COALESCE(o.is_extra_user, false) AS "isExtraUser",
             o.cpe_macs AS "cpeMacs",
             COALESCE(o.disabled_on_olt, false) AS "disabledOnOlt",
             COALESCE(o.last_synced_at, o.updated_at)::text AS "lastSyncedAt",
             o.last_down_cause AS "lastDownCause", o.client_id AS "clientId",
             cl.code AS "clientCode", cl.name AS "clientName", cl.address AS "clientAddress",
             cl.pppoe_username AS "pppoeUsername"
      FROM olt_onus o
      LEFT JOIN clients cl ON cl.id = o.client_id
      WHERE o.olt_id = ${oltId}
        AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope} OR o.client_id IS NULL OR o.id = ANY(${withUsers}::uuid[]))
        AND (${ownerIds}::uuid[] IS NULL OR o.id = ANY(${withUsers}::uuid[]) OR (o.client_id IS NOT NULL AND (cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))))
        AND (${matched ?? null}::text IS NULL
             OR (${matched ?? ""} = 'true') = (o.client_id IS NOT NULL OR o.id = ANY(${withClient}::uuid[])))
        AND (${extra ?? null}::text IS NULL
             OR (${extra ?? ""} = 'true' AND COALESCE(o.is_extra_user, false) = true)
             OR (${extra ?? ""} = 'false' AND COALESCE(o.is_extra_user, false) = false))
        AND (
          ${like}::text IS NULL
          OR o.id = ANY(${found}::uuid[])
          OR o.pon_port ILIKE ${like}
          OR COALESCE(o.mac_address, '') ILIKE ${like}
          OR COALESCE(o.router_mac, '') ILIKE ${like}
          OR COALESCE(o.serial_number, '') ILIKE ${like}
          OR array_to_string(o.cpe_macs, ' ') ILIKE ${like}
          OR COALESCE(cl.pppoe_username::text, '') ILIKE ${like}
          OR COALESCE(cl.name, '') ILIKE ${like}
          OR LOWER(COALESCE(cl.code, '')) = LOWER(${norm})
          OR (${sq.allowPhoneSubstr}::boolean AND COALESCE(cl.phone, '') LIKE ${normLike})
          OR (NOT ${sq.allowPhoneSubstr}::boolean AND COALESCE(cl.phone, '') = ${norm})
        )
      ORDER BY o.pon_port, o.onu_index`;
    const mapped = rows.map((r) => ({
      ...withOnuUsers(r, users.get(r["id"] as string) ?? []),
      ...(ownerIds ? { cpeMacs: (users.get(r["id"] as string) ?? []).map((u) => u.routerMac).filter(Boolean) } : {}),
      runState: oltUnreachable ? "unknown" : r["status"] === "online" ? "online" : "offline",
      downCause: oltUnreachable ? "olt_pop_down" : (r["lastDownCause"] ?? null),
    }));
    return {
      items: mapped,
      oltStatus: olt?.status ?? "unknown",
      isStale,
      lastSuccessfulSyncAt: lastOk,
      syncIntervalMin: syncMin,
      writeVerified: Boolean(olt?.write_verified),
      extraCount: ownerIds ? 0 : (cnt?.extraCount ?? 0),
      activeCount: ownerIds ? withUsers.length : (cnt?.activeCount ?? 0),
    };
  });
  return c.json(result);
});

network.post(
  "/olts/onus/:onuId/link",
  requirePermission("olt.manage"),
  zValidator("json", z.object({ clientId: z.string().uuid() })),
  async (c) => {
    const user = c.get("user");
    const onuId = c.req.param("onuId");
    const { clientId } = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, clientId);
      await tx`UPDATE olt_onus SET client_id = ${clientId}, match_source = 'manual', updated_at = now() WHERE id = ${onuId}`;
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "onu.linked", entity: "olt_onu", entityId: onuId, diff: { clientId } });
    });
    return c.json({ ok: true });
  },
);

network.post("/olts/onus/:onuId/unlink", requirePermission("olt.manage"), async (c) => {
  const user = c.get("user");
  const onuId = c.req.param("onuId");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    await tx`UPDATE olt_onus SET client_id = NULL, match_source = 'unmatched', updated_at = now() WHERE id = ${onuId}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "onu.unlinked", entity: "olt_onu", entityId: onuId });
  });
  return c.json({ ok: true });
});

network.post(
  "/olts/onus/:onuId/control",
  requirePermission("olt.onu_control"),
  zValidator("json", z.object({ action: z.enum(["reboot", "enable", "disable"]) })),
  async (c) => {
    const user = c.get("user");
    const onuId = c.req.param("onuId");
    const { action } = c.req.valid("json");
    const { sql, kek } = c.get("deps");
    const { onu, access } = await tenantTx(sql, user, async (tx) => {
      const found = await loadOnuInfo(tx, user, onuId);
      // A restart cuts everyone behind the ONU, so the client it is linked to must be this user's own.
      if (found.linkedClientId) await assertClientInScope(tx, user, found.linkedClientId);
      return { onu: found, access: (await loadOltAccess(tx, user.tenantId, kek, found.oltId))[0] };
    });
    // Only a restart has a known command. Turning ONUs on and off is refused rather than faked.
    const failure = action !== "reboot" || !access
      ? "onu_reboot_unsupported"
      : await rebootOnu(access, onu.driver, onu);
    await tenantTx(sql, user, async (tx) => {
      if (!failure) await tx`UPDATE olts SET write_verified = true WHERE id = ${onu.oltId} AND write_verified IS NOT TRUE`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: failure ? `onu.${action}_failed` : `onu.${action}`,
        entity: "olt_onu",
        entityId: onuId,
        diff: { oltId: onu.oltId, oltName: onu.oltName, ponPort: onu.ponPort, onuIndex: onu.onuIndex, clientId: onu.clientId, ...(failure ? { reasonKey: failure } : {}) },
      });
    });
    if (failure) {
      const status = failure === "onu_reboot_unsupported" ? 400 : failure === "olt_unreachable" ? 502 : 409;
      return c.json({ title: `ONU ${action} was not done: ${failure}`, code: failure }, status);
    }
    return c.json({ ok: true, action });
  },
);

/** Puts the PPPoE users behind an ONU on its row; the first one fills the row's own client columns. */
function withOnuUsers<T extends Record<string, unknown>>(row: T, users: OnuUser[]) {
  const main = users[0];
  if (!main) return { ...row, users };
  return {
    ...row,
    users,
    clientAddress: main.clientId === row["clientId"] ? row["clientAddress"] : null,
    clientId: main.clientId,
    clientName: main.clientName,
    clientCode: main.clientCode,
    pppoeUsername: main.pppoeUsername,
    ipAddress: main.ipAddress ?? row["ipAddress"],
    routerMac: main.routerMac ?? row["routerMac"],
    routerVendor: main.routerMac ? main.routerVendor : row["routerVendor"],
    matchSource: main.clientId && row["clientId"] === main.clientId ? row["matchSource"] : main.clientId ? "caller_id_mac" : "unmatched",
  };
}

/** One ONU with everything the OLT gave, if this user may see its client. */
async function loadOnuInfo(tx: Tx, user: AuthUser, onuId: string) {
  if (!z.string().uuid().safeParse(onuId).success) throw new HTTPException(404, { message: "ONU not found" });
  const [row] = await tx<{
    id: string; oltId: string; oltName: string; oltStatus: string; ponType: string; driver: string | null;
    ponPort: string; onuIndex: number; macAddress: string | null; status: string; lastDownCause: string | null;
    clientId: string | null; [key: string]: unknown;
  }[]>`
    SELECT u.id, u.olt_id AS "oltId", o.name AS "oltName", o.status AS "oltStatus", o.pon_type AS "ponType",
           COALESCE(NULLIF(o.driver, 'auto'), o.detected_driver) AS driver, o.reseller_id AS "oltOwnerId",
           u.pon_port AS "ponPort", u.onu_index AS "onuIndex", u.mac_address AS "macAddress", u.serial_number AS "serialNumber",
           COALESCE(NULLIF(u.vendor, 'Unknown'), mac_vendor(u.mac_address)) AS vendor, u.vlan, u.status,
           u.ip_address AS "ipAddress", u.router_mac AS "routerMac", mac_vendor(u.router_mac) AS "routerVendor",
           u.rx_power_dbm AS "rxPowerDbm", u.tx_power_dbm AS "txPowerDbm",
           u.voltage_v::float AS "voltageV", u.temperature_c::float AS "temperatureC",
           COALESCE(u.distance_m, u.distance_meters) AS "distanceMeters",
           u.offline_reason AS "offlineReason", u.last_down_cause AS "lastDownCause",
           u.created_at AS "createdAt", COALESCE(u.last_synced_at, u.updated_at) AS "lastSyncedAt",
           u.client_id AS "clientId", cl.name AS "clientName", cl.code AS "clientCode", cl.pppoe_username::text AS "pppoeUsername"
    FROM olt_onus u
    JOIN olts o ON o.id = u.olt_id
    LEFT JOIN clients cl ON cl.id = u.client_id
    WHERE u.id = ${onuId}`;
  if (!row) throw new HTTPException(404, { message: "ONU not found" });
  const ownOlt = isResellerRole(user.role) && row["oltOwnerId"] === user.userId;
  const { ownerIds, subOnly } = ownOlt ? { ownerIds: null, subOnly: false } : await getResellerScopeIds(tx, user);
  const users = (await listOnuUsers(tx, { onuId }, { branchId: getBranchScope(user), ownerIds, subOnly })).get(onuId) ?? [];
  const shown = { ...withOnuUsers(row, users), linkedClientId: row.clientId };
  if (ownOlt) return shown;
  if (shown.clientId) await assertClientInScope(tx, user, shown.clientId);
  else if (isResellerRole(user.role)) throw new HTTPException(404, { message: "ONU not found" });
  return shown;
}

network.get("/olts/onus/:onuId", requirePermission("olt.view"), async (c) => {
  const user = c.get("user");
  const { oltStatus, status, lastDownCause, driver, linkedClientId: _linked, ...onu } = await tenantTx(c.get("deps").sql, user, (tx) => loadOnuInfo(tx, user, c.req.param("onuId")));
  const known = oltStatus === "online";
  return c.json({
    ...onu,
    runState: !known ? "unknown" : status === "online" ? "online" : "offline",
    downCause: known ? lastDownCause : "olt_pop_down",
    canReboot: canRebootOnu(driver) && user.permissions.has("olt.onu_control"),
  });
});

network.get("/olts/onus/:onuId/history", requirePermission("olt.view"), async (c) => {
  const onuId = c.req.param("onuId");
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT granularity, rx_power_dbm AS "rxPowerDbm", tx_power_dbm AS "txPowerDbm", recorded_at AS "recordedAt"
    FROM olt_optical_history WHERE onu_id = ${onuId} ORDER BY recorded_at DESC LIMIT 200`);
  return c.json({ items });
});

network.get("/olts/alerts", requirePermission("olt.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT na.id, na.olt_id AS "oltId", COALESCE(o.name, na.device_name) AS "oltName", na.onu_id AS "onuId",
           COALESCE(u.pon_port, na.pon_port) AS "ponPort",
           COALESCE(u.serial_number, u.mac_address, na.onu_label) AS "onuSerial",
           u.rx_power_dbm AS "rxPowerDbm",
           na.alert_type AS "alertType", na.severity, na.state,
           na.reason_key AS "messageKey", na.reason_text AS "reasonText",
           na.details, (na.state <> 'active') AS acknowledged,
           na.started_at AS "createdAt"
    FROM network_alerts na
    LEFT JOIN olts o ON o.id = na.olt_id
    LEFT JOIN olt_onus u ON u.id = na.onu_id
    WHERE na.category = 'olt' AND na.state IN ('active', 'acknowledged')
    ORDER BY na.started_at DESC LIMIT 100`);
  return c.json({ items });
});

/* ───────── Module 7: IP Log Server ───────── */
network.post(
  "/ip-logs/sessions",
  requirePermission("mikrotik.manage"),
  zValidator("json", z.object({
    routerId: z.string().uuid().optional(),
    pppoeUsername: z.string().trim().min(1),
    assignedIp: z.string().trim().min(7),
    macAddress: z.string().optional(),
    startedAt: z.coerce.date(),
    endedAt: z.coerce.date().optional(),
    terminateCause: z.string().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const id = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cl] = await tx<{ id: string }[]>`
        SELECT id FROM clients WHERE pppoe_username = ${b.pppoeUsername} AND deleted_at IS NULL`;
      const snap = await resolveSessionSnapshot(tx, user.tenantId, b.routerId ?? null, cl?.id ?? null, b.assignedIp);
      const [ins] = await tx<{ id: string }[]>`
        INSERT INTO ip_sessions (
          tenant_id, router_id, client_id, pppoe_username, assigned_ip, mac_address,
          public_ip, public_ip_mode, router_name, olt_id, olt_name, pon_port,
          started_at, ended_at, terminate_cause
        )
        VALUES (
          ${user.tenantId}, ${b.routerId ?? null}, ${cl?.id ?? null}, ${b.pppoeUsername},
          ${b.assignedIp}::inet, ${b.macAddress ?? null},
          ${snap.publicIp}::inet, ${snap.publicIpMode}, ${snap.routerName}, ${snap.oltId}, ${snap.oltName}, ${snap.ponPort},
          ${b.startedAt}, ${b.endedAt ?? null}, ${b.terminateCause ?? null}
        )
        RETURNING id`;
      return ins!.id;
    });
    return c.json({ id }, 201);
  },
);

network.get("/ip-logs/live", requirePermission("iplog.view"), async (c) => {
  const user = c.get("user");
  const q = c.req.query("q") ?? null;
  const data = await tenantTx(c.get("deps").sql, user, (tx) =>
    getIpLogLive(tx, user.tenantId, { q }),
  );
  return c.json(data);
});

network.get("/ip-logs/history", requirePermission("iplog.view"), async (c) => {
  const user = c.get("user");
  const page = Math.max(1, Number(c.req.query("page") ?? 1) || 1);
  const pageSize = pageSizeOf(c.req.query("pageSize"), 25);
  const order = orderBy({
    pppoe: "lower(e.pppoe_username)",
    name: "lower(cl.name)",
    ip: "e.assigned_ip::inet",
    publicIp: "e.public_ip::inet",
    mac: "upper(e.mac_address)",
    router: "lower(COALESCE(e.router_name, r.name))",
    olt: "lower(COALESCE(e.olt_name, o.name))",
    started: "e.started_at",
    ended: "e.ended_at",
    duration: "(e.ended_at - e.started_at)",
  }, c.req.query("sort"), c.req.query("dir"), "e.ended_at DESC, e.id");
  const routerId = c.req.query("routerId") || null;
  const oltId = c.req.query("oltId") || null;
  const from = c.req.query("from") || null;
  const to = c.req.query("to") || null;
  const q = c.req.query("q") || null;
  const data = await tenantTx(c.get("deps").sql, user, (tx) =>
    listIpLogHistory(tx, user.tenantId, { q, routerId, oltId, from, to, page, pageSize, orderBy: order }),
  );
  return c.json(data);
});

network.get("/ip-logs/reverse", requirePermission("iplog.view"), async (c) => {
  const user = c.get("user");
  const ip = (c.req.query("ip") ?? "").trim();
  const at = (c.req.query("at") ?? "").trim();
  if (!ip || !at) throw new HTTPException(400, { message: "ip and at query params are required" });
  const items = await tenantTx(c.get("deps").sql, user, (tx) =>
    reverseSearchIpLogs(tx, user.tenantId, user.userId, { ip, at }),
  );
  return c.json({ items });
});

network.get("/ip-logs/client/:clientId", requirePermission("iplog.view"), async (c) => {
  const clientId = c.req.param("clientId");
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id::text, host(assigned_ip) AS "assignedIp", host(public_ip) AS "publicIp",
           public_ip_mode AS "publicIpMode", mac_address AS "macAddress",
           router_name AS "routerName", olt_name AS "oltName", pon_port AS "ponPort",
           started_at AS "startedAt", NULL::timestamptz AS "endedAt", 'active' AS "terminateCause", false AS archived
    FROM open_sessions WHERE client_id = ${clientId}
    UNION ALL
    SELECT id::text, host(assigned_ip) AS "assignedIp", host(public_ip) AS "publicIp",
           public_ip_mode AS "publicIpMode", mac_address AS "macAddress",
           router_name AS "routerName", olt_name AS "oltName", pon_port AS "ponPort",
           started_at AS "startedAt", ended_at AS "endedAt", terminate_cause AS "terminateCause", false AS archived
    FROM ip_sessions WHERE client_id = ${clientId} AND ended_at IS NOT NULL
    UNION ALL
    SELECT id::text, host(assigned_ip) AS "assignedIp", host(public_ip) AS "publicIp",
           public_ip_mode AS "publicIpMode", mac_address AS "macAddress",
           router_name AS "routerName", olt_name AS "oltName", pon_port AS "ponPort",
           started_at AS "startedAt", ended_at AS "endedAt", terminate_cause AS "terminateCause", true AS archived
    FROM ip_sessions_archive WHERE client_id = ${clientId}
    ORDER BY "startedAt" DESC LIMIT 100`);
  return c.json({ items });
});

/* ───────── Feature 36: Auto Network Diagram (MikroTik -> OLT -> PON -> ONU) ───────── */
network.get("/network-diagram", requirePermission("olt.view"), async (c) => {
  const user = c.get("user");
  const branchId = user.role === "merchant" ? (c.req.query("branchId") || null) : getBranchScope(user);

  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const routers = await tx<{
      id: string;
      name: string;
      boardModel: string | null;
      status: string;
      branchId: string | null;
    }[]>`
      SELECT id, name, board_model AS "boardModel",
             status,
             branch_id AS "branchId"
      FROM routers
      WHERE (${branchId}::uuid IS NULL OR branch_id = ${branchId})
      ORDER BY name ASC`;

    const olts = await tx<{
      id: string;
      name: string;
      host: string;
      routerId: string | null;
      uplinkPort: string | null;
      brand: string;
      ponType: "epon" | "gpon" | "generic";
      status: string;
      branchId: string | null;
    }[]>`
      SELECT id, name, host, router_id AS "routerId", uplink_port AS "uplinkPort",
             brand, pon_type AS "ponType", status, branch_id AS "branchId"
      FROM olts
      WHERE (${branchId}::uuid IS NULL OR branch_id = ${branchId})
      ORDER BY created_at ASC`;

    const ponAggs = await tx<{
      oltId: string;
      ponPort: string;
      onlineCount: number;
      unknownCount: number;
      totalCount: number;
    }[]>`
      SELECT olt_id AS "oltId", pon_port AS "ponPort",
             COUNT(*) FILTER (WHERE status = 'online')::int AS "onlineCount",
             COUNT(*) FILTER (WHERE status = 'unknown')::int AS "unknownCount",
             COUNT(*)::int AS "totalCount"
      FROM olt_onus
      GROUP BY olt_id, pon_port
      ORDER BY pon_port ASC`;

    const alerts = await tx<{
      id: string;
      oltId: string;
      onuId: string | null;
      alertType: string;
      messageKey: string;
      createdAt: string;
    }[]>`
      SELECT id, olt_id AS "oltId", onu_id AS "onuId", alert_type AS "alertType",
             reason_key AS "messageKey", started_at AS "createdAt"
      FROM network_alerts
      WHERE state IN ('active', 'acknowledged') AND alert_type IN ('fiber_cut', 'olt_down', 'login_failed') AND olt_id IS NOT NULL
      ORDER BY started_at DESC LIMIT 30`;

    const ponByOlt = new Map<string, { ponPort: string; onlineCount: number; unknownCount: number; totalCount: number; capacity: number }[]>();
    for (const p of ponAggs) {
      const olt = olts.find((o) => o.id === p.oltId);
      const cap = olt?.ponType === "gpon" ? 128 : 64;
      const arr = ponByOlt.get(p.oltId) ?? [];
      arr.push({ ponPort: p.ponPort, onlineCount: p.onlineCount, unknownCount: p.unknownCount, totalCount: p.totalCount, capacity: cap });
      ponByOlt.set(p.oltId, arr);
    }

    const enrichedOlts = olts.map((o) => {
      const ponPorts = ponByOlt.get(o.id) ?? [];
      return {
        ...o,
        ponPorts,
        onlineOnus: ponPorts.reduce((s, p) => s + p.onlineCount, 0),
        unknownOnus: ponPorts.reduce((s, p) => s + p.unknownCount, 0),
        totalOnus: ponPorts.reduce((s, p) => s + p.totalCount, 0),
      };
    });

    const enrichedRouters = routers.map((r) => {
      const rOlts = enrichedOlts.filter((o) => o.routerId === r.id);
      const onlineOnus = rOlts.reduce((s, o) => s + o.onlineOnus, 0);
      const totalOnus = rOlts.reduce((s, o) => s + o.totalOnus, 0);
      const unknownOnus = rOlts.reduce((s, o) => s + o.unknownOnus, 0);
      return {
        ...r,
        oltCount: rOlts.length,
        onlineOnus,
        unknownOnus,
        offlineOnus: Math.max(0, totalOnus - onlineOnus - unknownOnus),
      };
    });

    return { routers: enrichedRouters, olts: enrichedOlts, alerts };
  });

  return c.json(data);
});

network.patch(
  "/network-diagram/connections",
  requirePermission("olt.manage"),
  zValidator("json", z.object({
    routerId: z.string().uuid(),
    links: z.array(z.object({
      oltId: z.string().uuid(),
      uplinkPort: z.string().trim().max(64).nullable(),
    })).min(1).max(100),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      for (const l of b.links) {
        await tx`
          UPDATE olts
          SET router_id = ${b.routerId}, uplink_port = ${l.uplinkPort || null}
          WHERE id = ${l.oltId}`;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "network.connections_updated",
        entity: "router",
        entityId: b.routerId,
        diff: { count: b.links.length },
      });
    });
    return c.json({ ok: true });
  },
);

network.get("/network-diagram/search", requirePermission("olt.view"), async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  if (!q) return c.json({ kind: "not_found" });

  const hit = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    // 1. Exact or partial PPPoE username match
    const [onu] = await tx<{
      onuId: string;
      oltId: string;
      routerId: string | null;
      ponPort: string;
      status: string;
      clientId: string;
      pppoeUsername: string;
    }[]>`
      SELECT u.id AS "onuId", u.olt_id AS "oltId", o.router_id AS "routerId",
             u.pon_port AS "ponPort", u.status, cl.id AS "clientId",
             cl.pppoe_username::text AS "pppoeUsername"
      FROM olt_onus u
      JOIN olts o ON o.id = u.olt_id
      JOIN clients cl ON cl.id = u.client_id OR upper(cl.last_caller_id_mac) = ANY(u.cpe_macs)
      WHERE cl.deleted_at IS NULL
        AND LOWER(cl.pppoe_username::text) = LOWER(${q})
      ORDER BY (upper(cl.last_caller_id_mac) = ANY(u.cpe_macs)) DESC NULLS LAST LIMIT 1`;
    if (onu) return { kind: "pppoe" as const, ...onu };

    // 2. OLT name search
    const [olt] = await tx<{ oltId: string; routerId: string | null; name: string }[]>`
      SELECT id AS "oltId", router_id AS "routerId", name
      FROM olts
      WHERE name ILIKE ${`%${q}%`}
      ORDER BY created_at ASC LIMIT 1`;
    if (olt) return { kind: "olt" as const, ...olt };

    // 3. Partial PPPoE fallback
    const [onuPart] = await tx<{
      onuId: string;
      oltId: string;
      routerId: string | null;
      ponPort: string;
      status: string;
      clientId: string;
      pppoeUsername: string;
    }[]>`
      SELECT u.id AS "onuId", u.olt_id AS "oltId", o.router_id AS "routerId",
             u.pon_port AS "ponPort", u.status, cl.id AS "clientId",
             cl.pppoe_username::text AS "pppoeUsername"
      FROM olt_onus u
      JOIN olts o ON o.id = u.olt_id
      JOIN clients cl ON cl.id = u.client_id OR upper(cl.last_caller_id_mac) = ANY(u.cpe_macs)
      WHERE cl.deleted_at IS NULL
        AND cl.pppoe_username::text ILIKE ${`%${q}%`}
      ORDER BY u.updated_at DESC LIMIT 1`;
    if (onuPart) return { kind: "pppoe" as const, ...onuPart };

    return { kind: "not_found" as const };
  });

  return c.json(hit);
});

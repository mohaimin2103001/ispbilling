import { isResellerRole } from "@isp/authz";
import { decrypt, encrypt, sha256Hex } from "@isp/crypto";
import {
  appendActivity,
  getHierarchyOverview,
  getIpLogLive,
  listIpLogHistory,
  normalizeRouterEndpoint,
  probeOltStaged,
  raiseOrUpdateNetworkAlert,
  resolveDefaultBranchId,
  resolveHierarchyPath,
  resolveOltConnectivityAlert,
  resolveSessionSnapshot,
  reverseSearchIpLogs,
  runRouterUserSync,
  snmpGetSystemInfo,
  syncOltOnus,
  tenantTx,
} from "@isp/db";
import { detectOltVendorProfile, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { getBranchScope, getResellerScopeIds, normalizeSearchQuery, requirePermission, sanitizeForReseller, SESSION_COOKIE } from "../middleware.js";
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
    const empBranchUid = isEmployee && empScope?.has_branches ? user.userId : null;
    const singleBranchScope = isEmployee && !empScope?.has_branches ? branchScope : null;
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
      WHERE eb.user_id IS NOT NULL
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

      if (user.role !== "merchant") {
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

network.post(
  "/hierarchy/zones",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    popId: z.string().uuid(),
    name: z.string().trim().min(1).max(80),
    note: z.string().trim().max(300).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [pop] = await tx`SELECT id FROM pops WHERE id = ${b.popId}`;
      if (!pop) throw new HTTPException(404, { message: "POP not found" });
      const [ins] = await tx<{ id: string; popId: string; name: string; note: string | null }[]>`
        INSERT INTO zones (tenant_id, pop_id, name, note)
        VALUES (${user.tenantId}, ${b.popId}, ${b.name}, ${b.note ?? null})
        RETURNING id, pop_id AS "popId", name, note`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "hierarchy.zone_created",
        entity: "zone",
        entityId: ins!.id,
        diff: { name: b.name, popId: b.popId },
      });
      return ins!;
    }).catch((e) => throwIfUniqueViolation(e, "A Zone with this name already exists under this POP."));
    return c.json(row, 201);
  },
);

network.patch(
  "/hierarchy/zones/:id",
  requirePermission("settings.manage"),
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
      const nextPop = b.popId ?? cur.pop_id;
      const [pop] = await tx<{ id: string; branch_id: string }[]>`
        SELECT id, branch_id FROM pops WHERE id = ${nextPop}`;
      if (!pop) throw new HTTPException(404, { message: "Target POP not found" });
      const nextName = b.name ?? cur.name;
      const nextNote = b.note !== undefined ? b.note : cur.note;
      const [upd] = await tx<{ id: string; popId: string; name: string; note: string | null }[]>`
        UPDATE zones SET pop_id = ${nextPop}, name = ${nextName}, note = ${nextNote}
        WHERE id = ${id}
        RETURNING id, pop_id AS "popId", name, note`;
      const moved = b.popId !== undefined && b.popId !== cur.pop_id;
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

network.delete("/hierarchy/zones/:id", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cur] = await tx<{ id: string; name: string }[]>`SELECT id, name FROM zones WHERE id = ${id}`;
    if (!cur) throw new HTTPException(404, { message: "Zone not found" });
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
  requirePermission("settings.manage"),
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
      const [ins] = await tx<{ id: string; zoneId: string; popId: string; name: string; note: string | null }[]>`
        INSERT INTO areas (tenant_id, pop_id, zone_id, name, note)
        VALUES (${user.tenantId}, ${zRow.pop_id}, ${b.zoneId}, ${b.name}, ${b.note ?? null})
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
  requirePermission("settings.manage"),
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

network.delete("/hierarchy/areas/:id", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cur] = await tx<{ id: string; name: string }[]>`SELECT id, name FROM areas WHERE id = ${id}`;
    if (!cur) throw new HTTPException(404, { message: "Area not found" });
    const [counts] = await tx<{ clients_cnt: string }[]>`
      SELECT COUNT(*)::text AS clients_cnt FROM clients WHERE area_id = ${id} AND deleted_at IS NULL`;
    const cCnt = Number(counts?.clients_cnt ?? 0);
    if (cCnt > 0) {
      throw new HTTPException(409, {
        message: `This Area has ${cCnt} clients. Move them first.`,
      });
    }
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
    return { pops, zones, areas, boxes };
  });
  return c.json(data);
});

network.get("/hierarchy/accounting", requirePermission("billing.view"), async (c) => {
  const user = c.get("user");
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
network.get("/routers", requirePermission("mikrotik.view"), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const { items, summary } = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const rows = await tx<Record<string, unknown>[]>`
      SELECT r.id, r.branch_id AS "branchId", br.name AS "branchName", r.pop_id AS "popId", r.name, r.host, r.api_port AS "apiPort",
             r.use_tls AS "useTls",
             host(r.nat_public_ip) AS "natPublicIp",
             r.username, r.board_model AS "boardModel", r.routeros_version AS "routerosVersion",
             r.sync_interval_minutes AS "syncIntervalMinutes", r.auto_heal AS "autoHeal",
             CASE WHEN r.last_sync_at IS NULL OR r.last_sync_status = 'never' THEN 'unknown' ELSE r.status END AS status,
             (COALESCE(r.poll_reachable, false) AND r.last_sync_at IS NOT NULL AND COALESCE(r.last_sync_status, 'never') <> 'never') AS "pollReachable",
             r.last_seen AS "lastSeen", r.last_sync_at AS "lastSyncAt", r.last_sync_status AS "lastSyncStatus",
             (SELECT COUNT(*)::int FROM clients cl WHERE cl.router_id = r.id AND cl.deleted_at IS NULL AND cl.approval_status = 'approved') AS "totalUsers",
             CASE WHEN r.poll_reachable IS FALSE OR r.last_sync_at IS NULL OR r.last_sync_status = 'never' THEN 0 ELSE (
               SELECT COUNT(*)::int FROM open_sessions os
               JOIN clients cl ON cl.id = os.client_id
               WHERE os.router_id = r.id AND cl.deleted_at IS NULL
             ) END AS "onlineUsers",
             CASE WHEN r.poll_reachable IS FALSE OR r.last_sync_at IS NULL OR r.last_sync_status = 'never' THEN (
               SELECT COUNT(*)::int FROM clients cl WHERE cl.router_id = r.id AND cl.deleted_at IS NULL AND cl.approval_status = 'approved'
             ) ELSE 0 END AS "unknownUsers",
             (SELECT COUNT(*)::int FROM router_ppp_profiles rp WHERE rp.router_id = r.id AND rp.selected_for_sync = true AND rp.package_id IS NOT NULL) AS "syncedPackageCount"
      FROM routers r
      LEFT JOIN branches br ON br.id = r.branch_id
      WHERE (${branchScope}::uuid IS NULL OR r.branch_id = ${branchScope})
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
    const created = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const branchId = await resolveDefaultBranchId(tx, user.tenantId, {
        explicitBranchId: b.branchId ?? null,
        userBranchId: branchScope,
      }).catch(() => {
        throw new HTTPException(400, { message: "Invalid branch" });
      });
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const [r] = await tx<{ id: string; status: string }[]>`
        INSERT INTO routers (tenant_id, branch_id, pop_id, name, host, api_port, username, use_tls, sync_interval_minutes, auto_heal, nat_public_ip, status, board_model, routeros_version)
        VALUES (${user.tenantId}, ${branchId}, ${b.popId ?? null}, ${b.name}, ${ep.host}, ${ep.port}, ${b.username}, ${useTls}, ${b.syncIntervalMinutes}, ${b.autoHeal}, ${b.natPublicIp ?? null}::inet, ${normalizedStatus}, ${b.boardModel ?? null}, ${b.routerosVersion ?? null})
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
      SELECT o.id, o.name, o.host, o.snmp_port AS "snmpPort",
             o.connection_method AS "connectionMethod", o.username,
             o.router_id AS "routerId", r.name AS "routerName",
             o.pop_id AS "popId", p.name AS "popName",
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
        AND (${allowedOltIds}::uuid[] IS NULL OR o.id = ANY(${allowedOltIds}::uuid[]))
      ORDER BY o.created_at DESC`;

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
    community: z.string().trim().min(1).max(128).optional(),
    username: z.string().trim().max(64).optional(),
    password: z.string().max(128).optional(),
  })),
  async (c) => {
    const b = c.req.valid("json");
    const port = b.port ?? b.snmpPort ?? (b.method === "telnet" ? 23 : 161);
    const res = await probeOltStaged({
      host: b.host,
      port,
      method: b.method,
      username: b.username,
      password: b.password,
      community: b.community ?? (b.method === "snmp" ? "public" : undefined),
      timeoutMs: 2500,
    });
    return c.json(res);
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
    const branchId = getBranchScope(user);
    const profile = detectOltVendorProfile(b.sysObjectId ?? undefined);
    if (b.expectedPonType && profile.ponType !== "generic" && profile.ponType !== b.expectedPonType) {
      throw new HTTPException(400, { message: `PON type mismatch: detected ${profile.ponType.toUpperCase()} (${profile.brand}), not ${b.expectedPonType.toUpperCase()}` });
    }
    const port = b.port ?? b.snmpPort ?? (b.connectionMethod === "telnet" ? 23 : 161);
    const communityPlain = b.community ?? "public";

    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const commEnc = encrypt(communityPlain, dek);
      const passEnc = b.password ? encrypt(b.password, dek) : null;
      const [ins] = await tx<{ id: string; name: string; brand: string; ponType: string; status: string }[]>`
        INSERT INTO olts (
          tenant_id, branch_id, pop_id, router_id, name, host, snmp_port, snmp_community_enc,
          connection_method, username, password_enc,
          sys_object_id, sys_descr, brand, pon_type, status
        )
        VALUES (
          ${user.tenantId}, ${branchId}, ${b.popId ?? null}, ${b.routerId},
          ${b.name}, ${b.host}, ${port}, ${commEnc},
          ${b.connectionMethod}, ${b.username ?? null}, ${passEnc},
          ${b.sysObjectId ?? null}, ${b.sysDescr ?? null}, ${profile.brand}, ${profile.ponType}, ${b.status}
        )
        RETURNING id, name, brand, pon_type AS "ponType", status`;

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "olt.created",
        entity: "olt",
        entityId: ins!.id,
        diff: { name: b.name, host: b.host, routerId: b.routerId, connectionMethod: b.connectionMethod, status: b.status },
      });

      // Run first full sync automatically; if OLT fails to respond, keep saved with last_sync_status = 'failed'
      const probe = await probeOltStaged({
        host: b.host,
        port,
        method: b.connectionMethod,
        username: b.username ?? undefined,
        password: b.password ?? undefined,
        community: communityPlain,
        timeoutMs: 2000,
      });
      if (probe.ok) {
        await tx`
          UPDATE olts
          SET status = 'online', sys_object_id = COALESCE(${probe.sysObjectId}, sys_object_id),
              sys_descr = COALESCE(${probe.sysDescr}, sys_descr),
              brand = ${probe.brand}, pon_type = ${probe.ponType},
              last_sync_at = now(), last_sync_status = 'done', last_sync_error = NULL
          WHERE id = ${ins!.id}`;
        await syncOltOnus(tx, user.tenantId, ins!.id, true, []);
      } else {
        await tx`
          UPDATE olts
          SET last_sync_at = now(), last_sync_status = 'failed', last_sync_error = ${probe.detail ?? "Sync failed"}
          WHERE id = ${ins!.id}`;
      }
      return { ...ins!, lastSyncStatus: probe.ok ? "done" : "failed", lastSyncError: probe.ok ? null : (probe.detail ?? "Sync failed") };
    });
    return c.json(row, 201);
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
      const resetFailures = Boolean(b.community || b.password);
      const r = await tx`
        UPDATE olts
        SET name = COALESCE(${b.name ?? null}, name),
            host = COALESCE(${b.host ?? null}, host),
            snmp_port = COALESCE(${nextPort}, snmp_port),
            connection_method = COALESCE(${b.connectionMethod ?? null}, connection_method),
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
        diff: { name: b.name, host: b.host, routerId: b.routerId, connectionMethod: b.connectionMethod },
      });
    });
    return c.json({ ok: true });
  },
);

network.post("/olts/:id/test", requirePermission("olt.view"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [olt] = await tx<{
      name: string;
      host: string;
      snmp_port: number;
      connection_method: "auto" | "snmp" | "telnet";
      username: string | null;
      snmp_community_enc: Buffer | null;
      password_enc: Buffer | null;
    }[]>`
      SELECT name, host, snmp_port, connection_method, username, snmp_community_enc, password_enc
      FROM olts WHERE id = ${id}`;
    if (!olt) throw new HTTPException(404, { message: "OLT not found" });
    const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
    const community = olt.snmp_community_enc ? decrypt(olt.snmp_community_enc, dek).toString("utf8") : "public";
    const password = olt.password_enc ? decrypt(olt.password_enc, dek).toString("utf8") : undefined;

    const probe = await probeOltStaged({
      host: olt.host,
      port: olt.snmp_port,
      method: olt.connection_method ?? "auto",
      username: olt.username ?? undefined,
      password,
      community,
      timeoutMs: 2500,
    });
    await tx`
      UPDATE olts
      SET status = ${probe.ok ? "online" : "failed"},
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
    const r = await tx`DELETE FROM olts WHERE id = ${id}`;
    if (!r.count) throw new HTTPException(404, { message: "OLT not found" });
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
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [olt] = await tx<{
      name: string;
      host: string;
      snmp_port: number;
      connection_method: "auto" | "snmp" | "telnet";
      username: string | null;
      snmp_community_enc: Buffer | null;
      password_enc: Buffer | null;
    }[]>`
      SELECT name, host, snmp_port, connection_method, username, snmp_community_enc, password_enc
      FROM olts WHERE id = ${id}`;
    if (!olt) throw new HTTPException(404, { message: "OLT not found" });
    const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
    const community = olt.snmp_community_enc ? decrypt(olt.snmp_community_enc, dek).toString("utf8") : "public";
    const password = olt.password_enc ? decrypt(olt.password_enc, dek).toString("utf8") : undefined;

    const probe = await probeOltStaged({
      host: olt.host,
      port: olt.snmp_port,
      method: olt.connection_method ?? "auto",
      username: olt.username ?? undefined,
      password,
      community,
      timeoutMs: 2500,
    });
    if (probe.ok) {
      await tx`
        UPDATE olts
        SET status = 'online', sys_object_id = COALESCE(${probe.sysObjectId}, sys_object_id),
            sys_descr = COALESCE(${probe.sysDescr}, sys_descr),
            brand = ${probe.brand}, pon_type = ${probe.ponType},
            consecutive_auth_failures = 0, last_sync_at = now(), last_sync_status = 'done', last_sync_error = NULL
        WHERE id = ${id}`;
      const syncRes = await syncOltOnus(tx, user.tenantId, id, true, []);
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "olt.synced",
        entity: "olt",
        entityId: id,
        diff: { status: "online", brand: probe.brand, found: syncRes.found, newCount: syncRes.newCount, goneCount: syncRes.goneCount },
      });
      return { ok: true, status: "online", ...syncRes };
    }
    const isAuthFail = probe.reasonKey === "bad_credentials";
    await tx`
      UPDATE olts
      SET status = ${isAuthFail ? "failed" : "offline"},
          consecutive_auth_failures = CASE WHEN ${isAuthFail}::boolean THEN consecutive_auth_failures + 1 ELSE consecutive_auth_failures END,
          last_sync_at = now(), last_sync_status = 'failed', last_sync_error = ${probe.detail ?? "Sync failed"}
      WHERE id = ${id}`;
    await syncOltOnus(tx, user.tenantId, id, false, []);
    if (isAuthFail) {
      await tx`
        INSERT INTO olt_alerts (tenant_id, olt_id, alert_type, message_key, details)
        VALUES (${user.tenantId}, ${id}, 'login_failed', 'olt_login_failed', ${tx.json({ error: probe.detail } as unknown as never)})`;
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
        details: { error: probe.detail ?? "Login failed" },
      });
    }
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "olt.sync_failed",
      entity: "olt",
      entityId: id,
      diff: { error: probe.detail, reasonKey: probe.reasonKey ?? "unreachable" },
    });
    return { ok: false, status: isAuthFail ? "failed" : "offline", error: probe.detail };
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
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    if (isRes) {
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

    const rows = await tx<Record<string, unknown>[]>`
      SELECT o.id, o.pon_port AS "ponPort", o.onu_index AS "onuIndex", o.mac_address AS "macAddress",
             o.serial_number AS "serialNumber", COALESCE(o.vendor, 'Unknown') AS vendor, o.vlan,
             COALESCE(host(os.assigned_ip), o.ip_address::text) AS "ipAddress",
             o.status, o.rx_power_dbm AS "rxPowerDbm", o.tx_power_dbm AS "txPowerDbm",
             o.weak_signal AS "weakSignal",
             COALESCE(o.distance_m, o.distance_meters) AS "distanceMeters",
             o.voltage_v AS "voltageV", o.temperature_c AS "temperatureC",
             o.onu_model AS "onuModel",
             COALESCE(cl.last_caller_id_mac, o.router_mac) AS "routerMac",
             COALESCE(cl.router_mac_vendor, o.router_vendor) AS "routerVendor",
             COALESCE(o.match_source, CASE WHEN o.client_id IS NOT NULL THEN 'manual' ELSE 'unmatched' END) AS "matchSource",
             COALESCE(o.offline_reason, o.last_down_cause) AS "offlineReason",
             COALESCE(o.is_extra_user, false) AS "isExtraUser",
             COALESCE(o.disabled_on_olt, false) AS "disabledOnOlt",
             COALESCE(o.last_synced_at, o.updated_at)::text AS "lastSyncedAt",
             o.last_down_cause AS "lastDownCause", o.client_id AS "clientId",
             cl.code AS "clientCode", cl.name AS "clientName", cl.address AS "clientAddress",
             cl.pppoe_username AS "pppoeUsername"
      FROM olt_onus o
      LEFT JOIN clients cl ON cl.id = o.client_id
      LEFT JOIN LATERAL (
        SELECT assigned_ip FROM open_sessions WHERE client_id = cl.id ORDER BY last_seen_at DESC LIMIT 1
      ) os ON true
      WHERE o.olt_id = ${oltId}
        AND (${branchScope}::uuid IS NULL OR cl.branch_id = ${branchScope} OR o.client_id IS NULL)
        AND (${ownerIds}::uuid[] IS NULL OR (o.client_id IS NOT NULL AND (cl.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND cl.reseller_id = ANY(${ownerIds}::uuid[]) AND cl.sub_reseller_id IS NULL))))
        AND (${matched ?? null}::text IS NULL
             OR (${matched ?? ""} = 'true' AND o.client_id IS NOT NULL)
             OR (${matched ?? ""} = 'false' AND o.client_id IS NULL))
        AND (${extra ?? null}::text IS NULL
             OR (${extra ?? ""} = 'true' AND COALESCE(o.is_extra_user, false) = true)
             OR (${extra ?? ""} = 'false' AND COALESCE(o.is_extra_user, false) = false))
        AND (
          ${like}::text IS NULL
          OR o.pon_port ILIKE ${like}
          OR COALESCE(o.mac_address, '') ILIKE ${like}
          OR COALESCE(o.router_mac, '') ILIKE ${like}
          OR COALESCE(o.serial_number, '') ILIKE ${like}
          OR COALESCE(cl.pppoe_username::text, '') ILIKE ${like}
          OR COALESCE(cl.name, '') ILIKE ${like}
          OR LOWER(COALESCE(cl.code, '')) = LOWER(${norm})
          OR (${sq.allowPhoneSubstr}::boolean AND COALESCE(cl.phone, '') LIKE ${normLike})
          OR (NOT ${sq.allowPhoneSubstr}::boolean AND COALESCE(cl.phone, '') = ${norm})
        )
      ORDER BY o.pon_port, o.onu_index`;
    const mapped = rows.map((r) => ({
      ...r,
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
      extraCount: cnt?.extraCount ?? 0,
      activeCount: cnt?.activeCount ?? 0,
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
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [row] = await tx<{
        id: string;
        olt_id: string;
        olt_name: string;
        brand: string;
        write_verified: boolean;
        pon_port: string;
        onu_index: number;
      }[]>`
        SELECT u.id, u.olt_id, o.name AS olt_name, o.brand, COALESCE(o.write_verified, false) AS write_verified, u.pon_port, u.onu_index
        FROM olt_onus u
        JOIN olts o ON o.id = u.olt_id
        WHERE u.id = ${onuId}`;
      if (!row) throw new HTTPException(404, { message: "ONU not found" });
      if (!row.write_verified) {
        throw new HTTPException(400, {
          message: `Unverified OLT vendor (${row.brand}): ONU ${action} is disabled until verified on real hardware`,
        });
      }
      if (action === "disable" || action === "enable") {
        await tx`UPDATE olt_onus SET disabled_on_olt = ${action === "disable"}, updated_at = now() WHERE id = ${onuId}`;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: `onu.${action}`,
        entity: "olt_onu",
        entityId: onuId,
        diff: { oltId: row.olt_id, oltName: row.olt_name, ponPort: row.pon_port, onuIndex: row.onu_index },
      });
      return { ok: true, action };
    });
    return c.json(out);
  },
);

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
  const pageSize = Math.min(100, Math.max(1, Number(c.req.query("pageSize") ?? 25) || 25));
  const routerId = c.req.query("routerId") || null;
  const oltId = c.req.query("oltId") || null;
  const from = c.req.query("from") || null;
  const to = c.req.query("to") || null;
  const q = c.req.query("q") || null;
  const data = await tenantTx(c.get("deps").sql, user, (tx) =>
    listIpLogHistory(tx, user.tenantId, { q, routerId, oltId, from, to, page, pageSize }),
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
             CASE WHEN last_sync_at IS NULL OR last_sync_status = 'never' THEN 'unknown' ELSE status END AS status,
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
      totalCount: number;
    }[]>`
      SELECT olt_id AS "oltId", pon_port AS "ponPort",
             COUNT(*) FILTER (WHERE status = 'online')::int AS "onlineCount",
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

    const ponByOlt = new Map<string, { ponPort: string; onlineCount: number; totalCount: number; capacity: number }[]>();
    for (const p of ponAggs) {
      const olt = olts.find((o) => o.id === p.oltId);
      const cap = olt?.ponType === "gpon" ? 128 : 64;
      const arr = ponByOlt.get(p.oltId) ?? [];
      arr.push({ ponPort: p.ponPort, onlineCount: p.onlineCount, totalCount: p.totalCount, capacity: cap });
      ponByOlt.set(p.oltId, arr);
    }

    const enrichedOlts = olts.map((o) => {
      const ponPorts = ponByOlt.get(o.id) ?? [];
      return {
        ...o,
        ponPorts,
        onlineOnus: ponPorts.reduce((s, p) => s + p.onlineCount, 0),
        totalOnus: ponPorts.reduce((s, p) => s + p.totalCount, 0),
      };
    });

    const enrichedRouters = routers.map((r) => {
      const rOlts = enrichedOlts.filter((o) => o.routerId === r.id);
      const onlineOnus = rOlts.reduce((s, o) => s + o.onlineOnus, 0);
      const totalOnus = rOlts.reduce((s, o) => s + o.totalOnus, 0);
      return {
        ...r,
        oltCount: rOlts.length,
        onlineOnus,
        offlineOnus: Math.max(0, totalOnus - onlineOnus),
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
      JOIN clients cl ON cl.id = u.client_id
      WHERE cl.deleted_at IS NULL
        AND LOWER(cl.pppoe_username::text) = LOWER(${q})
      LIMIT 1`;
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
      JOIN clients cl ON cl.id = u.client_id
      WHERE cl.deleted_at IS NULL
        AND cl.pppoe_username::text ILIKE ${`%${q}%`}
      ORDER BY u.updated_at DESC LIMIT 1`;
    if (onuPart) return { kind: "pppoe" as const, ...onuPart };

    return { kind: "not_found" as const };
  });

  return c.json(hit);
});

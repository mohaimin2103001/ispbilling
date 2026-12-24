import { isResellerRole } from "@isp/authz";
import { encrypt } from "@isp/crypto";
import { keepDeleted,
  appendActivity,
  blacklistRouterUsers,
  bulkPushClientsLive,
  classifyRouterErrorReason,
  createProfileOnRouterLive,
  enqueue,
  fetchRouterProfilesLive,
  fetchRouterSyncPreviewLive,
  importSelectedRouterUsersLive,
  listRouterBlacklist,
  normalizeRouterEndpoint,
  previewBulkPushLive,
  pushClientSecretLive,
  removeClientSecretLive,
  resolveDefaultBranchId,
  RouterOsError,
  selectivePackageSyncLive,
  syncRouterUsersLive,
  tenantTx,
  testEditedRouterConnection,
  testLiveRouterConnection,
  testUnsavedRouterConnection,
  unblacklistRouterUser,
} from "@isp/db";
import { takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { assertClientsInScope } from "../lib/reseller.js";
import { requirePermission } from "../middleware.js";
import { tenantDek } from "../secrets.js";

export const mikrotik = new Hono<AppEnv>();

function mapRouterOsHttpError(e: unknown): never {
  if (e instanceof HTTPException) throw e;
  if (e instanceof RouterOsError) {
    const c = classifyRouterErrorReason(e.reasonKey, e.message);
    throw new HTTPException(502, { message: c.reasonText || e.message });
  }
  if (e instanceof Error && e.message === "router not found") {
    throw new HTTPException(404, { message: "router not found" });
  }
  throw e;
}

/* ───────── Milestone 1: Live RouterOS API Endpoints ───────── */

mikrotik.post(
  "/routers/test-connection",
  requirePermission("mikrotik.view"),
  zValidator("json", z.object({
    routerId: z.string().uuid().optional(),
    host: z.string().trim().min(1).max(255),
    apiPort: z.number().int().min(1).max(65535).default(8728),
    username: z.string().trim().min(1).max(64),
    password: z.string().max(128).default(""),
    useSavedPassword: z.boolean().default(false),
    useTls: z.boolean().optional(),
  })),
  async (c) => {
    const b = c.req.valid("json");
    const ep = normalizeRouterEndpoint(b.host, b.apiPort);
    const useTls = b.useTls ?? ep.port === 8729;
    if (b.routerId && (b.useSavedPassword || !b.password)) {
      const user = c.get("user");
      const res = await tenantTx(c.get("deps").sql, user, (tx) =>
        testEditedRouterConnection(tx, user.tenantId, b.routerId!, c.get("deps").kek, {
          host: ep.host,
          port: ep.port,
          username: b.username,
          password: b.password,
          useTls,
        }),
      ).catch(mapRouterOsHttpError);
      return c.json(res);
    }
    const res = await testUnsavedRouterConnection({
      host: ep.host,
      port: ep.port,
      username: b.username,
      password: b.password,
      useTls,
      timeoutMs: 3000,
    });
    return c.json(res);
  },
);

mikrotik.patch(
  "/routers/:id",
  requirePermission("mikrotik.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(80).optional(),
    host: z.string().trim().min(1).max(255).optional(),
    apiPort: z.number().int().min(1).max(65535).optional(),
    username: z.string().trim().min(1).max(64).optional(),
    password: z.string().max(128).optional(),
    syncIntervalMinutes: z.union([z.literal(1), z.literal(5), z.literal(10), z.literal(30)]).optional(),
    autoHeal: z.boolean().optional(),
    useTls: z.boolean().optional(),
    natPublicIp: z.string().trim().min(7).max(45).nullable().optional(),
    popId: z.string().uuid().nullable().optional(),
    branchId: z.string().uuid().optional(),
    status: z.enum(["connected", "failed", "unknown"]).optional(),
    boardModel: z.string().max(120).nullable().optional(),
    routerosVersion: z.string().max(80).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const routerId = c.req.param("id");
    const b = c.req.valid("json");
    const ep = b.host ? normalizeRouterEndpoint(b.host, b.apiPort ?? 8728) : null;
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cur] = await tx`SELECT id FROM routers WHERE id = ${routerId}`;
      if (!cur) throw new HTTPException(404, { message: "router not found" });
      let pwEnc: Buffer | null = null;
      if (b.password !== undefined) {
        const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
        pwEnc = encrypt(b.password, dek);
      }
      let nextBranchId: string | null = null;
      if (b.branchId && !isResellerRole(user.role)) {
        nextBranchId = await resolveDefaultBranchId(tx, user.tenantId, { explicitBranchId: b.branchId }).catch(() => {
          throw new HTTPException(400, { message: "Invalid branch" });
        });
      }
      await tx`
        UPDATE routers SET
          name = COALESCE(${b.name ?? null}, name),
          branch_id = COALESCE(${nextBranchId}::uuid, branch_id),
          host = COALESCE(${ep ? ep.host : null}, host),
          api_port = COALESCE(${ep && !b.apiPort ? ep.port : (b.apiPort ?? null)}, api_port),
          username = COALESCE(${b.username ?? null}, username),
          password_enc = COALESCE(${pwEnc}, password_enc),
          sync_interval_minutes = COALESCE(${b.syncIntervalMinutes ?? null}, sync_interval_minutes),
          auto_heal = COALESCE(${b.autoHeal ?? null}, auto_heal),
          use_tls = COALESCE(${b.useTls ?? null}, use_tls),
          nat_public_ip = CASE WHEN ${b.natPublicIp !== undefined}::boolean THEN ${b.natPublicIp ?? null}::inet ELSE nat_public_ip END,
          status = COALESCE(${b.status ?? null}, status),
          board_model = COALESCE(${b.boardModel ?? null}, board_model),
          routeros_version = COALESCE(${b.routerosVersion ?? null}, routeros_version)
        WHERE id = ${routerId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "router.updated",
        entity: "router",
        entityId: routerId,
      });
    });
    return c.json({ ok: true });
  },
);

mikrotik.get("/routers/:id/delete-preview", requirePermission("mikrotik.manage"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  const preview = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [r] = await tx<{ id: string; name: string }[]>`SELECT id, name FROM routers WHERE id = ${routerId}`;
    if (!r) throw new HTTPException(404, { message: "router not found" });
    const [clRow] = await tx<{ cnt: number }[]>`
      SELECT COUNT(*)::int AS cnt FROM clients WHERE router_id = ${routerId} AND deleted_at IS NULL`;
    const [pkRow] = await tx<{ cnt: number }[]>`
      SELECT COUNT(DISTINCT package_id)::int AS cnt FROM router_ppp_profiles
      WHERE router_id = ${routerId} AND package_id IS NOT NULL`;
    return {
      routerId: r.id,
      routerName: r.name,
      clientCount: clRow?.cnt ?? 0,
      packageCount: pkRow?.cnt ?? 0,
    };
  });
  return c.json(preview);
});

mikrotik.delete("/routers/:id", requirePermission("mikrotik.manage"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  const mode = c.req.query("mode") ?? "";
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [r] = await tx<{ id: string; name: string }[]>`
      SELECT id, name FROM routers WHERE id = ${routerId}`;
    if (!r) throw new HTTPException(404, { message: "router not found" });

    const [clRow] = await tx<{ cnt: number }[]>`
      SELECT COUNT(*)::int AS cnt FROM clients WHERE router_id = ${routerId} AND deleted_at IS NULL`;
    if ((clRow?.cnt ?? 0) > 0) {
      throw new HTTPException(409, {
        message: `Cannot delete MikroTik "${r.name}": ${clRow!.cnt} client(s) are still linked to this router. Reassign or remove them first.`,
      });
    }

    const linkedPkgs = await tx<{ package_id: string }[]>`
      SELECT DISTINCT package_id FROM router_ppp_profiles
      WHERE router_id = ${routerId} AND package_id IS NOT NULL`;
    if (linkedPkgs.length > 0 && mode !== "delete_packages" && mode !== "keep_unlinked") {
      throw new HTTPException(409, {
        message: `MikroTik "${r.name}" has ${linkedPkgs.length} linked package(s). Choose whether to delete them or keep them marked "No MikroTik".`,
      });
    }

    const pkgIds = linkedPkgs.map((p) => p.package_id);
    const goingPkgs = mode === "delete_packages" && pkgIds.length
      ? (await tx<{ id: string }[]>`
          SELECT p.id FROM packages p WHERE p.id = ANY(${pkgIds}::uuid[])
            AND NOT EXISTS (SELECT 1 FROM clients cl WHERE cl.package_id = p.id)
            AND NOT EXISTS (SELECT 1 FROM router_ppp_profiles rp WHERE rp.package_id = p.id AND rp.router_id <> ${routerId})`).map((p) => p.id)
      : [];
    await keepDeleted(tx, user.tenantId, user.userId, {
      section: "mikrotik", table: "routers", id: routerId, name: r.name,
      also: [{ table: "packages", ids: goingPkgs }],
      children: [{ table: "router_ppp_profiles", column: "router_id" }, { table: "reseller_packages", column: "router_id" }],
    });
    await tx`DELETE FROM router_ppp_profiles WHERE router_id = ${routerId}`;
    if (mode === "delete_packages" && pkgIds.length > 0) {
      await tx`
        DELETE FROM packages p
        WHERE p.id = ANY(${pkgIds}::uuid[])
          AND NOT EXISTS (SELECT 1 FROM clients cl WHERE cl.package_id = p.id)
          AND NOT EXISTS (SELECT 1 FROM router_ppp_profiles rp WHERE rp.package_id = p.id)`;
    }
    await tx`UPDATE clients SET router_id = NULL WHERE router_id = ${routerId}`;
    await tx`DELETE FROM routers WHERE id = ${routerId}`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "router.deleted",
      entity: "router",
      entityId: routerId,
      diff: { name: r.name, mode: mode || "none", linkedPackageCount: linkedPkgs.length },
    });
  });
  return c.json({ ok: true });
});

mikrotik.post("/routers/:id/sync-mac-live", requirePermission("mikrotik.sync"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const macClients = await tx<{ id: string }[]>`
      SELECT id FROM clients
      WHERE deleted_at IS NULL AND is_mac_user = true AND (router_id IS NULL OR router_id = ${routerId})`;
    let pushed = 0;
    let failed = 0;
    for (const cl of macClients) {
      await tx`UPDATE clients SET router_id = ${routerId} WHERE id = ${cl.id} AND router_id IS NULL`;
      try {
        const r = await pushClientSecretLive(tx, user.tenantId, cl.id, c.get("deps").kek);
        if (r.pushed) pushed++;
        else failed++;
      } catch {
        failed++;
      }
    }
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "router.sync_mac_live",
      entity: "router",
      entityId: routerId,
      diff: { pushed, failed },
    });
    return { pushed, failed };
  });
  return c.json(res);
});

mikrotik.post("/routers/:id/test-live", requirePermission("mikrotik.view"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const out = await testLiveRouterConnection(tx, user.tenantId, routerId, c.get("deps").kek);
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "router.tested",
      entity: "router",
      entityId: routerId,
      diff: { ok: out.ok, reasonKey: out.ok ? "ok" : out.reasonKey },
    });
    return out;
  });
  return c.json(res);
});

mikrotik.get("/routers/:id/profiles-live", requirePermission("mikrotik.view"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  const res = await tenantTx(c.get("deps").sql, user, (tx) =>
    fetchRouterProfilesLive(tx, user.tenantId, routerId, c.get("deps").kek),
  ).catch(mapRouterOsHttpError);
  return c.json(res);
});

mikrotik.post(
  "/routers/:id/sync-packages-live",
  requirePermission("mikrotik.sync"),
  zValidator("json", z.object({
    profiles: z.array(z.object({
      profileName: z.string().trim().min(1).max(80),
      aliasName: z.string().trim().max(80).optional(),
      priceTaka: z.number().nonnegative().default(500),
      realSpeedMbps: z.number().int().positive().optional(),
      displaySpeedMbps: z.number().int().positive().optional(),
    })).min(1),
  })),
  async (c) => {
    const user = c.get("user");
    const routerId = c.req.param("id");
    const { profiles } = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, (tx) =>
      selectivePackageSyncLive(
        tx,
        user.tenantId,
        routerId,
        user.userId,
        profiles.map((p) => ({
          profileName: p.profileName,
          ...(p.aliasName !== undefined ? { aliasName: p.aliasName } : {}),
          pricePaisa: takaToPaisa(p.priceTaka),
          ...(p.realSpeedMbps !== undefined ? { realSpeedMbps: p.realSpeedMbps } : {}),
          ...(p.displaySpeedMbps !== undefined ? { displaySpeedMbps: p.displaySpeedMbps } : {}),
        })),
      ),
    );
    return c.json(res);
  },
);

mikrotik.post("/routers/:id/sync-users-live", requirePermission("mikrotik.sync"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  const res = await tenantTx(c.get("deps").sql, user, (tx) =>
    syncRouterUsersLive(tx, user.tenantId, routerId, user.userId, c.get("deps").kek),
  ).catch((e: Error) => {
    if (e.message === "sync_packages_first") {
      throw new HTTPException(400, { message: "Sync packages first." });
    }
    mapRouterOsHttpError(e);
  });
  return c.json(res);
});

mikrotik.post(
  "/clients/:id/push-secret",
  requirePermission("mikrotik.sync"),
  zValidator("json", z.object({ clearActiveSession: z.boolean().default(false) }).optional()),
  async (c) => {
    const user = c.get("user");
    const clientId = c.req.param("id");
    const body = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
      let pushed = false;
      let reasonKey: string | undefined;
      let pushStatus: "pushed" | "queued_unreachable" | "no_router" = "no_router";
      try {
        const out = await pushClientSecretLive(tx, user.tenantId, clientId, c.get("deps").kek, {
          clearActiveSession: body?.clearActiveSession ?? false,
        });
        pushed = out.pushed;
        reasonKey = out.reasonKey;
        pushStatus = out.pushed ? "pushed" : (out.reasonKey === "no_router_assigned" ? "no_router" : "queued_unreachable");
      } catch (err) {
        pushed = false;
        reasonKey = err instanceof Error ? err.message : "router_unreachable";
        pushStatus = "queued_unreachable";
        await enqueue(tx, user.tenantId, "net.recreate_secret", { clientId, reason: "manual_resync_retry" });
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "client.mikrotik_resync",
        entity: "client",
        entityId: clientId,
        diff: { pushed, pushStatus, reasonKey: reasonKey ?? null },
      });
      return { ok: true, pushed, pushStatus, reasonKey };
    });
    return c.json(res);
  },
);

mikrotik.post("/clients/:id/clear-session", requirePermission("clients.session_clear"), async (c) => {
  const user = c.get("user");
  const clientId = c.req.param("id");
  const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const out = await pushClientSecretLive(tx, user.tenantId, clientId, c.get("deps").kek, {
      clearActiveSession: true,
    });
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "client.session_cleared",
      entity: "client",
      entityId: clientId,
    });
    return out;
  }).catch(mapRouterOsHttpError);
  return c.json(res);
});

mikrotik.post("/clients/:id/remove-secret", requirePermission("mikrotik.sync"), async (c) => {
  const user = c.get("user");
  const clientId = c.req.param("id");
  const res = await tenantTx(c.get("deps").sql, user, (tx) =>
    removeClientSecretLive(tx, user.tenantId, clientId, c.get("deps").kek),
  ).catch(mapRouterOsHttpError);
  return c.json(res);
});

/* ───────── Part 15: Select Clients & Blacklist + Part 7: Unknown Client Push ───────── */

mikrotik.get("/routers/:id/sync-preview", requirePermission("mikrotik.sync"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  const res = await tenantTx(c.get("deps").sql, user, (tx) =>
    fetchRouterSyncPreviewLive(tx, user.tenantId, routerId, c.get("deps").kek),
  ).catch(mapRouterOsHttpError);
  return c.json(res);
});

mikrotik.post(
  "/routers/:id/select-clients-import",
  requirePermission("mikrotik.sync"),
  zValidator("json", z.object({
    usernames: z.array(z.string().trim().min(1)).min(1).max(2000),
    expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    codes: z.record(z.string(), z.string().trim().max(40)).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const routerId = c.req.param("id");
    const b = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, (tx) =>
      importSelectedRouterUsersLive(tx, user.tenantId, routerId, user.userId, c.get("deps").kek, b),
    ).catch((e: Error) => {
      if (e.message === "sync_packages_first") throw new HTTPException(400, { message: "Sync packages first." });
      mapRouterOsHttpError(e);
    });
    return c.json(res, 201);
  },
);

mikrotik.get("/routers/:id/blacklist", requirePermission("mikrotik.view"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  const items = await tenantTx(c.get("deps").sql, user, (tx) =>
    listRouterBlacklist(tx, user.tenantId, routerId),
  );
  return c.json({ items });
});

mikrotik.post(
  "/routers/:id/blacklist",
  requirePermission("mikrotik.sync"),
  zValidator("json", z.object({ usernames: z.array(z.string().trim().min(1)).min(1).max(2000), reason: z.string().max(200).optional() })),
  async (c) => {
    const user = c.get("user");
    const routerId = c.req.param("id");
    const b = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, (tx) =>
      blacklistRouterUsers(tx, user.tenantId, routerId, user.userId, b.usernames, b.reason),
    );
    return c.json(res, 201);
  },
);

mikrotik.delete("/routers/:id/blacklist/:username", requirePermission("mikrotik.sync"), async (c) => {
  const user = c.get("user");
  const res = await tenantTx(c.get("deps").sql, user, (tx) =>
    unblacklistRouterUser(tx, user.tenantId, c.req.param("id"), decodeURIComponent(c.req.param("username"))),
  );
  return c.json(res);
});

mikrotik.get("/unknown-clients", requirePermission("mikrotik.view"), async (c) => {
  const user = c.get("user");
  const q = c.req.query("q") || null;
  const packageId = c.req.query("packageId") || null;
  const popId = c.req.query("popId") || null;
  const zoneId = c.req.query("zoneId") || null;
  const areaId = c.req.query("areaId") || null;
  const ownerId = c.req.query("ownerId") || null;

  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const baseWhere = await tx<{
      id: string;
      code: string;
      name: string;
      phone: string;
      pppoeUsername: string;
      packageId: string;
      packageName: string;
      mikrotikProfile: string;
      popId: string | null;
      popName: string | null;
      zoneId: string | null;
      zoneName: string | null;
      areaId: string | null;
      areaName: string | null;
      resellerId: string | null;
      subResellerId: string | null;
      ownerId: string | null;
      ownerName: string;
      isMacUser: boolean;
      status: string;
    }[]>`
      SELECT c.id, c.code, c.name, c.phone, COALESCE(c.pppoe_username::text, c.mac_address, c.code) AS "pppoeUsername",
             c.package_id AS "packageId", pk.name AS "packageName", pk.mikrotik_profile AS "mikrotikProfile",
             c.pop_id AS "popId", pop.name AS "popName",
             c.zone_id AS "zoneId", z.name AS "zoneName",
             c.area_id AS "areaId", a.name AS "areaName",
             c.reseller_id AS "resellerId", c.sub_reseller_id AS "subResellerId",
             COALESCE(c.sub_reseller_id, c.reseller_id) AS "ownerId",
             COALESCE(sr.name, rs.name, 'Merchant') AS "ownerName",
             COALESCE(c.is_mac_user, false) AS "isMacUser",
             c.status
      FROM clients c
      JOIN packages pk ON pk.id = c.package_id
      LEFT JOIN pops pop ON pop.id = c.pop_id
      LEFT JOIN zones z ON z.id = c.zone_id
      LEFT JOIN areas a ON a.id = c.area_id
      LEFT JOIN users rs ON rs.id = c.reseller_id
      LEFT JOIN users sr ON sr.id = c.sub_reseller_id
      WHERE c.tenant_id = ${user.tenantId}
        AND c.deleted_at IS NULL
        AND c.router_id IS NULL
      ORDER BY c.created_at DESC`;

    const packagesPresentMap = new Map<string, { id: string; name: string; count: number }>();
    const ownersPresentMap = new Map<string, string>();
    for (const r of baseWhere) {
      const pEntry = packagesPresentMap.get(r.packageId) ?? { id: r.packageId, name: r.packageName, count: 0 };
      pEntry.count++;
      packagesPresentMap.set(r.packageId, pEntry);
      if (r.ownerId) ownersPresentMap.set(r.ownerId, r.ownerName);
    }

    const filtered = baseWhere.filter((r) => {
      if (packageId && r.packageId !== packageId) return false;
      if (popId && r.popId !== popId) return false;
      if (zoneId && r.zoneId !== zoneId) return false;
      if (areaId && r.areaId !== areaId) return false;
      if (ownerId && (ownerId === "merchant" ? r.ownerId !== null : r.ownerId !== ownerId)) return false;
      if (q) {
        const needle = q.toLowerCase();
        if (
          !r.code.toLowerCase().includes(needle) &&
          !(r.pppoeUsername ?? "").toLowerCase().includes(needle) &&
          !r.name.toLowerCase().includes(needle)
        ) {
          return false;
        }
      }
      return true;
    });

    return {
      totalUnknown: baseWhere.length,
      items: filtered,
      packages: [...packagesPresentMap.values()],
      owners: [...ownersPresentMap.entries()].map(([id, name]) => ({ id, name })),
    };
  });
  return c.json(out);
});

/** What a bulk push would change on the router. Reads only. */
mikrotik.post(
  "/routers/:id/push-preview",
  requirePermission("mikrotik.sync"),
  zValidator("json", z.object({ clientIds: z.array(z.string().uuid()).max(10_000).optional() })),
  async (c) => {
    const user = c.get("user");
    const { clientIds } = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientsInScope(tx, user, clientIds);
      return previewBulkPushLive(tx, user.tenantId, c.req.param("id"), c.get("deps").kek, clientIds);
    }).catch(mapRouterOsHttpError);
    return c.json(res);
  },
);

// The list is required: a push must never fall back to "everyone".
mikrotik.post(
  "/routers/:id/bulk-push",
  requirePermission("mikrotik.sync"),
  zValidator("json", z.object({ clientIds: z.array(z.string().uuid()).min(1).max(10_000) })),
  async (c) => {
    const user = c.get("user");
    const routerId = c.req.param("id");
    const { clientIds } = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientsInScope(tx, user, clientIds);
      return bulkPushClientsLive(tx, user.tenantId, routerId, user.userId, c.get("deps").kek, clientIds);
    }).catch(mapRouterOsHttpError);
    return c.json(res);
  },
);

mikrotik.post(
  "/routers/:id/create-profile",
  requirePermission("mikrotik.manage"),
  zValidator("json", z.object({ packageId: z.string().uuid() })),
  async (c) => {
    const user = c.get("user");
    const routerId = c.req.param("id");
    const { packageId } = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const out = await createProfileOnRouterLive(tx, user.tenantId, routerId, packageId, c.get("deps").kek);
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "router.profile_created",
        entity: "router",
        entityId: routerId,
        diff: { packageId, profileName: out.profileName, rateLimit: out.rateLimit },
      });
      return out;
    }).catch(mapRouterOsHttpError);
    return c.json(res, 201);
  },
);

mikrotik.post(
  "/routers/:id/map-package",
  requirePermission("mikrotik.manage"),
  zValidator("json", z.object({ packageId: z.string().uuid(), routerProfileName: z.string().trim().min(1).max(80) })),
  async (c) => {
    const user = c.get("user");
    const { packageId, routerProfileName } = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`UPDATE packages SET mikrotik_profile = ${routerProfileName} WHERE id = ${packageId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "package.mapped_router_profile",
        entity: "package",
        entityId: packageId,
        diff: { routerProfileName },
      });
    });
    return c.json({ ok: true });
  },
);

mikrotik.patch(
  "/routers/:id/auto-heal",
  requirePermission("mikrotik.manage"),
  zValidator("json", z.object({ autoHeal: z.boolean() })),
  async (c) => {
    const user = c.get("user");
    const routerId = c.req.param("id");
    const { autoHeal } = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`UPDATE routers SET auto_heal = ${autoHeal} WHERE id = ${routerId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "router.auto_heal_toggled",
        entity: "router",
        entityId: routerId,
        diff: { autoHeal },
      });
    });
    return c.json({ ok: true, autoHeal });
  },
);

mikrotik.get("/routers/alerts", requirePermission("mikrotik.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT na.id, na.router_id AS "routerId", COALESCE(r.name, na.device_name) AS "routerName",
           na.client_id AS "clientId", na.alert_type AS "alertType", na.severity, na.state,
           na.reason_text AS message, (na.state <> 'active') AS acknowledged,
           na.started_at AS "createdAt"
    FROM network_alerts na
    LEFT JOIN routers r ON r.id = na.router_id
    WHERE na.category = 'mikrotik' AND na.state IN ('active', 'acknowledged')
    ORDER BY na.started_at DESC LIMIT 50`);
  return c.json({ items });
});

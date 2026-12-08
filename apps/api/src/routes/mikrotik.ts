import { encrypt } from "@isp/crypto";
import {
  appendActivity,
  bulkPushClientsLive,
  classifyRouterErrorReason,
  createProfileOnRouterLive,
  fetchRouterProfilesLive,
  normalizeRouterEndpoint,
  pushClientSecretLive,
  removeClientSecretLive,
  RouterOsError,
  selectivePackageSyncLive,
  syncRouterUsersLive,
  tenantTx,
  testEditedRouterConnection,
  testLiveRouterConnection,
  testUnsavedRouterConnection,
} from "@isp/db";
import { takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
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
      await tx`
        UPDATE routers SET
          name = COALESCE(${b.name ?? null}, name),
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

mikrotik.delete("/routers/:id", requirePermission("mikrotik.manage"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    await tx`UPDATE clients SET router_id = NULL WHERE router_id = ${routerId}`;
    await tx`DELETE FROM routers WHERE id = ${routerId}`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "router.deleted",
      entity: "router",
      entityId: routerId,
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
      priceTaka: z.number().nonnegative().default(500),
      realSpeedMbps: z.number().int().positive().default(10),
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
          pricePaisa: takaToPaisa(p.priceTaka),
          realSpeedMbps: p.realSpeedMbps,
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
    const res = await tenantTx(c.get("deps").sql, user, (tx) =>
      pushClientSecretLive(tx, user.tenantId, clientId, c.get("deps").kek, {
        clearActiveSession: body?.clearActiveSession ?? false,
      }),
    ).catch(mapRouterOsHttpError);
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

/* ───────── Milestone 2: Bulk Push, One-Click Profile, Map, Auto-Heal Toggle ───────── */

mikrotik.post("/routers/:id/bulk-push", requirePermission("mikrotik.sync"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  const res = await tenantTx(c.get("deps").sql, user, (tx) =>
    bulkPushClientsLive(tx, user.tenantId, routerId, user.userId, c.get("deps").kek),
  ).catch(mapRouterOsHttpError);
  return c.json(res);
});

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

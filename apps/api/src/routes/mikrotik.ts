import { encrypt } from "@isp/crypto";
import {
  appendActivity,
  bulkPushClientsLive,
  createProfileOnRouterLive,
  enqueue,
  fetchRouterProfilesLive,
  pushClientSecretLive,
  removeClientSecretLive,
  selectivePackageSyncLive,
  syncRouterUsersLive,
  tenantTx,
  testLiveRouterConnection,
  testUnsavedRouterConnection,
} from "@isp/db";
import { takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { getBranchScope, requirePermission, sanitizeForReseller } from "../middleware.js";
import { tenantDek } from "../secrets.js";

export const mikrotik = new Hono<AppEnv>();

/* ───────── Milestone 1: Live RouterOS API Endpoints ───────── */

mikrotik.post(
  "/routers/test-connection",
  requirePermission("mikrotik.view"),
  zValidator("json", z.object({
    host: z.string().trim().min(1).max(255),
    apiPort: z.number().int().min(1).max(65535).default(8728),
    username: z.string().trim().min(1).max(64),
    password: z.string().min(1).max(128),
    useTls: z.boolean().default(false),
  })),
  async (c) => {
    const b = c.req.valid("json");
    const res = await testUnsavedRouterConnection({
      host: b.host,
      port: b.apiPort,
      username: b.username,
      password: b.password,
      useTls: b.useTls,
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
    host: z.string().trim().min(3).max(255).optional(),
    apiPort: z.number().int().min(1).max(65535).optional(),
    username: z.string().trim().min(1).max(64).optional(),
    password: z.string().min(1).max(128).optional(),
    autoHeal: z.boolean().optional(),
    useTls: z.boolean().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const routerId = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cur] = await tx`SELECT id FROM routers WHERE id = ${routerId}`;
      if (!cur) throw new HTTPException(404, { message: "router not found" });
      let pwEnc: Buffer | null = null;
      if (b.password) {
        const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
        pwEnc = encrypt(b.password, dek);
      }
      await tx`
        UPDATE routers SET
          name = COALESCE(${b.name ?? null}, name),
          host = COALESCE(${b.host ?? null}, host),
          api_port = COALESCE(${b.apiPort ?? null}, api_port),
          username = COALESCE(${b.username ?? null}, username),
          password_enc = COALESCE(${pwEnc}, password_enc),
          auto_heal = COALESCE(${b.autoHeal ?? null}, auto_heal),
          use_tls = COALESCE(${b.useTls ?? null}, use_tls)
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
  const res = await tenantTx(c.get("deps").sql, user, (tx) =>
    testLiveRouterConnection(tx, user.tenantId, routerId, c.get("deps").kek),
  );
  return c.json(res);
});

mikrotik.get("/routers/:id/profiles-live", requirePermission("mikrotik.view"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  const res = await tenantTx(c.get("deps").sql, user, (tx) =>
    fetchRouterProfilesLive(tx, user.tenantId, routerId, c.get("deps").kek),
  );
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
  );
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
    );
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
  });
  return c.json(res);
});

mikrotik.post("/clients/:id/remove-secret", requirePermission("mikrotik.sync"), async (c) => {
  const user = c.get("user");
  const clientId = c.req.param("id");
  const res = await tenantTx(c.get("deps").sql, user, (tx) =>
    removeClientSecretLive(tx, user.tenantId, clientId, c.get("deps").kek),
  );
  return c.json(res);
});

/* ───────── Milestone 2: Bulk Push, One-Click Profile, Map, Auto-Heal Toggle ───────── */

mikrotik.post("/routers/:id/bulk-push", requirePermission("mikrotik.sync"), async (c) => {
  const user = c.get("user");
  const routerId = c.req.param("id");
  const res = await tenantTx(c.get("deps").sql, user, (tx) =>
    bulkPushClientsLive(tx, user.tenantId, routerId, user.userId, c.get("deps").kek),
  );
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
    const res = await tenantTx(c.get("deps").sql, user, (tx) =>
      createProfileOnRouterLive(tx, user.tenantId, routerId, packageId, c.get("deps").kek),
    );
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

mikrotik.post(
  "/routers/test-connection",
  requirePermission("mikrotik.view"),
  zValidator("json", z.object({
    host: z.string().trim().min(1).max(255),
    apiPort: z.number().int().min(1).max(65535).default(8728),
    username: z.string().trim().min(1).max(64),
    password: z.string().min(1).max(128),
    useTls: z.boolean().default(false),
  })),
  async (c) => {
    const b = c.req.valid("json");
    const res = await testUnsavedRouterConnection({
      host: b.host,
      port: b.apiPort,
      username: b.username,
      password: b.password,
      useTls: b.useTls,
      timeoutMs: 3000,
    });
    return c.json(res);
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

/* ───────── Milestone 3: Path B — Built-in RADIUS (NAS, CoA, Accounting) ───────── */

mikrotik.get("/radius/nas", requirePermission("mikrotik.view"), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const items = await tenantTx(c.get("deps").sql, user, (tx) => tx<Record<string, unknown>[]>`
    SELECT id, branch_id AS "branchId", pop_id AS "popId", name, ip_address::text AS "ipAddress",
           nas_type AS "nasType", nas_group AS "nasGroup", coa_port AS "coaPort", active, created_at AS "createdAt"
    FROM radius_nas
    WHERE (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})
    ORDER BY name`);
  return c.json({ items: items.map((r) => sanitizeForReseller(user, r)) });
});

mikrotik.post(
  "/radius/nas",
  requirePermission("mikrotik.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(80),
    ipAddress: z.string().trim().min(7).max(64),
    secret: z.string().min(4).max(128),
    nasType: z.enum(["mikrotik", "cisco", "juniper", "other"]).default("mikrotik"),
    popId: z.string().uuid().optional(),
    nasGroup: z.string().max(64).optional(),
    coaPort: z.number().int().min(1).max(65535).default(3799),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const branchId = getBranchScope(user);
    const created = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const enc = encrypt(b.secret, dek);
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO radius_nas (tenant_id, branch_id, pop_id, name, ip_address, secret_enc, nas_type, nas_group, coa_port)
        VALUES (${user.tenantId}, ${branchId}, ${b.popId ?? null}, ${b.name}, ${b.ipAddress}::inet, ${enc},
                ${b.nasType}, ${b.nasGroup ?? null}, ${b.coaPort})
        RETURNING id`;
      return row!;
    }).catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new HTTPException(409, { message: "NAS IP already exists" });
      }
      throw e;
    });
    return c.json(created, 201);
  },
);

mikrotik.post(
  "/radius/coa/disconnect",
  requirePermission("clients.session_clear"),
  zValidator("json", z.object({ clientId: z.string().uuid(), reason: z.string().default("admin_coa") })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await enqueue(tx, user.tenantId, "radius.coa_disconnect", { clientId: b.clientId, reason: b.reason });
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "radius.coa_disconnect",
        entity: "client",
        entityId: b.clientId,
        diff: { reason: b.reason },
      });
    });
    return c.json({ ok: true, queued: true });
  },
);

mikrotik.post(
  "/radius/accounting",
  requirePermission("mikrotik.manage"),
  zValidator("json", z.object({
    acctStatusType: z.enum(["Start", "Interim-Update", "Stop"]),
    pppoeUsername: z.string().trim().min(1),
    framedIpAddress: z.string().trim().min(7),
    callingStationId: z.string().optional(),
    nasIpAddress: z.string().optional(),
    terminateCause: z.string().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cl] = await tx<{ id: string }[]>`
        SELECT id FROM clients WHERE pppoe_username = ${b.pppoeUsername} AND deleted_at IS NULL`;
      if (b.acctStatusType === "Start") {
        await tx`
          INSERT INTO ip_sessions (tenant_id, client_id, pppoe_username, assigned_ip, mac_address, started_at)
          VALUES (${user.tenantId}, ${cl?.id ?? null}, ${b.pppoeUsername}, ${b.framedIpAddress}::inet, ${b.callingStationId ?? null}, now())`;
        if (cl) await tx`UPDATE clients SET is_online = true WHERE id = ${cl.id}`;
      } else if (b.acctStatusType === "Stop") {
        await tx`
          UPDATE ip_sessions SET ended_at = now(), terminate_cause = ${b.terminateCause ?? null}
          WHERE id = (SELECT id FROM ip_sessions WHERE pppoe_username = ${b.pppoeUsername} AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1)`;
        if (cl) {
          await tx`
            UPDATE clients SET is_online = false, last_logout_at = now(), last_terminate_cause = ${b.terminateCause ?? null}
            WHERE id = ${cl.id}`;
        }
      }
    });
    return c.json({ ok: true });
  },
);

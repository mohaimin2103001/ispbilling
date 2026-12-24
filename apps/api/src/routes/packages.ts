import { isResellerRole } from "@isp/authz";
import { keepDeleted, appendActivity, getEligiblePackagesForClient, getEligiblePackagesForClients, resellerPackageRules, tenantTx } from "@isp/db";
import { takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { assertClientsInScope } from "../lib/reseller.js";
import { getResellerScopeIds, requirePermission } from "../middleware.js";

export const packages = new Hono<AppEnv>();

const timeScheduleSchema = z.object({
  startTime: z.string().regex(/^\d{2}:\d{2}$/),
  endTime: z.string().regex(/^\d{2}:\d{2}$/),
  speedMbps: z.number().int().positive(),
  profileName: z.string().trim().min(1).max(80).optional(),
});

const packageSchema = z.object({
  name: z.string().trim().min(1).max(80),
  priceTaka: z.number().nonnegative().max(1_000_000),
  validityDays: z.number().int().min(1).max(366).default(30),
  realSpeedMbps: z.number().int().positive(),
  displaySpeedMbps: z.number().int().positive().optional(),
  bdixSpeedMbps: z.number().int().positive().nullable().optional(),
  mikrotikProfile: z.string().trim().min(1).max(80),
  quotaType: z.enum(["none", "total", "daily", "weekly"]).default("none"),
  quotaMb: z.number().int().positive().nullable().optional(),
  quotaAction: z.enum(["disconnect", "fup"]).default("disconnect"),
  fupSpeedMbps: z.number().int().positive().nullable().optional(),
  timeSchedules: z.array(timeScheduleSchema).default([]),
  burstEnabled: z.boolean().default(false),
  burstConfig: z.record(z.string(), z.unknown()).nullable().optional(),
  applyToExistingClients: z.boolean().default(false),
});

packages.get("/", requirePermission("packages.view"), async (c) => {
  const user = c.get("user");
  const clientId = c.req.query("clientId")?.trim() || null;
  const clientIdsRaw = c.req.query("clientIds")?.trim() || "";
  const routerId = c.req.query("routerId") || null;

  if (clientId) {
    const items = await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientsInScope(tx, user, [clientId]);
      return getEligiblePackagesForClient(tx, user.tenantId, clientId);
    });
    return c.json({ items });
  }
  if (clientIdsRaw) {
    const ids = clientIdsRaw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s));
    const items = await tenantTx(c.get("deps").sql, user, (tx) =>
      getEligiblePackagesForClients(tx, user.tenantId, ids),
    );
    return c.json({ items });
  }

  const rows = await tenantTx(c.get("deps").sql, user, async (tx) => {
    // A reseller sees what it may sell: the merchant's packages given to it, and those of its own MikroTik.
    const { ownerIds } = await getResellerScopeIds(tx, user);
    const rules = isResellerRole(user.role) ? await resellerPackageRules(tx, user.userId) : null;
    const mine = rules ? rules.filter((r) => !routerId || !r.routerId || r.routerId === routerId).map((r) => r.packageId) : null;
    return tx`
    SELECT p.id, p.name, p.price_paisa AS "pricePaisa", p.validity_days AS "validityDays",
           p.real_speed_mbps AS "realSpeedMbps", p.display_speed_mbps AS "displaySpeedMbps",
           p.bdix_speed_mbps AS "bdixSpeedMbps", p.mikrotik_profile AS "mikrotikProfile",
           p.quota_type AS "quotaType", p.quota_mb AS "quotaMb", p.quota_action AS "quotaAction",
           p.fup_speed_mbps AS "fupSpeedMbps", p.time_schedules AS "timeSchedules",
           p.burst_enabled AS "burstEnabled", p.burst_config AS "burstConfig", p.active,
           p.reseller_id AS "resellerId", (SELECT u.name FROM users u WHERE u.id = p.reseller_id) AS "resellerName",
           (SELECT r.id FROM router_ppp_profiles rp JOIN routers r ON r.id = rp.router_id WHERE rp.package_id = p.id LIMIT 1) AS "routerId",
           (SELECT r.name FROM router_ppp_profiles rp JOIN routers r ON r.id = rp.router_id WHERE rp.package_id = p.id LIMIT 1) AS "routerName",
           (SELECT COUNT(*)::int FROM clients cl
            WHERE cl.package_id = p.id
              AND cl.deleted_at IS NULL
              AND (${ownerIds}::uuid[] IS NULL OR cl.reseller_id = ANY(${ownerIds}::uuid[]) OR cl.sub_reseller_id = ANY(${ownerIds}::uuid[]))
              AND (${routerId}::uuid IS NULL OR cl.router_id = ${routerId}::uuid)) AS "totalClients"
    FROM packages p
    WHERE p.active = true
      AND (${ownerIds}::uuid[] IS NULL OR p.reseller_id = ANY(${ownerIds}::uuid[])
           OR (p.reseller_id IS NULL AND (${mine}::uuid[] IS NULL OR p.id = ANY(${mine}::uuid[]))))
      AND (${routerId}::uuid IS NULL
           OR EXISTS (SELECT 1 FROM router_ppp_profiles rp WHERE rp.package_id = p.id AND rp.router_id = ${routerId}::uuid AND rp.selected_for_sync = true)
           OR EXISTS (SELECT 1 FROM clients cl WHERE cl.package_id = p.id AND cl.router_id = ${routerId}::uuid AND cl.deleted_at IS NULL))
    ORDER BY p.price_paisa`;
  });
  return c.json({ items: rows });
});

/** Packages that all of these clients can have. A POST, because hundreds of ids do not fit in an address. */
packages.post(
  "/for-clients",
  requirePermission("packages.view"),
  zValidator("json", z.object({ clientIds: z.array(z.string().uuid()).min(1).max(10_000) })),
  async (c) => {
    const user = c.get("user");
    const { clientIds } = c.req.valid("json");
    return c.json({ items: await tenantTx(c.get("deps").sql, user, (tx) => getEligiblePackagesForClients(tx, user.tenantId, clientIds)) });
  },
);

packages.post("/", requirePermission("packages.manage"), zValidator("json", packageSchema), async (c) => {
  const user = c.get("user");
  const b = c.req.valid("json");
  const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO packages (
        tenant_id, name, price_paisa, validity_days, real_speed_mbps, display_speed_mbps,
        bdix_speed_mbps, mikrotik_profile, quota_type, quota_mb, quota_action, fup_speed_mbps,
        time_schedules, burst_enabled, burst_config
      )
      VALUES (
        ${user.tenantId}, ${b.name}, ${takaToPaisa(b.priceTaka)}, ${b.validityDays}, ${b.realSpeedMbps},
        ${b.displaySpeedMbps ?? b.realSpeedMbps}, ${b.bdixSpeedMbps ?? null}, ${b.mikrotikProfile},
        ${b.quotaType}, ${b.quotaMb ?? null}, ${b.quotaAction}, ${b.fupSpeedMbps ?? null},
        ${tx.json(b.timeSchedules as unknown as never)}, ${b.burstEnabled},
        ${b.burstConfig ? tx.json(b.burstConfig as unknown as never) : null}
      )
      RETURNING id`;
    const [conflict] = await tx<{ name: string; real_speed_mbps: number; price_paisa: string }[]>`
      SELECT name, real_speed_mbps, price_paisa::text
      FROM packages
      WHERE active = true
        AND (
          (real_speed_mbps < ${b.realSpeedMbps} AND price_paisa > ${takaToPaisa(b.priceTaka)})
          OR (real_speed_mbps > ${b.realSpeedMbps} AND price_paisa < ${takaToPaisa(b.priceTaka)})
        )
      LIMIT 1`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "package.created", entity: "package", entityId: r!.id, diff: b });
    return {
      ...r!,
      ...(conflict ? {
        speedPriceWarning: `Price sanity check: "${b.name}" (${b.realSpeedMbps} Mbps, ৳${b.priceTaka}) conflicts with "${conflict.name}" (${conflict.real_speed_mbps} Mbps, ৳${Math.round(Number(conflict.price_paisa) / 100)}). Higher speed should not be cheaper.`,
      } : {}),
    };
  }).catch((e: unknown) => {
    if (e && typeof e === "object" && "code" in e && e.code === "23505") throw new HTTPException(409, { message: "package name already exists" });
    throw e;
  });
  return c.json(row, 201);
});

packages.patch("/:id", requirePermission("packages.manage"), zValidator("json", packageSchema.partial()), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const b = c.req.valid("json");
  const updated = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cur] = await tx`SELECT * FROM packages WHERE id = ${id}`;
    if (!cur) throw new HTTPException(404, { message: "package not found" });
    const [r] = await tx`
      UPDATE packages SET
        name = COALESCE(${b.name ?? null}, name),
        price_paisa = COALESCE(${b.priceTaka !== undefined ? takaToPaisa(b.priceTaka) : null}, price_paisa),
        validity_days = COALESCE(${b.validityDays ?? null}, validity_days),
        real_speed_mbps = COALESCE(${b.realSpeedMbps ?? null}, real_speed_mbps),
        display_speed_mbps = COALESCE(${b.displaySpeedMbps ?? null}, display_speed_mbps),
        bdix_speed_mbps = COALESCE(${b.bdixSpeedMbps ?? null}, bdix_speed_mbps),
        mikrotik_profile = COALESCE(${b.mikrotikProfile ?? null}, mikrotik_profile),
        quota_type = COALESCE(${b.quotaType ?? null}, quota_type),
        quota_mb = COALESCE(${b.quotaMb ?? null}, quota_mb),
        quota_action = COALESCE(${b.quotaAction ?? null}, quota_action),
        fup_speed_mbps = COALESCE(${b.fupSpeedMbps ?? null}, fup_speed_mbps),
        time_schedules = COALESCE(${b.timeSchedules ? tx.json(b.timeSchedules as unknown as never) : null}, time_schedules),
        burst_enabled = COALESCE(${b.burstEnabled ?? null}, burst_enabled),
        burst_config = COALESCE(${b.burstConfig ? tx.json(b.burstConfig as unknown as never) : null}, burst_config)
      WHERE id = ${id}
      RETURNING id`;
    let appliedClients = 0;
    if (b.applyToExistingClients && b.priceTaka !== undefined) {
      const [cnt] = await tx<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM clients
        WHERE tenant_id = ${user.tenantId} AND package_id = ${id} AND deleted_at IS NULL AND client_type <> 'free'`;
      appliedClients = cnt?.n ?? 0;
    }
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "package.updated",
      entity: "package",
      entityId: id,
      diff: { ...b, appliedClients },
    });
    const [conflict] = await tx<{ name: string; real_speed_mbps: number; price_paisa: string }[]>`
      SELECT name, real_speed_mbps, price_paisa::text
      FROM packages
      WHERE active = true AND id <> ${id}
        AND (
          (real_speed_mbps < ${b.realSpeedMbps ?? (cur as any).real_speed_mbps} AND price_paisa > ${b.priceTaka !== undefined ? takaToPaisa(b.priceTaka) : Number((cur as any).price_paisa)})
          OR (real_speed_mbps > ${b.realSpeedMbps ?? (cur as any).real_speed_mbps} AND price_paisa < ${b.priceTaka !== undefined ? takaToPaisa(b.priceTaka) : Number((cur as any).price_paisa)})
        )
      LIMIT 1`;
    return {
      ...(r as Record<string, unknown>),
      appliedClients,
      ...(conflict ? {
        speedPriceWarning: `Price sanity check: higher speed should not be cheaper than "${conflict.name}" (${conflict.real_speed_mbps} Mbps, ৳${Math.round(Number(conflict.price_paisa) / 100)}).`,
      } : {}),
    };
  });
  return c.json(updated);
});

packages.delete("/:id", requirePermission("packages.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [pkg] = await tx<{ id: string; name: string }[]>`
      SELECT id, name FROM packages WHERE id = ${id} AND active = true`;
    if (!pkg) throw new HTTPException(404, { message: "package not found" });
    const [used] = await tx<{ cnt: number }[]>`
      SELECT COUNT(*)::int AS cnt FROM clients WHERE package_id = ${id} AND deleted_at IS NULL`;
    if ((used?.cnt ?? 0) > 0) {
      throw new HTTPException(409, {
        message: `Cannot delete package "${pkg.name}": ${used!.cnt} user(s) are assigned to this package.`,
      });
    }
    await keepDeleted(tx, user.tenantId, user.userId, {
      section: "packages", table: "packages", id, name: pkg.name, reset: { active: true },
      children: [{ table: "router_ppp_profiles", column: "package_id" }],
    });
    await tx`DELETE FROM router_ppp_profiles WHERE package_id = ${id}`;
    await tx`UPDATE packages SET active = false WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "package.deactivated",
      entity: "package",
      entityId: id,
      diff: { name: pkg.name },
    });
  });
  return c.json({ ok: true });
});

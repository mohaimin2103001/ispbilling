import { appendActivity, tenantTx } from "@isp/db";
import { takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";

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
});

packages.get("/", requirePermission("packages.view"), async (c) => {
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, name, price_paisa AS "pricePaisa", validity_days AS "validityDays",
           real_speed_mbps AS "realSpeedMbps", display_speed_mbps AS "displaySpeedMbps",
           bdix_speed_mbps AS "bdixSpeedMbps", mikrotik_profile AS "mikrotikProfile",
           quota_type AS "quotaType", quota_mb AS "quotaMb", quota_action AS "quotaAction",
           fup_speed_mbps AS "fupSpeedMbps", time_schedules AS "timeSchedules",
           burst_enabled AS "burstEnabled", burst_config AS "burstConfig", active
    FROM packages ORDER BY price_paisa`);
  return c.json({ items: rows });
});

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
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "package.created", entity: "package", entityId: r!.id, diff: b });
    return r!;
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
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "package.updated", entity: "package", entityId: id, diff: b });
    return r;
  });
  return c.json(updated);
});

packages.delete("/:id", requirePermission("packages.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [used] = await tx<{ c: string }[]>`SELECT COUNT(*) AS c FROM clients WHERE package_id = ${id} AND deleted_at IS NULL`;
    if (Number(used?.c ?? 0) > 0) throw new HTTPException(409, { message: "package in use by active clients" });
    await tx`UPDATE packages SET active = false WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "package.deactivated", entity: "package", entityId: id });
  });
  return c.json({ ok: true });
});

import { appendActivity, tenantTx } from "@isp/db";
import { takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";

export const packages = new Hono<AppEnv>();

packages.get("/", requirePermission("packages.view"), async (c) => {
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, name, price_paisa AS "pricePaisa", validity_days AS "validityDays",
           real_speed_mbps AS "realSpeedMbps", display_speed_mbps AS "displaySpeedMbps",
           mikrotik_profile AS "mikrotikProfile", active
    FROM packages ORDER BY price_paisa`);
  return c.json({ items: rows });
});

packages.post(
  "/",
  requirePermission("packages.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(80),
    priceTaka: z.number().nonnegative().max(1_000_000),
    validityDays: z.number().int().min(1).max(366).default(30),
    realSpeedMbps: z.number().int().positive(),
    // What clients see in the portal/app. May differ from the real MikroTik limit.
    displaySpeedMbps: z.number().int().positive().optional(),
    mikrotikProfile: z.string().trim().min(1).max(80),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [r] = await tx<{ id: string }[]>`
        INSERT INTO packages (tenant_id, name, price_paisa, validity_days, real_speed_mbps, display_speed_mbps, mikrotik_profile)
        VALUES (${user.tenantId}, ${b.name}, ${takaToPaisa(b.priceTaka)}, ${b.validityDays}, ${b.realSpeedMbps},
                ${b.displaySpeedMbps ?? b.realSpeedMbps}, ${b.mikrotikProfile})
        RETURNING id`;
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "package.created", entity: "package", entityId: r!.id, diff: b });
      return r!;
    }).catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") throw new HTTPException(409, { message: "package name already exists" });
      throw e;
    });
    return c.json(row, 201);
  },
);

import { hashPassword } from "@isp/crypto";
import { appendActivity, tenantTx } from "@isp/db";
import { takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";

export const resellers = new Hono<AppEnv>();

resellers.get("/", requirePermission("resellers.view"), async (c) => {
  const user = c.get("user");
  const items = await tenantTx(c.get("deps").sql, user, (tx) => tx`
    SELECT u.id, u.name, u.email, u.role, u.parent_user_id AS "parentUserId",
           u.billing_model AS "billingModel", u.commission_percent::float AS "commissionPercent",
           u.max_extend_days AS "maxExtendDays", u.max_discount_paisa AS "maxDiscountPaisa",
           u.free_line_limit AS "freeLineLimit", u.panel_status AS "panelStatus", u.active,
           (SELECT COUNT(*)::int FROM clients cl WHERE cl.reseller_id = u.id AND cl.deleted_at IS NULL) AS "clientCount",
           COALESCE((SELECT SUM(CASE WHEN kind = 'invoice' THEN amount_paisa WHEN kind = 'payment' THEN -amount_paisa ELSE amount_paisa END)
                     FROM reseller_ledger rl WHERE rl.reseller_id = u.id), 0) AS "balancePaisa"
    FROM users u
    WHERE u.role IN ('reseller', 'sub_reseller', 'retailer')
      AND (${user.role === "merchant"} OR u.parent_user_id = ${user.userId})
    ORDER BY u.name`);
  // Reseller APIs NEVER expose branch fields
  return c.json({ items });
});

resellers.post(
  "/",
  requirePermission("resellers.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(120),
    email: z.string().email(),
    password: z.string().min(10).max(200),
    role: z.enum(["reseller", "sub_reseller", "retailer"]).default("reseller"),
    billingModel: z.enum(["prepaid_invoice", "commission"]).default("prepaid_invoice"),
    commissionPercent: z.number().min(0).max(100).default(0),
    maxExtendDays: z.number().int().min(1).max(10).default(3),
    maxDiscountTaka: z.number().nonnegative().default(0),
    freeLineLimit: z.number().int().min(0).max(5).default(5),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const pwHash = await hashPassword(b.password);

    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      if (b.role === "retailer") {
        const [t] = await tx<{ retailer_enabled: boolean }[]>`SELECT retailer_enabled FROM tenants WHERE id = ${user.tenantId}`;
        if (!t?.retailer_enabled) throw new HTTPException(403, { message: "retailer tier is disabled" });
      }
      const parentId = user.role === "merchant" ? null : user.userId;
      const [ins] = await tx<{ id: string }[]>`
        INSERT INTO users (
          tenant_id, parent_user_id, email, name, role, password_hash,
          billing_model, commission_percent, max_extend_days, max_discount_paisa, free_line_limit
        )
        VALUES (
          ${user.tenantId}, ${parentId}, ${b.email}, ${b.name}, ${b.role}, ${pwHash},
          ${b.billingModel}, ${b.commissionPercent}, ${b.maxExtendDays}, ${takaToPaisa(b.maxDiscountTaka)}, ${b.freeLineLimit}
        )
        RETURNING id`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "reseller.created",
        entity: "user",
        entityId: ins!.id,
        diff: { role: b.role, billingModel: b.billingModel },
      });
      return ins!;
    }).catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new HTTPException(409, { message: "email already exists" });
      }
      throw e;
    });

    return c.json(row, 201);
  },
);

resellers.patch(
  "/:id/panel-status",
  requirePermission("resellers.manage"),
  zValidator("json", z.object({ panelStatus: z.enum(["on", "off"]) })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const { panelStatus } = c.req.valid("json");
    // Non-payment turns PANEL OFF only; end users are NEVER disconnected
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`UPDATE users SET panel_status = ${panelStatus}, active = ${panelStatus === "on"} WHERE id = ${id}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "reseller.panel_toggled",
        entity: "user",
        entityId: id,
        diff: { panelStatus },
      });
    });
    return c.json({ ok: true, panelStatus });
  },
);

resellers.post(
  "/:id/ledger",
  requirePermission("resellers.manage"),
  zValidator("json", z.object({
    kind: z.enum(["invoice", "payment", "adjustment"]),
    amountTaka: z.number(),
    reason: z.string().trim().min(2).max(200),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`
        INSERT INTO reseller_ledger (tenant_id, reseller_id, kind, amount_paisa, reason, actor_id)
        VALUES (${user.tenantId}, ${id}, ${b.kind}, ${takaToPaisa(Math.abs(b.amountTaka)) * (b.amountTaka < 0 ? -1 : 1)}, ${b.reason}, ${user.userId})`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: `reseller.${b.kind}`,
        entity: "user",
        entityId: id,
        diff: { amountTaka: b.amountTaka, reason: b.reason },
      });
    });
    return c.json({ ok: true }, 201);
  },
);

resellers.get("/:id/ledger", requirePermission("resellers.view"), async (c) => {
  const id = c.req.param("id");
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, kind, amount_paisa AS "amountPaisa", reason, created_at AS "createdAt"
    FROM reseller_ledger WHERE reseller_id = ${id} ORDER BY created_at DESC LIMIT 100`);
  return c.json({ items });
});

resellers.post(
  "/:id/transfer-clients",
  requirePermission("resellers.manage"),
  zValidator("json", z.object({
    clientIds: z.array(z.string().uuid()).min(1).max(500),
    reason: z.string().trim().min(2).max(200),
  })),
  async (c) => {
    const user = c.get("user");
    const targetResellerId = c.req.param("id");
    const b = c.req.valid("json");
    const count = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const res = await tx`
        UPDATE clients SET reseller_id = ${targetResellerId}, version = version + 1
        WHERE id = ANY(${b.clientIds}::uuid[]) AND deleted_at IS NULL
        RETURNING id`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "reseller.clients_transferred",
        entity: "user",
        entityId: targetResellerId,
        diff: { count: res.length, reason: b.reason },
      });
      return res.length;
    });
    return c.json({ ok: true, transferred: count });
  },
);

resellers.delete("/:id", requirePermission("resellers.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cnt] = await tx<{ c: string }[]>`SELECT COUNT(*) AS c FROM clients WHERE reseller_id = ${id} AND deleted_at IS NULL`;
    if (Number(cnt?.c ?? 0) > 0) throw new HTTPException(409, { message: "reseller still has active clients" });
    const [bal] = await tx<{ b: string }[]>`
      SELECT COALESCE(SUM(CASE WHEN kind = 'invoice' THEN amount_paisa WHEN kind = 'payment' THEN -amount_paisa ELSE amount_paisa END), 0) AS b
      FROM reseller_ledger WHERE reseller_id = ${id}`;
    if (Number(bal?.b ?? 0) !== 0) throw new HTTPException(409, { message: "reseller balance must be 0 before deleting" });
    await tx`UPDATE users SET active = false WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "reseller.deleted", entity: "user", entityId: id });
  });
  return c.json({ ok: true });
});

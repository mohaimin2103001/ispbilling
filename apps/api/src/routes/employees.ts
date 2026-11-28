import { PERMISSIONS, ROLE_PRESETS, validateGrant, type Permission, type Role } from "@isp/authz";
import { hashPassword } from "@isp/crypto";
import { appendActivity, tenantTx } from "@isp/db";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";

export const employees = new Hono<AppEnv>();

employees.get("/", requirePermission("employees.view"), async (c) => {
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), (tx) =>
    tx`SELECT id, email, name, role, permissions, active, created_at AS "createdAt" FROM users ORDER BY created_at`);
  return c.json({ items: rows });
});

const ROLES = Object.keys(ROLE_PRESETS).filter((r) => r !== "merchant") as [Role, ...Role[]];

employees.post("/", requirePermission("employees.manage"), zValidator("json", z.object({
  email: z.string().email(),
  name: z.string().trim().min(1).max(120),
  role: z.enum(ROLES),
  permissions: z.array(z.enum(PERMISSIONS)).default([]), // extra grants on top of the role preset
  password: z.string().min(10).max(200),
})), async (c) => {
  const actor = c.get("user");
  const b = c.req.valid("json");

  // Nobody can hand out more than they hold, and non-delegable permissions never leave the Merchant.
  const requested = new Set<Permission>([...ROLE_PRESETS[b.role], ...b.permissions]);
  const check = validateGrant(actor.permissions, requested);
  if (!check.ok) throw new HTTPException(403, { message: `cannot grant: ${check.denied.join(", ")}` });

  const hash = await hashPassword(b.password);
  const row = await tenantTx(c.get("deps").sql, actor, async (tx) => {
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO users (tenant_id, email, name, role, permissions, password_hash)
      VALUES (${actor.tenantId}, ${b.email}, ${b.name}, ${b.role}, ${b.permissions}, ${hash}) RETURNING id`;
    await appendActivity(tx, actor.tenantId, { actorId: actor.userId, action: "employee.created", entity: "user", entityId: r!.id, diff: { role: b.role, extra: b.permissions } });
    return r!;
  }).catch((e: unknown) => {
    if (e && typeof e === "object" && "code" in e && e.code === "23505") throw new HTTPException(409, { message: "email already in use" });
    throw e;
  });
  return c.json(row, 201);
});

employees.post("/:id/deactivate", requirePermission("employees.manage"), async (c) => {
  const actor = c.get("user");
  const id = c.req.param("id");
  if (id === actor.userId) throw new HTTPException(422, { message: "you cannot deactivate yourself" });
  const n = await tenantTx(c.get("deps").sql, actor, async (tx) => {
    const r = await tx`UPDATE users SET active = false WHERE id = ${id} AND role <> 'merchant'`;
    if (r.count) {
      await tx`DELETE FROM sessions WHERE user_id = ${id}`; // log them out everywhere
      await appendActivity(tx, actor.tenantId, { actorId: actor.userId, action: "employee.deactivated", entity: "user", entityId: id });
    }
    return r.count;
  });
  if (!n) throw new HTTPException(404, { message: "employee not found" });
  return c.json({ ok: true });
});

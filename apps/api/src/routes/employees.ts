import { PERMISSIONS, ROLE_PRESETS, validateGrant, type Permission, type Role } from "@isp/authz";
import { hashPassword } from "@isp/crypto";
import { appendActivity, tenantTx } from "@isp/db";
import { dhakaToday, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";

export const employees = new Hono<AppEnv>();

const ROLES = Object.keys(ROLE_PRESETS).filter((r) => r !== "merchant") as [Role, ...Role[]];
const EMPLOYEE_ROLES = ROLES.filter((r) => !["reseller", "sub_reseller", "retailer"].includes(r));

employees.get("/roles", requirePermission("employees.view"), async (c) => {
  return c.json({
    allPermissions: [...PERMISSIONS],
    roles: EMPLOYEE_ROLES.map((r) => ({
      role: r,
      permissions: [...ROLE_PRESETS[r]],
    })),
  });
});

employees.get("/", requirePermission("employees.view"), async (c) => {
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const users = await tx`
      SELECT u.id, u.email::text AS email, u.name, u.role, u.permissions, u.active,
             u.home_branch_id AS "homeBranchId", hb.name AS "homeBranchName",
             u.managed_branch_id AS "managedBranchId", mb.name AS "managedBranchName",
             u.specific_clients_only AS "specificClientsOnly",
             u.created_at AS "createdAt"
      FROM users u
      LEFT JOIN branches hb ON hb.id = u.home_branch_id
      LEFT JOIN branches mb ON mb.id = u.managed_branch_id
      WHERE u.role NOT IN ('reseller', 'sub_reseller', 'retailer')
      ORDER BY u.created_at`;

    const brRows = await tx<{ user_id: string; branch_id: string }[]>`SELECT user_id, branch_id FROM employee_branches`;
    const clRows = await tx<{ user_id: string; client_id: string }[]>`SELECT user_id, client_id FROM employee_clients`;

    const brMap = new Map<string, string[]>();
    for (const r of brRows) brMap.set(r.user_id, [...(brMap.get(r.user_id) ?? []), r.branch_id]);
    const clMap = new Map<string, string[]>();
    for (const r of clRows) clMap.set(r.user_id, [...(clMap.get(r.user_id) ?? []), r.client_id]);

    return users.map((u: any) => ({
      ...u,
      branchIds: brMap.get(u.id) ?? [],
      clientIds: clMap.get(u.id) ?? [],
    }));
  });
  return c.json({ items: rows });
});

employees.post("/", requirePermission("employees.manage"), zValidator("json", z.object({
  email: z.string().email(),
  name: z.string().trim().min(1).max(120),
  role: z.enum(ROLES),
  permissions: z.array(z.enum(PERMISSIONS)).default([]),
  password: z.string().min(10).max(200),
  homeBranchId: z.string().uuid().nullable().optional(),
  managedBranchId: z.string().uuid().nullable().optional(),
  branchIds: z.array(z.string().uuid()).optional(),
  specificClientsOnly: z.boolean().default(false),
  clientIds: z.array(z.string().uuid()).optional(),
})), async (c) => {
  const actor = c.get("user");
  const b = c.req.valid("json");

  if (b.managedBranchId && b.homeBranchId && b.managedBranchId !== b.homeBranchId) {
    throw new HTTPException(400, { message: "Managed branch must be selected from employee's Home Branch" });
  }
  const homeBranch = b.homeBranchId ?? b.managedBranchId ?? actor.branchId;

  // Nobody can hand out more than they hold, and non-delegable permissions never leave the Merchant.
  const requested = new Set<Permission>([...ROLE_PRESETS[b.role], ...b.permissions]);
  const check = validateGrant(actor.permissions, requested);
  if (!check.ok) throw new HTTPException(403, { message: `cannot grant: ${check.denied.join(", ")}` });

  const hash = await hashPassword(b.password);
  const row = await tenantTx(c.get("deps").sql, actor, async (tx) => {
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO users (
        tenant_id, branch_id, home_branch_id, managed_branch_id, specific_clients_only,
        email, name, role, permissions, password_hash
      )
      VALUES (
        ${actor.tenantId}, ${homeBranch}, ${homeBranch}, ${b.managedBranchId ?? null}, ${b.specificClientsOnly},
        ${b.email}, ${b.name}, ${b.role}, ${b.permissions}, ${hash}
      )
      RETURNING id`;

    const branchesToLink = Array.from(new Set([...(b.branchIds ?? []), ...(homeBranch ? [homeBranch] : [])]));
    for (const bid of branchesToLink) {
      await tx`
        INSERT INTO employee_branches (tenant_id, user_id, branch_id)
        VALUES (${actor.tenantId}, ${r!.id}, ${bid}) ON CONFLICT DO NOTHING`;
    }
    if (b.clientIds?.length) {
      for (const cid of b.clientIds) {
        await tx`
          INSERT INTO employee_clients (tenant_id, user_id, client_id)
          VALUES (${actor.tenantId}, ${r!.id}, ${cid}) ON CONFLICT DO NOTHING`;
      }
    }
    await appendActivity(tx, actor.tenantId, {
      actorId: actor.userId,
      action: "employee.created",
      entity: "user",
      entityId: r!.id,
      diff: { role: b.role, homeBranchId: homeBranch, managedBranchId: b.managedBranchId ?? null, specificClientsOnly: b.specificClientsOnly },
    });
    return r!;
  }).catch((e: unknown) => {
    if (e && typeof e === "object" && "code" in e && e.code === "23505") throw new HTTPException(409, { message: "email already in use" });
    throw e;
  });
  return c.json(row, 201);
});

employees.patch("/:id", requirePermission("employees.manage"), zValidator("json", z.object({
  name: z.string().trim().min(1).max(120).optional(),
  role: z.enum(ROLES).optional(),
  permissions: z.array(z.enum(PERMISSIONS)).optional(),
  homeBranchId: z.string().uuid().nullable().optional(),
  managedBranchId: z.string().uuid().nullable().optional(),
  branchIds: z.array(z.string().uuid()).optional(),
  specificClientsOnly: z.boolean().optional(),
  clientIds: z.array(z.string().uuid()).optional(),
})), async (c) => {
  const actor = c.get("user");
  const id = c.req.param("id");
  const b = c.req.valid("json");

  if (b.permissions || b.role) {
    const requested = new Set<Permission>([...(b.role ? ROLE_PRESETS[b.role] : []), ...(b.permissions ?? [])]);
    const check = validateGrant(actor.permissions, requested);
    if (!check.ok) throw new HTTPException(403, { message: `cannot grant: ${check.denied.join(", ")}` });
  }

  await tenantTx(c.get("deps").sql, actor, async (tx) => {
    const [cur] = await tx<{ home_branch_id: string | null; role: string }[]>`
      SELECT home_branch_id, role FROM users WHERE id = ${id} AND role <> 'merchant'`;
    if (!cur) throw new HTTPException(404, { message: "employee not found" });
    const nextHome = b.homeBranchId !== undefined ? b.homeBranchId : cur.home_branch_id;
    if (b.managedBranchId && nextHome && b.managedBranchId !== nextHome) {
      throw new HTTPException(400, { message: "Managed branch must match employee's Home Branch" });
    }

    await tx`
      UPDATE users
      SET name = COALESCE(${b.name ?? null}, name),
          role = COALESCE(${b.role ?? null}, role),
          permissions = COALESCE(${b.permissions ?? null}, permissions),
          home_branch_id = CASE WHEN ${b.homeBranchId !== undefined} THEN ${b.homeBranchId ?? null} ELSE home_branch_id END,
          managed_branch_id = CASE WHEN ${b.managedBranchId !== undefined} THEN ${b.managedBranchId ?? null} ELSE managed_branch_id END,
          specific_clients_only = COALESCE(${b.specificClientsOnly ?? null}, specific_clients_only)
      WHERE id = ${id}`;

    if (b.branchIds !== undefined) {
      await tx`DELETE FROM employee_branches WHERE user_id = ${id}`;
      for (const bid of b.branchIds) {
        await tx`INSERT INTO employee_branches (tenant_id, user_id, branch_id) VALUES (${actor.tenantId}, ${id}, ${bid}) ON CONFLICT DO NOTHING`;
      }
    }
    if (b.clientIds !== undefined) {
      await tx`DELETE FROM employee_clients WHERE user_id = ${id}`;
      for (const cid of b.clientIds) {
        await tx`INSERT INTO employee_clients (tenant_id, user_id, client_id) VALUES (${actor.tenantId}, ${id}, ${cid}) ON CONFLICT DO NOTHING`;
      }
    }
    await appendActivity(tx, actor.tenantId, {
      actorId: actor.userId,
      action: "employee.updated",
      entity: "user",
      entityId: id,
      diff: { role: b.role, managedBranchId: b.managedBranchId, specificClientsOnly: b.specificClientsOnly },
    });
  });
  return c.json({ ok: true });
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

/* ───────── Point 31: Payroll Management ───────── */
employees.get("/payroll", requirePermission("employees.view"), async (c) => {
  const month = c.req.query("month") ?? dhakaToday().slice(0, 7);
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx<{
    id: string; userId: string; employeeName: string; role: string; month: string;
    salaryPaisa: string; advancePaisa: string; paidPaisa: string; status: string; note: string | null; paidAt: string | null;
  }[]>`
    SELECT ep.id, ep.user_id AS "userId", u.name AS "employeeName", u.role, ep.month,
           ep.salary_paisa AS "salaryPaisa", ep.advance_paisa AS "advancePaisa", ep.paid_paisa AS "paidPaisa",
           ep.status, ep.note, ep.paid_at AS "paidAt"
    FROM employee_payroll ep
    JOIN users u ON u.id = ep.user_id
    WHERE ep.month = ${month}
    ORDER BY u.name ASC`);
  return c.json({
    month,
    items: items.map((r) => {
      const salaryPaisa = Number(r.salaryPaisa);
      const advancePaisa = Number(r.advancePaisa);
      const payablePaisa = Math.max(0, salaryPaisa - advancePaisa);
      const paidPaisa = Number(r.paidPaisa);
      const duePaisa = Math.max(0, payablePaisa - paidPaisa);
      return { ...r, salaryPaisa, advancePaisa, payablePaisa, paidPaisa, duePaisa };
    }),
  });
});

employees.post("/payroll", requirePermission("employees.manage"), zValidator("json", z.object({
  userId: z.string().uuid(),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  salaryTaka: z.number().nonnegative().max(10_000_000),
  advanceTaka: z.number().nonnegative().max(10_000_000).default(0),
  note: z.string().trim().max(300).optional(),
})), async (c) => {
  const actor = c.get("user");
  const b = c.req.valid("json");
  const salaryPaisa = takaToPaisa(b.salaryTaka);
  const advancePaisa = takaToPaisa(b.advanceTaka);
  const [row] = await tenantTx(c.get("deps").sql, actor, async (tx) => {
    const res = await tx`
      INSERT INTO employee_payroll (tenant_id, user_id, month, salary_paisa, advance_paisa, note)
      VALUES (${actor.tenantId}, ${b.userId}, ${b.month}, ${salaryPaisa}, ${advancePaisa}, ${b.note ?? null})
      ON CONFLICT (tenant_id, user_id, month) DO UPDATE
        SET salary_paisa = EXCLUDED.salary_paisa, advance_paisa = EXCLUDED.advance_paisa, note = EXCLUDED.note
      RETURNING id`;
    await appendActivity(tx, actor.tenantId, {
      actorId: actor.userId,
      action: "payroll.saved",
      entity: "employee_payroll",
      entityId: res[0]!.id,
      diff: { userId: b.userId, month: b.month, salaryTaka: b.salaryTaka, advanceTaka: b.advanceTaka },
    });
    return res;
  });
  return c.json(row, 201);
});

employees.post("/payroll/:id/pay", requirePermission("employees.manage"), zValidator("json", z.object({
  amountTaka: z.number().positive().max(10_000_000),
  note: z.string().trim().max(300).optional(),
})), async (c) => {
  const actor = c.get("user");
  const id = c.req.param("id");
  const b = c.req.valid("json");
  const addPaisa = takaToPaisa(b.amountTaka);
  const out = await tenantTx(c.get("deps").sql, actor, async (tx) => {
    const [cur] = await tx<{ salary_paisa: string; advance_paisa: string; paid_paisa: string }[]>`
      SELECT salary_paisa, advance_paisa, paid_paisa FROM employee_payroll WHERE id = ${id} FOR UPDATE`;
    if (!cur) throw new HTTPException(404, { message: "payroll record not found" });
    const payable = Math.max(0, Number(cur.salary_paisa) - Number(cur.advance_paisa));
    const nextPaid = Number(cur.paid_paisa) + addPaisa;
    const status = nextPaid >= payable ? "paid" : "partial";
    await tx`
      UPDATE employee_payroll
      SET paid_paisa = ${nextPaid}, status = ${status}, paid_at = now(),
          note = COALESCE(${b.note ?? null}, note)
      WHERE id = ${id}`;
    await appendActivity(tx, actor.tenantId, {
      actorId: actor.userId,
      action: "payroll.paid",
      entity: "employee_payroll",
      entityId: id,
      diff: { amountTaka: b.amountTaka, status, nextPaid },
    });
    return { ok: true, status, paidPaisa: nextPaid };
  });
  return c.json(out);
});

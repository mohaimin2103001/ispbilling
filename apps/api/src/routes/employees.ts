import {
  computeEffectivePermissions,
  NON_DELEGABLE,
  PERMISSIONS,
  ROLE_PRESETS,
  validateGrant,
  type Permission,
  type Role,
} from "@isp/authz";
import { hashPassword } from "@isp/crypto";
import { addExpense, appendActivity, getCashBalancePaisa, keepDeleted, tenantTx, type Tx } from "@isp/db";
import { dhakaToday, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";

export const employees = new Hono<AppEnv>();

const DEFAULT_ROLE_META: { slug: Role; name: string; description: string; isSystem: boolean }[] = [
  { slug: "merchant", name: "Merchant", description: "Full system access (fixed role)", isSystem: true },
  { slug: "manager", name: "Manager", description: "Branch & operations management", isSystem: false },
  { slug: "collector", name: "Collector", description: "Client viewing and bill collection", isSystem: false },
  { slug: "technician", name: "Technician", description: "Network troubleshooting, tickets and line checks", isSystem: false },
  { slug: "support", name: "Support", description: "Client support tickets and SMS view", isSystem: false },
];

/** A picture the browser already made small. */
const Photo = z.string().max(400_000).regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/, "not a picture");

const RESERVED_SLUGS = new Set(["merchant", "reseller", "sub_reseller", "retailer"]);
const VALID_PERMS = new Set<string>(PERMISSIONS);

function slugifyRoleName(name: string): string {
  const s = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return s || "custom_role";
}

async function ensureDefaultRoles(tx: Tx, tenantId: string) {
  for (const r of DEFAULT_ROLE_META) {
    const perms = [...ROLE_PRESETS[r.slug]];
    await tx`
      INSERT INTO employee_roles (tenant_id, slug, name, description, permissions, is_system)
      VALUES (${tenantId}, ${r.slug}, ${r.name}, ${r.description}, ${perms}, ${r.isSystem})
      ON CONFLICT (tenant_id, slug) DO NOTHING`;
  }
  await tx`
    UPDATE users u
    SET role_id = er.id
    FROM employee_roles er
    WHERE u.tenant_id = ${tenantId} AND u.role_id IS NULL
      AND er.tenant_id = u.tenant_id AND er.slug = u.role`;
}

async function resolveRoleForTenant(
  tx: Tx,
  tenantId: string,
  opts: { roleId?: string | null; role?: string | null },
) {
  await ensureDefaultRoles(tx, tenantId);
  if (opts.roleId) {
    const [r] = await tx<{ id: string; slug: string; name: string; permissions: string[]; is_system: boolean }[]>`
      SELECT id, slug, name, permissions, is_system FROM employee_roles WHERE id = ${opts.roleId}`;
    if (!r) throw new HTTPException(404, { message: "role not found" });
    if (RESERVED_SLUGS.has(r.slug)) throw new HTTPException(400, { message: "this role is not assignable to employees" });
    return r;
  }
  const slug = (opts.role ?? "").trim();
  if (!slug || RESERVED_SLUGS.has(slug)) {
    throw new HTTPException(400, { message: "invalid or unassignable employee role" });
  }
  const [r] = await tx<{ id: string; slug: string; name: string; permissions: string[]; is_system: boolean }[]>`
    SELECT id, slug, name, permissions, is_system FROM employee_roles WHERE tenant_id = ${tenantId} AND slug = ${slug}`;
  if (!r) throw new HTTPException(400, { message: `unknown role: ${slug}` });
  return r;
}

/* ───────── Part 2: Roles Tab ───────── */
employees.get("/roles", requirePermission("employees.view"), async (c) => {
  const actor = c.get("user");
  const roles = await tenantTx(c.get("deps").sql, actor, async (tx) => {
    await ensureDefaultRoles(tx, actor.tenantId);
    return tx<{
      id: string;
      slug: string;
      name: string;
      description: string;
      permissions: string[];
      isSystem: boolean;
      employeeCount: number;
    }[]>`
      SELECT er.id, er.slug, er.name, er.description, er.permissions, er.is_system AS "isSystem",
             (SELECT COUNT(*)::int FROM users u
              WHERE u.tenant_id = er.tenant_id
                AND (u.role_id = er.id OR (u.role_id IS NULL AND u.role = er.slug))) AS "employeeCount"
      FROM employee_roles er
      ORDER BY er.is_system DESC, er.created_at ASC, er.name ASC`;
  });
  return c.json({
    allPermissions: [...PERMISSIONS],
    roles: roles.map((r) => ({ ...r, role: r.slug })),
  });
});

employees.post(
  "/roles",
  requirePermission("employees.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(2).max(60),
    description: z.string().trim().max(240).default(""),
    copyFromRoleId: z.string().uuid().optional(),
    permissions: z.array(z.enum(PERMISSIONS)).optional(),
  })),
  async (c) => {
    const actor = c.get("user");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, actor, async (tx) => {
      await ensureDefaultRoles(tx, actor.tenantId);
      let baseSlug = slugifyRoleName(b.name);
      if (RESERVED_SLUGS.has(baseSlug)) throw new HTTPException(400, { message: "reserved role name" });
      const [dupSlug] = await tx`SELECT id FROM employee_roles WHERE tenant_id = ${actor.tenantId} AND slug = ${baseSlug}`;
      if (dupSlug) baseSlug = `${baseSlug}_${Date.now().toString(36).slice(-4)}`;

      let initialPerms: Permission[] = [];
      if (b.copyFromRoleId) {
        const [src] = await tx<{ permissions: string[] }[]>`
          SELECT permissions FROM employee_roles WHERE id = ${b.copyFromRoleId}`;
        if (!src) throw new HTTPException(404, { message: "source role to copy from not found" });
        initialPerms = src.permissions.filter((p): p is Permission => VALID_PERMS.has(p) && !NON_DELEGABLE.has(p as Permission));
      }
      if (b.permissions !== undefined) {
        const check = validateGrant(actor.permissions, b.permissions);
        if (!check.ok) throw new HTTPException(403, { message: `cannot grant: ${check.denied.join(", ")}` });
        initialPerms = b.permissions;
      }

      const [ins] = await tx<{ id: string; slug: string; name: string; description: string; permissions: string[]; isSystem: boolean }[]>`
        INSERT INTO employee_roles (tenant_id, slug, name, description, permissions, is_system)
        VALUES (${actor.tenantId}, ${baseSlug}, ${b.name}, ${b.description}, ${initialPerms}, false)
        RETURNING id, slug, name, description, permissions, is_system AS "isSystem"`;
      await appendActivity(tx, actor.tenantId, {
        actorId: actor.userId,
        action: "role.created",
        entity: "employee_role",
        entityId: ins!.id,
        diff: { name: b.name, slug: baseSlug, copiedFrom: b.copyFromRoleId ?? null },
      });
      return { ...ins!, role: ins!.slug, employeeCount: 0 };
    }).catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new HTTPException(409, { message: "role name already exists" });
      }
      throw e;
    });
    return c.json(out, 201);
  },
);

employees.patch(
  "/roles/:id",
  requirePermission("employees.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(2).max(60).optional(),
    description: z.string().trim().max(240).optional(),
    permissions: z.array(z.enum(PERMISSIONS)).optional(),
  })),
  async (c) => {
    const actor = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    if (b.permissions !== undefined) {
      const check = validateGrant(actor.permissions, b.permissions);
      if (!check.ok) throw new HTTPException(403, { message: `cannot grant: ${check.denied.join(", ")}` });
    }
    await tenantTx(c.get("deps").sql, actor, async (tx) => {
      const [cur] = await tx<{ id: string; is_system: boolean; slug: string }[]>`
        SELECT id, is_system, slug FROM employee_roles WHERE id = ${id}`;
      if (!cur) throw new HTTPException(404, { message: "role not found" });
      if (cur.is_system || cur.slug === "merchant") {
        throw new HTTPException(403, { message: "Merchant role is fixed and cannot be edited" });
      }
      await tx`
        UPDATE employee_roles
        SET name = COALESCE(${b.name ?? null}, name),
            description = COALESCE(${b.description ?? null}, description),
            permissions = COALESCE(${b.permissions ?? null}, permissions),
            updated_at = now()
        WHERE id = ${id}`;
      await appendActivity(tx, actor.tenantId, {
        actorId: actor.userId,
        action: "role.updated",
        entity: "employee_role",
        entityId: id,
        diff: { name: b.name, permissionsCount: b.permissions?.length },
      });
    }).catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new HTTPException(409, { message: "role name already exists" });
      }
      throw e;
    });
    return c.json({ ok: true });
  },
);

employees.delete("/roles/:id", requirePermission("employees.manage"), async (c) => {
  const actor = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, actor, async (tx) => {
    const [cur] = await tx<{ id: string; slug: string; name: string; is_system: boolean }[]>`
      SELECT id, slug, name, is_system FROM employee_roles WHERE id = ${id}`;
    if (!cur) throw new HTTPException(404, { message: "role not found" });
    if (cur.is_system || cur.slug === "merchant") {
      throw new HTTPException(403, { message: "Merchant role is fixed and cannot be deleted" });
    }
    const [cnt] = await tx<{ c: number }[]>`
      SELECT COUNT(*)::int AS c FROM users
      WHERE tenant_id = ${actor.tenantId} AND (role_id = ${id} OR (role_id IS NULL AND role = ${cur.slug}))`;
    if (Number(cnt?.c ?? 0) > 0) {
      throw new HTTPException(409, {
        message: `Cannot delete role "${cur.name}": ${cnt!.c} employee(s) use this role`,
      });
    }
    await keepDeleted(tx, actor.tenantId, actor.userId, { section: "employees", table: "employee_roles", id, name: cur.name });
    await tx`DELETE FROM employee_roles WHERE id = ${id}`;
    await appendActivity(tx, actor.tenantId, {
      actorId: actor.userId,
      action: "role.deleted",
      entity: "employee_role",
      entityId: id,
      diff: { name: cur.name, slug: cur.slug },
    });
  });
  return c.json({ ok: true });
});

/* ───────── Part 1: Employees List, Create, Edit, Deactivate/Reactivate ───────── */
employees.get("/", requirePermission("employees.view"), async (c) => {
  const actor = c.get("user");
  const data = await tenantTx(c.get("deps").sql, actor, async (tx) => {
    await ensureDefaultRoles(tx, actor.tenantId);
    const users = await tx<{
      id: string;
      employeeCode: string | null;
      username: string | null;
      email: string;
      name: string;
      phone: string | null;
      presentAddress: string | null;
      nidNumber: string | null;
      idCardNumber: string | null;
      photoDataUrl: string | null;
      joiningDate: string | null;
      salaryPaisa: string;
      role: string;
      roleId: string | null;
      roleName: string | null;
      rolePermissions: string[] | null;
      permissions: string[];
      revokedPermissions: string[];
      active: boolean;
      homeBranchId: string | null;
      homeBranchName: string | null;
      managedBranchId: string | null;
      managedBranchName: string | null;
      specificClientsOnly: boolean;
      createdAt: string;
    }[]>`
      SELECT u.id, u.employee_code AS "employeeCode", u.username::text AS username, u.email::text AS email,
             u.name, u.phone, u.present_address AS "presentAddress", u.nid_number AS "nidNumber",
             u.id_card_number AS "idCardNumber", u.photo_data_url AS "photoDataUrl",
             to_char(u.joining_date, 'YYYY-MM-DD') AS "joiningDate",
             u.salary_paisa AS "salaryPaisa",
             u.role, u.role_id AS "roleId",
             COALESCE(er.name, INITCAP(u.role)) AS "roleName",
             er.permissions AS "rolePermissions",
             u.permissions, u.revoked_permissions AS "revokedPermissions", u.active,
             u.hard_locked AS "hardLocked", u.locked_until AS "lockedUntil",
             u.home_branch_id AS "homeBranchId", hb.name AS "homeBranchName",
             u.managed_branch_id AS "managedBranchId", mb.name AS "managedBranchName",
             u.specific_clients_only AS "specificClientsOnly",
             u.created_at AS "createdAt"
      FROM users u
      LEFT JOIN employee_roles er ON er.id = u.role_id OR (u.role_id IS NULL AND er.tenant_id = u.tenant_id AND er.slug = u.role)
      LEFT JOIN branches hb ON hb.id = u.home_branch_id
      LEFT JOIN branches mb ON mb.id = u.managed_branch_id
      WHERE u.role NOT IN ('reseller', 'sub_reseller', 'retailer') AND u.deleted_at IS NULL
      ORDER BY (u.role = 'merchant') DESC, u.created_at ASC`;

    const brRows = await tx<{ user_id: string; branch_id: string }[]>`SELECT user_id, branch_id FROM employee_branches`;
    const clRows = await tx<{ user_id: string; client_id: string }[]>`SELECT user_id, client_id FROM employee_clients`;

    const brMap = new Map<string, string[]>();
    for (const r of brRows) brMap.set(r.user_id, [...(brMap.get(r.user_id) ?? []), r.branch_id]);
    const clMap = new Map<string, string[]>();
    for (const r of clRows) clMap.set(r.user_id, [...(clMap.get(r.user_id) ?? []), r.client_id]);

    const items = users.map((u) => {
      const rolePerms = u.rolePermissions ?? [...(ROLE_PRESETS[u.role as Role] ?? [])];
      const effectivePermissions = [
        ...computeEffectivePermissions(u.role, u.permissions, rolePerms, u.revokedPermissions, VALID_PERMS),
      ];
      return {
        ...u,
        salaryPaisa: Number(u.salaryPaisa),
        rolePermissions: rolePerms,
        effectivePermissions,
        branchIds: brMap.get(u.id) ?? [],
        clientIds: clMap.get(u.id) ?? [],
      };
    });

    const staffOnly = items.filter((u) => u.role !== "merchant");
    const activeStaff = staffOnly.filter((u) => u.active);
    const summary = {
      totalEmployees: staffOnly.length,
      activeCount: activeStaff.length,
      inactiveCount: staffOnly.length - activeStaff.length,
      totalMonthlySalaryPaisa: activeStaff.reduce((s, u) => s + u.salaryPaisa, 0),
    };
    return { items, summary };
  });
  return c.json(data);
});

employees.post(
  "/",
  requirePermission("employees.manage"),
  zValidator("json", z.object({
    email: z.string().email(),
    username: z.string().trim().min(2).max(64).regex(/^[A-Za-z0-9._@-]+$/).optional(),
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().max(30).nullable().optional(),
    presentAddress: z.string().trim().max(300).nullable().optional(),
    nidNumber: z.string().trim().max(40).nullable().optional(),
    idCardNumber: z.string().trim().max(40).nullable().optional(),
    photoDataUrl: Photo.nullable().optional(),
    joiningDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    salaryTaka: z.number().nonnegative().max(10_000_000).default(0),
    role: z.string().trim().min(1).max(60).optional(),
    roleId: z.string().uuid().optional(),
    permissions: z.array(z.enum(PERMISSIONS)).default([]),
    password: z.string().min(6).max(200),
    homeBranchId: z.string().uuid().nullable().optional(),
    managedBranchId: z.string().uuid().nullable().optional(),
    branchIds: z.array(z.string().uuid()).optional(),
    specificClientsOnly: z.boolean().default(false),
    clientIds: z.array(z.string().uuid()).optional(),
  })),
  async (c) => {
    const actor = c.get("user");
    const b = c.req.valid("json");

    if (b.managedBranchId && b.homeBranchId && b.managedBranchId !== b.homeBranchId) {
      throw new HTTPException(400, { message: "Managed branch must be selected from employee's Home Branch" });
    }
    const homeBranch = b.homeBranchId ?? b.managedBranchId ?? actor.branchId;
    const username = (b.username ?? b.email).trim();
    const salaryPaisa = takaToPaisa(b.salaryTaka);

    const row = await tenantTx(c.get("deps").sql, actor, async (tx) => {
      const resolvedRole = await resolveRoleForTenant(tx, actor.tenantId, { roleId: b.roleId, role: b.role });
      const rolePerms = resolvedRole.permissions.filter((p): p is Permission => VALID_PERMS.has(p));
      const requested = new Set<Permission>([...rolePerms, ...b.permissions]);
      const check = validateGrant(actor.permissions, requested);
      if (!check.ok) throw new HTTPException(403, { message: `cannot grant: ${check.denied.join(", ")}` });

      const roleSet = new Set<string>(rolePerms);
      const extraPerms = b.permissions.filter((p) => !roleSet.has(p));

      const [cnt] = await tx<{ value: string }[]>`
        INSERT INTO counters (tenant_id, name, value) VALUES (${actor.tenantId}, 'employee_code', 1)
        ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1
        RETURNING value`;
      const employeeCode = `EMP-${String(Number(cnt?.value ?? 1)).padStart(3, "0")}`;

      const hash = await hashPassword(b.password);
      const branchesToLink =
        b.branchIds !== undefined
          ? Array.from(new Set(b.branchIds))
          : homeBranch
            ? [homeBranch]
            : [];
      const initialSessionBranch =
        branchesToLink.length > 0 && (!homeBranch || !branchesToLink.includes(homeBranch))
          ? branchesToLink[0]!
          : homeBranch;

      const [r] = await tx<{ id: string }[]>`
        INSERT INTO users (
          tenant_id, branch_id, home_branch_id, managed_branch_id, specific_clients_only,
          employee_code, username, email, name, phone, present_address, nid_number, id_card_number, photo_data_url, joining_date, salary_paisa,
          role, role_id, permissions, revoked_permissions, password_hash
        )
        VALUES (
          ${actor.tenantId}, ${initialSessionBranch}, ${homeBranch}, ${b.managedBranchId ?? null}, ${b.specificClientsOnly},
          ${employeeCode}, ${username}, ${b.email}, ${b.name}, ${b.phone ?? null}, ${b.presentAddress ?? null}, ${b.nidNumber ?? null}, ${b.idCardNumber || null}, ${b.photoDataUrl ?? null}, ${b.joiningDate ?? null}::date, ${salaryPaisa},
          ${resolvedRole.slug}, ${resolvedRole.id}, ${extraPerms}, '{}', ${hash}
        )
        RETURNING id`;

      for (const bid of branchesToLink) {
        await tx`
          INSERT INTO employee_branches (tenant_id, user_id, branch_id)
          VALUES (${actor.tenantId}, ${r!.id}, ${bid}) ON CONFLICT DO NOTHING`;
      }
      if (b.specificClientsOnly && b.clientIds?.length) {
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
        diff: {
          employeeCode,
          username,
          role: resolvedRole.slug,
          homeBranchId: homeBranch,
          managedBranchId: b.managedBranchId ?? null,
          specificClientsOnly: b.specificClientsOnly,
          salaryTaka: b.salaryTaka,
        },
      });
      return { id: r!.id, employeeCode, username };
    }).catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        const msg = String((e as { detail?: string; constraint_name?: string }).constraint_name ?? "");
        throw new HTTPException(409, { message: msg.includes("username") ? "username already in use" : "email or username already in use" });
      }
      throw e;
    });
    return c.json(row, 201);
  },
);

employees.patch(
  "/:id",
  requirePermission("employees.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(120).optional(),
    email: z.string().email().optional(),
    username: z.string().trim().min(2).max(64).regex(/^[A-Za-z0-9._@-]+$/).optional(),
    password: z.string().min(6).max(200).optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    presentAddress: z.string().trim().max(300).nullable().optional(),
    nidNumber: z.string().trim().max(40).nullable().optional(),
    idCardNumber: z.string().trim().max(40).nullable().optional(),
    photoDataUrl: Photo.nullable().optional(),
    joiningDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    salaryTaka: z.number().nonnegative().max(10_000_000).optional(),
    role: z.string().trim().min(1).max(60).optional(),
    roleId: z.string().uuid().optional(),
    permissions: z.array(z.enum(PERMISSIONS)).optional(),
    homeBranchId: z.string().uuid().nullable().optional(),
    managedBranchId: z.string().uuid().nullable().optional(),
    branchIds: z.array(z.string().uuid()).optional(),
    specificClientsOnly: z.boolean().optional(),
    clientIds: z.array(z.string().uuid()).optional(),
  })),
  async (c) => {
    const actor = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");

    await tenantTx(c.get("deps").sql, actor, async (tx) => {
      const [cur] = await tx<{ home_branch_id: string | null; role: string; role_id: string | null }[]>`
        SELECT home_branch_id, role, role_id FROM users WHERE id = ${id} AND role <> 'merchant'`;
      if (!cur) throw new HTTPException(404, { message: "employee not found" });

      let nextRoleSlug: string | null = null;
      let nextRoleId: string | null = null;
      let nextRolePerms: Permission[] = [];
      if (b.roleId || b.role) {
        const resolved = await resolveRoleForTenant(tx, actor.tenantId, { roleId: b.roleId, role: b.role });
        nextRoleSlug = resolved.slug;
        nextRoleId = resolved.id;
        nextRolePerms = resolved.permissions.filter((p): p is Permission => VALID_PERMS.has(p));
      }

      if (b.permissions || nextRoleSlug) {
        const requested = new Set<Permission>([...nextRolePerms, ...(b.permissions ?? [])]);
        const check = validateGrant(actor.permissions, requested);
        if (!check.ok) throw new HTTPException(403, { message: `cannot grant: ${check.denied.join(", ")}` });
      }

      const nextHome = b.homeBranchId !== undefined ? b.homeBranchId : cur.home_branch_id;
      if (b.managedBranchId && nextHome && b.managedBranchId !== nextHome) {
        throw new HTTPException(400, { message: "Managed branch must match employee's Home Branch" });
      }

      const pwHash = b.password ? await hashPassword(b.password) : null;
      const salaryPaisa = b.salaryTaka !== undefined ? takaToPaisa(b.salaryTaka) : null;

      await tx`
        UPDATE users
        SET name = COALESCE(${b.name ?? null}, name),
            email = COALESCE(${b.email ?? null}, email),
            username = COALESCE(${b.username ?? null}, username),
            password_hash = COALESCE(${pwHash}, password_hash),
            phone = CASE WHEN ${b.phone !== undefined} THEN ${b.phone ?? null} ELSE phone END,
            present_address = CASE WHEN ${b.presentAddress !== undefined} THEN ${b.presentAddress ?? null} ELSE present_address END,
            nid_number = CASE WHEN ${b.nidNumber !== undefined} THEN ${b.nidNumber ?? null} ELSE nid_number END,
            id_card_number = CASE WHEN ${b.idCardNumber !== undefined} THEN ${b.idCardNumber || null} ELSE id_card_number END,
            photo_data_url = CASE WHEN ${b.photoDataUrl !== undefined} THEN ${b.photoDataUrl ?? null} ELSE photo_data_url END,
            joining_date = CASE WHEN ${b.joiningDate !== undefined} THEN ${b.joiningDate ?? null}::date ELSE joining_date END,
            salary_paisa = COALESCE(${salaryPaisa}, salary_paisa),
            role = COALESCE(${nextRoleSlug}, role),
            role_id = COALESCE(${nextRoleId}, role_id),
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
        if (b.branchIds.length > 0) {
          await tx`
            UPDATE users SET branch_id = ${b.branchIds[0]!}
            WHERE id = ${id} AND (branch_id IS NULL OR branch_id <> ALL(${b.branchIds}::uuid[]))`;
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
        diff: { role: nextRoleSlug ?? b.role, managedBranchId: b.managedBranchId, specificClientsOnly: b.specificClientsOnly },
      });
    }).catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new HTTPException(409, { message: "email or username already in use" });
      }
      throw e;
    });
    return c.json({ ok: true });
  },
);

/** Everything about one employee on one page. */
employees.get("/:id/profile", requirePermission("employees.view"), async (c) => {
  const actor = c.get("user");
  const id = c.req.param("id");
  const month = dhakaToday().slice(0, 7);
  const data = await tenantTx(c.get("deps").sql, actor, async (tx) => {
    const [e] = await tx<Record<string, unknown>[]>`
      SELECT u.id, u.employee_code AS "employeeCode", u.name, u.username::text AS username, u.email::text AS email, u.phone,
             u.present_address AS "presentAddress", u.nid_number AS "nidNumber", u.id_card_number AS "idCardNumber",
             u.photo_data_url AS "photoDataUrl", to_char(u.joining_date, 'YYYY-MM-DD') AS "joiningDate", u.salary_paisa::float8 AS "salaryPaisa",
             COALESCE(er.name, INITCAP(u.role)) AS "roleName", u.active, u.created_at AS "createdAt",
             hb.name AS "homeBranchName", mb.name AS "managedBranchName", u.specific_clients_only AS "specificClientsOnly",
             (SELECT array_agg(b.name ORDER BY b.name) FROM employee_branches eb JOIN branches b ON b.id = eb.branch_id WHERE eb.user_id = u.id) AS branches,
             (SELECT COUNT(*)::int FROM employee_clients ec WHERE ec.user_id = u.id) AS "clientCount",
             (SELECT MAX(s.created_at) FROM sessions s WHERE s.user_id = u.id) AS "lastLoginAt"
      FROM users u
      LEFT JOIN employee_roles er ON er.id = u.role_id OR (u.role_id IS NULL AND er.tenant_id = u.tenant_id AND er.slug = u.role)
      LEFT JOIN branches hb ON hb.id = u.home_branch_id
      LEFT JOIN branches mb ON mb.id = u.managed_branch_id
      WHERE u.id = ${id} AND u.deleted_at IS NULL AND u.role NOT IN ('merchant', 'reseller', 'sub_reseller', 'retailer')`;
    if (!e) throw new HTTPException(404, { message: "employee not found" });
    const [work] = await tx`
      SELECT (SELECT COALESCE(SUM(amount_paisa), 0)::float8 FROM payments p WHERE p.collector_id = ${id} AND NOT p.is_reversed AND NOT COALESCE(p.is_test, false)
                AND to_char(p.received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = ${month}) AS "collectedMonthPaisa",
             (SELECT COUNT(*)::int FROM payments p WHERE p.collector_id = ${id} AND NOT p.is_reversed AND NOT COALESCE(p.is_test, false)
                AND to_char(p.received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = ${month}) AS "collectionsMonth",
             (SELECT COUNT(*)::int FROM tickets k WHERE k.assignee_id = ${id} AND k.deleted_at IS NULL AND k.status IN ('open', 'in_progress')) AS "openTickets",
             (SELECT COUNT(*)::int FROM field_schedules f WHERE f.technician_id = ${id} AND f.status = 'completed'
                AND to_char(f.scheduled_date, 'YYYY-MM') = ${month}) AS "jobsDoneMonth"`;
    const payroll = await tx`
      SELECT month, salary_paisa::float8 AS "salaryPaisa", advance_paisa::float8 AS "advancePaisa", paid_paisa::float8 AS "paidPaisa", status, paid_at AS "paidAt"
      FROM employee_payroll WHERE user_id = ${id} ORDER BY month DESC LIMIT 12`;
    const activity = actor.permissions.has("activity.view")
      ? await tx`SELECT seq::text AS seq, action, entity, created_at AS "createdAt" FROM activity_log WHERE actor_id = ${id} ORDER BY seq DESC LIMIT 20`
      : [];
    return { employee: { ...e, branches: e["branches"] ?? [] }, work, payroll, activity };
  });
  return c.json(data);
});

/** To the trash: the login stops at once, every record this person made stays. */
employees.delete("/:id", requirePermission("employees.manage"), async (c) => {
  const actor = c.get("user");
  const id = c.req.param("id");
  if (id === actor.userId) throw new HTTPException(422, { message: "you cannot delete yourself" });
  await tenantTx(c.get("deps").sql, actor, async (tx) => {
    const [e] = await tx<{ name: string }[]>`
      UPDATE users SET active = false, deleted_at = now(), managed_branch_id = NULL
      WHERE id = ${id} AND deleted_at IS NULL AND role NOT IN ('merchant', 'reseller', 'sub_reseller', 'retailer') RETURNING name`;
    if (!e) throw new HTTPException(404, { message: "employee not found" });
    await tx`DELETE FROM sessions WHERE user_id = ${id}`;
    await keepDeleted(tx, actor.tenantId, actor.userId, { section: "employees", table: "users", id, name: e.name, reset: { deleted_at: null } });
    await appendActivity(tx, actor.tenantId, { actorId: actor.userId, action: "employee.deleted", entity: "user", entityId: id, diff: { name: e.name } });
  });
  return c.json({ ok: true });
});

/* ───────── Part 3: Per-Employee Permissions Override Matrix ───────── */
employees.put(
  "/:id/permissions",
  requirePermission("employees.manage"),
  zValidator("json", z.object({
    effectivePermissions: z.array(z.enum(PERMISSIONS)),
  })),
  async (c) => {
    const actor = c.get("user");
    const id = c.req.param("id");
    const { effectivePermissions } = c.req.valid("json");

    const check = validateGrant(actor.permissions, effectivePermissions);
    if (!check.ok) throw new HTTPException(403, { message: `cannot grant: ${check.denied.join(", ")}` });

    const out = await tenantTx(c.get("deps").sql, actor, async (tx) => {
      await ensureDefaultRoles(tx, actor.tenantId);
      const [emp] = await tx<{ id: string; role: string; role_permissions: string[] | null }[]>`
        SELECT u.id, u.role, er.permissions AS role_permissions
        FROM users u
        LEFT JOIN employee_roles er ON er.id = u.role_id OR (u.role_id IS NULL AND er.tenant_id = u.tenant_id AND er.slug = u.role)
        WHERE u.id = ${id} AND u.role <> 'merchant'`;
      if (!emp) throw new HTTPException(404, { message: "employee not found" });

      const roleDefaults = emp.role_permissions ?? [...(ROLE_PRESETS[emp.role as Role] ?? [])];
      const roleSet = new Set<string>(roleDefaults);
      const effSet = new Set<string>(effectivePermissions);

      const extra = effectivePermissions.filter((p) => !roleSet.has(p));
      const revoked = roleDefaults.filter((p) => !effSet.has(p));

      await tx`
        UPDATE users
        SET permissions = ${extra}, revoked_permissions = ${revoked}
        WHERE id = ${id}`;

      await appendActivity(tx, actor.tenantId, {
        actorId: actor.userId,
        action: "employee.permissions_updated",
        entity: "user",
        entityId: id,
        diff: { extraCount: extra.length, revokedCount: revoked.length, extra, revoked },
      });

      return {
        ok: true,
        rolePermissions: roleDefaults,
        extraPermissions: extra,
        revokedPermissions: revoked,
        effectivePermissions,
      };
    });
    return c.json(out);
  },
);

employees.post("/:id/deactivate", requirePermission("employees.manage"), async (c) => {
  const actor = c.get("user");
  const id = c.req.param("id");
  if (id === actor.userId) throw new HTTPException(422, { message: "you cannot deactivate yourself" });
  const n = await tenantTx(c.get("deps").sql, actor, async (tx) => {
    const r = await tx`UPDATE users SET active = false WHERE id = ${id} AND role <> 'merchant'`;
    if (r.count) {
      await tx`DELETE FROM sessions WHERE user_id = ${id}`; // log them out everywhere; past records stay intact
      await appendActivity(tx, actor.tenantId, { actorId: actor.userId, action: "employee.deactivated", entity: "user", entityId: id });
    }
    return r.count;
  });
  if (!n) throw new HTTPException(404, { message: "employee not found" });
  return c.json({ ok: true });
});

employees.post("/:id/unlock-login", requirePermission("employees.manage"), async (c) => {
  const actor = c.get("user");
  if (actor.role !== "merchant") {
    throw new HTTPException(403, { message: "Only Merchant or Super Admin can unlock login" });
  }
  const id = c.req.param("id");
  const ok = await tenantTx(c.get("deps").sql, actor, async (tx) => {
    const r = await tx`
      UPDATE users
      SET failed_login_count = 0, locked_until = NULL, hard_locked = false, lock_reason = NULL
      WHERE id = ${id} AND role <> 'merchant'`;
    if (r.count) {
      await appendActivity(tx, actor.tenantId, {
        actorId: actor.userId,
        action: "employee.login_unlocked",
        entity: "user",
        entityId: id,
      });
    }
    return r.count;
  });
  if (!ok) throw new HTTPException(404, { message: "employee not found" });
  return c.json({ ok: true });
});

employees.post("/:id/reactivate", requirePermission("employees.manage"), async (c) => {
  const actor = c.get("user");
  const id = c.req.param("id");
  const n = await tenantTx(c.get("deps").sql, actor, async (tx) => {
    const r = await tx`UPDATE users SET active = true WHERE id = ${id} AND role <> 'merchant' AND deleted_at IS NULL`;
    if (r.count) {
      await appendActivity(tx, actor.tenantId, { actorId: actor.userId, action: "employee.reactivated", entity: "user", entityId: id });
    }
    return r.count;
  });
  if (!n) throw new HTTPException(404, { message: "employee not found" });
  return c.json({ ok: true });
});

/* ───────── Part 4: Payroll + Accounts Expense Linkage ───────── */
async function listPayAccounts(tx: Tx, tenantId: string) {
  const cashBalancePaisa = await getCashBalancePaisa(tx, tenantId);
  const banks = await tx<{
    id: string;
    accountName: string;
    bankName: string;
    accountNo: string;
    openingBalancePaisa: string;
    creditsPaisa: string;
    debitsPaisa: string;
  }[]>`
    SELECT ba.id, ba.account_name AS "accountName", ba.bank_name AS "bankName", ba.account_no AS "accountNo",
           ba.opening_balance_paisa AS "openingBalancePaisa",
           COALESCE((SELECT SUM(bt.amount_paisa) FROM bank_transactions bt WHERE bt.bank_account_id = ba.id AND bt.kind IN ('deposit', 'income', 'transfer_in')), 0) AS "creditsPaisa",
           COALESCE((SELECT SUM(bt.amount_paisa) FROM bank_transactions bt WHERE bt.bank_account_id = ba.id AND bt.kind IN ('withdraw', 'expense', 'transfer_out')), 0) AS "debitsPaisa"
    FROM bank_accounts ba
    WHERE ba.status = 'active'
    ORDER BY ba.created_at ASC`;

  return [
    { id: "cash", accountType: "cash" as const, bankAccountId: null, label: "Cash", balancePaisa: cashBalancePaisa },
    ...banks.map((b) => ({
      id: b.id,
      accountType: "bank" as const,
      bankAccountId: b.id,
      label: `${b.bankName} — ${b.accountName} (${b.accountNo})`,
      balancePaisa: Number(b.openingBalancePaisa) + Number(b.creditsPaisa) - Number(b.debitsPaisa),
    })),
  ];
}

async function ensureSalaryCategory(tx: Tx, tenantId: string): Promise<string> {
  const [ex] = await tx<{ id: string }[]>`SELECT id FROM expense_categories WHERE name = 'Salary' LIMIT 1`;
  if (ex) return ex.id;
  const [ins] = await tx<{ id: string }[]>`
    INSERT INTO expense_categories (tenant_id, name) VALUES (${tenantId}, 'Salary')
    ON CONFLICT (tenant_id, name) DO UPDATE SET name = EXCLUDED.name
    RETURNING id`;
  return ins!.id;
}

async function executePayrollPay(
  tx: Tx,
  actor: { tenantId: string; userId: string },
  opts: {
    payrollId: string;
    userId: string;
    month: string;
    amountPaisa?: number;
    accountType?: "cash" | "bank";
    bankAccountId?: string | null;
    note?: string;
  },
) {
  const [cur] = await tx<{
    id: string;
    user_id: string;
    month: string;
    salary_paisa: string;
    advance_paisa: string;
    paid_paisa: string;
    status: string;
  }[]>`
    SELECT id, user_id, month, salary_paisa, advance_paisa, paid_paisa, status
    FROM employee_payroll WHERE id = ${opts.payrollId} FOR UPDATE`;
  if (!cur) throw new HTTPException(404, { message: "payroll record not found" });
  if (cur.status === "paid") {
    throw new HTTPException(409, { message: `Already paid for ${cur.month}; cannot pay twice` });
  }

  const [emp] = await tx<{ name: string; employee_code: string | null; home_branch_id: string | null }[]>`
    SELECT name, employee_code, home_branch_id FROM users WHERE id = ${cur.user_id}`;
  if (!emp) throw new HTTPException(404, { message: "employee not found" });

  const payable = Math.max(0, Number(cur.salary_paisa) - Number(cur.advance_paisa));
  const due = Math.max(0, payable - Number(cur.paid_paisa));
  const addPaisa = opts.amountPaisa ?? due;
  if (addPaisa <= 0) throw new HTTPException(400, { message: "Nothing due to pay" });

  // Account deduction + Accounts Salary expense creation when pay account specified (Part 4.4–4.5)
  if (opts.accountType === "bank") {
    if (!opts.bankAccountId) throw new HTTPException(400, { message: "Select a bank account to pay from" });
    const accts = await listPayAccounts(tx, actor.tenantId);
    const chosen = accts.find((a) => a.accountType === "bank" && a.bankAccountId === opts.bankAccountId);
    if (!chosen) throw new HTTPException(404, { message: "Bank account not found or inactive" });
    if (chosen.balancePaisa < addPaisa) {
      throw new HTTPException(400, {
        message: `Insufficient balance in ${chosen.label} (available ৳${(chosen.balancePaisa / 100).toFixed(0)}, needed ৳${(addPaisa / 100).toFixed(0)})`,
      });
    }
    const expNote = `Salary: ${emp.name}${emp.employee_code ? ` (${emp.employee_code})` : ""} — ${cur.month}${opts.note ? ` · ${opts.note}` : ""}`;
    await tx`
      INSERT INTO bank_transactions (tenant_id, bank_account_id, kind, amount_paisa, reference, note, actor_id, occurred_on)
      VALUES (${actor.tenantId}, ${opts.bankAccountId}, 'expense', ${addPaisa}, ${emp.employee_code ?? cur.month}, ${expNote}, ${actor.userId}, ${dhakaToday()})`;
    const catId = await ensureSalaryCategory(tx, actor.tenantId);
    await addExpense(tx, actor.tenantId, actor.userId, {
      categoryId: catId,
      amountPaisa: addPaisa,
      spentOn: dhakaToday(),
      note: expNote,
      branchId: emp.home_branch_id,
      accountType: "bank",
      bankAccountId: opts.bankAccountId,
      payrollId: cur.id,
    });
  } else if (opts.accountType === "cash") {
    const cashBal = await getCashBalancePaisa(tx, actor.tenantId);
    if (cashBal < addPaisa) {
      throw new HTTPException(400, {
        message: `Insufficient balance in Cash account (available ৳${(cashBal / 100).toFixed(0)}, needed ৳${(addPaisa / 100).toFixed(0)})`,
      });
    }
    const expNote = `Salary: ${emp.name}${emp.employee_code ? ` (${emp.employee_code})` : ""} — ${cur.month}${opts.note ? ` · ${opts.note}` : ""}`;
    const catId = await ensureSalaryCategory(tx, actor.tenantId);
    await addExpense(tx, actor.tenantId, actor.userId, {
      categoryId: catId,
      amountPaisa: addPaisa,
      spentOn: dhakaToday(),
      note: expNote,
      branchId: emp.home_branch_id,
      accountType: "cash",
      payrollId: cur.id,
    });
  }

  const nextPaid = Number(cur.paid_paisa) + addPaisa;
  const status = nextPaid >= payable ? "paid" : "partial";
  await tx`
    UPDATE employee_payroll
    SET paid_paisa = ${nextPaid},
        status = ${status},
        paid_at = now(),
        paid_by = ${actor.userId},
        paid_account_type = ${opts.accountType ?? null},
        paid_bank_account_id = ${opts.accountType === "bank" ? (opts.bankAccountId ?? null) : null},
        note = COALESCE(${opts.note ?? null}, note)
    WHERE id = ${cur.id}`;

  await appendActivity(tx, actor.tenantId, {
    actorId: actor.userId,
    action: "payroll.paid",
    entity: "employee_payroll",
    entityId: cur.id,
    diff: {
      employeeCode: emp.employee_code,
      employeeName: emp.name,
      month: cur.month,
      amountPaisa: addPaisa,
      accountType: opts.accountType ?? null,
      bankAccountId: opts.bankAccountId ?? null,
      status,
      nextPaid,
    },
  });
  return { ok: true, id: cur.id, status, paidPaisa: nextPaid };
}

employees.get("/payroll", requirePermission("employees.view"), async (c) => {
  const actor = c.get("user");
  const month = c.req.query("month") ?? dhakaToday().slice(0, 7);
  const data = await tenantTx(c.get("deps").sql, actor, async (tx) => {
    await ensureDefaultRoles(tx, actor.tenantId);
    const rows = await tx<{
      userId: string;
      employeeCode: string | null;
      employeeName: string;
      photoDataUrl: string | null;
      role: string;
      roleName: string;
      homeBranchId: string | null;
      homeBranchName: string | null;
      userSalaryPaisa: string;
      payrollId: string | null;
      epSalaryPaisa: string | null;
      epAdvancePaisa: string | null;
      epPaidPaisa: string | null;
      epStatus: string | null;
      note: string | null;
      paidAt: string | null;
      paidByName: string | null;
      paidAccountType: string | null;
    }[]>`
      SELECT u.id AS "userId", u.employee_code AS "employeeCode", u.name AS "employeeName",
             u.photo_data_url AS "photoDataUrl",
             u.role, COALESCE(er.name, INITCAP(u.role)) AS "roleName",
             u.home_branch_id AS "homeBranchId", hb.name AS "homeBranchName",
             u.salary_paisa AS "userSalaryPaisa",
             ep.id AS "payrollId",
             ep.salary_paisa AS "epSalaryPaisa", ep.advance_paisa AS "epAdvancePaisa",
             ep.paid_paisa AS "epPaidPaisa", ep.status AS "epStatus", ep.note,
             ep.paid_at AS "paidAt", pb.name AS "paidByName", ep.paid_account_type AS "paidAccountType"
      FROM users u
      LEFT JOIN employee_roles er ON er.id = u.role_id OR (u.role_id IS NULL AND er.tenant_id = u.tenant_id AND er.slug = u.role)
      LEFT JOIN branches hb ON hb.id = u.home_branch_id
      LEFT JOIN employee_payroll ep ON ep.user_id = u.id AND ep.month = ${month}
      LEFT JOIN users pb ON pb.id = ep.paid_by
      WHERE u.role NOT IN ('merchant', 'reseller', 'sub_reseller', 'retailer')
        AND (u.active = true OR ep.id IS NOT NULL) AND (u.deleted_at IS NULL OR ep.paid_paisa > 0)
      ORDER BY u.created_at ASC, u.name ASC`;

    const items = rows.map((r) => {
      const salaryPaisa = Number(r.epSalaryPaisa ?? r.userSalaryPaisa ?? 0);
      const advancePaisa = Number(r.epAdvancePaisa ?? 0);
      const payablePaisa = Math.max(0, salaryPaisa - advancePaisa);
      const paidPaisa = Number(r.epPaidPaisa ?? 0);
      const duePaisa = r.epStatus === "paid" ? 0 : Math.max(0, payablePaisa - paidPaisa);
      const status = r.epStatus === "paid" ? "paid" : "due";
      return {
        id: r.payrollId ?? r.userId,
        payrollId: r.payrollId,
        userId: r.userId,
        employeeCode: r.employeeCode ?? "—",
        employeeName: r.employeeName,
        photoDataUrl: r.photoDataUrl,
        role: r.role,
        roleName: r.roleName,
        homeBranchId: r.homeBranchId,
        homeBranchName: r.homeBranchName,
        month,
        salaryPaisa,
        advancePaisa,
        payablePaisa,
        paidPaisa,
        duePaisa,
        status,
        note: r.note,
        paidAt: r.paidAt,
        paidByName: r.paidByName,
        paidAccountType: r.paidAccountType,
      };
    });

    const summary = {
      totalSalaryPaisa: items.reduce((s, r) => s + r.salaryPaisa, 0),
      totalAdvancePaisa: items.reduce((s, r) => s + r.advancePaisa, 0),
      totalPayablePaisa: items.reduce((s, r) => s + r.payablePaisa, 0),
      alreadyPaidPaisa: items.reduce((s, r) => s + r.paidPaisa, 0),
      totalDuePaisa: items.reduce((s, r) => s + r.duePaisa, 0),
    };
    const accounts = await listPayAccounts(tx, actor.tenantId);
    return { month, items, summary, accounts };
  });
  return c.json(data);
});

employees.post(
  "/payroll",
  requirePermission("employees.manage"),
  zValidator("json", z.object({
    userId: z.string().uuid(),
    month: z.string().regex(/^\d{4}-\d{2}$/),
    salaryTaka: z.number().nonnegative().max(10_000_000).optional(),
    advanceTaka: z.number().nonnegative().max(10_000_000).default(0),
    note: z.string().trim().max(300).optional(),
  })),
  async (c) => {
    const actor = c.get("user");
    const b = c.req.valid("json");
    const row = await tenantTx(c.get("deps").sql, actor, async (tx) => {
      const [emp] = await tx<{ salary_paisa: string }[]>`SELECT salary_paisa FROM users WHERE id = ${b.userId}`;
      if (!emp) throw new HTTPException(404, { message: "employee not found" });
      const salaryPaisa = b.salaryTaka !== undefined ? takaToPaisa(b.salaryTaka) : Number(emp.salary_paisa);
      const advancePaisa = takaToPaisa(b.advanceTaka);

      const [existing] = await tx<{ status: string }[]>`
        SELECT status FROM employee_payroll WHERE tenant_id = ${actor.tenantId} AND user_id = ${b.userId} AND month = ${b.month}`;
      if (existing?.status === "paid") {
        throw new HTTPException(409, { message: `Already paid for ${b.month}; cannot modify paid payroll` });
      }
      const res = await tx<{ id: string }[]>`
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
        diff: { userId: b.userId, month: b.month, salaryPaisa, advancePaisa },
      });
      return res[0]!;
    });
    return c.json(row, 201);
  },
);

employees.post(
  "/payroll/pay",
  requirePermission("employees.manage"),
  zValidator("json", z.object({
    userId: z.string().uuid(),
    month: z.string().regex(/^\d{4}-\d{2}$/),
    advanceTaka: z.number().nonnegative().max(10_000_000).optional(),
    accountType: z.enum(["cash", "bank"]),
    bankAccountId: z.string().uuid().nullable().optional(),
    note: z.string().trim().max(300).optional(),
  })),
  async (c) => {
    const actor = c.get("user");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, actor, async (tx) => {
      const [emp] = await tx<{ salary_paisa: string }[]>`SELECT salary_paisa FROM users WHERE id = ${b.userId}`;
      if (!emp) throw new HTTPException(404, { message: "employee not found" });

      const [existing] = await tx<{ id: string; status: string }[]>`
        SELECT id, status FROM employee_payroll WHERE tenant_id = ${actor.tenantId} AND user_id = ${b.userId} AND month = ${b.month}`;
      if (existing?.status === "paid") {
        throw new HTTPException(409, { message: `Already paid for ${b.month}; cannot pay twice` });
      }
      let payrollId = existing?.id;
      if (!payrollId) {
        const adv = b.advanceTaka !== undefined ? takaToPaisa(b.advanceTaka) : 0;
        const [ins] = await tx<{ id: string }[]>`
          INSERT INTO employee_payroll (tenant_id, user_id, month, salary_paisa, advance_paisa)
          VALUES (${actor.tenantId}, ${b.userId}, ${b.month}, ${Number(emp.salary_paisa)}, ${adv})
          RETURNING id`;
        payrollId = ins!.id;
      } else if (b.advanceTaka !== undefined) {
        await tx`UPDATE employee_payroll SET advance_paisa = ${takaToPaisa(b.advanceTaka)} WHERE id = ${payrollId}`;
      }

      return executePayrollPay(tx, actor, {
        payrollId,
        userId: b.userId,
        month: b.month,
        accountType: b.accountType,
        bankAccountId: b.bankAccountId ?? null,
        note: b.note,
      });
    });
    return c.json(out);
  },
);

employees.post(
  "/payroll/:id/pay",
  requirePermission("employees.manage"),
  zValidator("json", z.object({
    amountTaka: z.number().positive().max(10_000_000).optional(),
    accountType: z.enum(["cash", "bank"]).optional(),
    bankAccountId: z.string().uuid().nullable().optional(),
    note: z.string().trim().max(300).optional(),
  })),
  async (c) => {
    const actor = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, actor, async (tx) => {
      const [row] = await tx<{ user_id: string; month: string }[]>`
        SELECT user_id, month FROM employee_payroll WHERE id = ${id}`;
      if (!row) throw new HTTPException(404, { message: "payroll record not found" });
      return executePayrollPay(tx, actor, {
        payrollId: id,
        userId: row.user_id,
        month: row.month,
        ...(b.amountTaka !== undefined ? { amountPaisa: takaToPaisa(b.amountTaka) } : {}),
        ...(b.accountType ? { accountType: b.accountType } : {}),
        bankAccountId: b.bankAccountId ?? null,
        note: b.note,
      });
    });
    return c.json(out);
  },
);

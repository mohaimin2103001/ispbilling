import { clientQueryPolicy, isResellerRole } from "@isp/authz";
import { decrypt, encrypt } from "@isp/crypto";
import { allocateClientCode, appendActivity, enqueue, removeClientSecretLive, resolveDefaultBranchId, resolveHierarchyPath, resolveOwnerPromiseDays, setPromiseDate, tenantTx } from "@isp/db";
import { tenantDek } from "../secrets.js";
import { normalizeBdPhone } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { naturalOrder, orderBy, PAGE_MAX } from "../lib/lists.js";
import { assertResellerMaySell, clientPlace } from "../lib/reseller.js";
import type { AppEnv } from "../context.js";
import { reachesAllBranches, getBranchScope, getResellerScopeIds, assertClientInScope, requirePermission, normalizeSearchQuery } from "../middleware.js";

export const clients = new Hono<AppEnv>();

const CLIENT_SORT = {
  code: naturalOrder("c.code"),
  pppoe: "lower(c.pppoe_username::text)",
  zone: ["lower(z.name)", "lower(a.name)"],
  package: ["lower(p.name)"],
  bill: "c.due_paisa",
  expires: "c.expires_on",
  status: "c.status",
};

// Lists NEVER include secrets. Password is only available through the audited reveal endpoint.
const COLUMNS = `c.id, c.code, c.name, c.phone, c.address, c.pppoe_username AS "pppoeUsername",
  c.package_id AS "packageId", p.name AS "packageName", p.price_paisa AS "packagePricePaisa",
  p.display_speed_mbps AS "displaySpeedMbps",
  c.discount_paisa AS "discountPaisa", GREATEST(0, p.price_paisa - c.discount_paisa) AS "billPaisa",
  c.branch_id AS "branchId", br.name AS "branchName",
  c.pop_id AS "popId", pop.name AS "popName",
  c.zone_id AS "zoneId", z.name AS "zoneName",
  c.area_id AS "areaId", a.name AS "areaName",
  c.splitter_box_id AS "splitterBoxId", sb.name AS "splitterBoxName",
  c.reseller_id AS "resellerId", COALESCE(sr.name, u.name) AS "resellerName",
  c.sub_reseller_id AS "subResellerId", sr.name AS "subResellerName",
  COALESCE(sr.name, u.name, 'Merchant') AS "ownerName",
  CASE WHEN c.sub_reseller_id IS NOT NULL THEN 'sub_reseller' WHEN c.reseller_id IS NOT NULL THEN 'reseller' ELSE 'merchant' END AS "ownerType",
  c.router_id AS "routerId", r.name AS "routerName",
  c.is_mac_user AS "isMacUser", c.mac_address AS "macAddress",
  c.last_caller_id_mac AS "lastCallerIdMac", mac_vendor(c.last_caller_id_mac) AS "routerMacVendor",
  c.mac_bound AS "macBound", c.mac_bind_mode AS "macBindMode",
  (COALESCE(c.is_mac_user, false) AND c.router_id IS NULL) AS "isMacNoRouter",
  c.client_type AS "clientType", c.billing_system AS "billingSystem",
  c.bill_day AS "billDay", c.status, c.is_online AS "isOnline",
  c.last_seen_at AS "lastSeenAt", c.last_logout_at AS "lastLogoutAt", c.created_at AS "createdAt",
  c.due_paisa AS "duePaisa", c.advance_paisa AS "advancePaisa",
  EXISTS (SELECT 1 FROM olt_onus o WHERE o.client_id = c.id AND o.disabled_on_olt = true) AS "disabledOnOlt",
  to_char(c.expires_on, 'YYYY-MM-DD') AS "expiresOn",
  (c.expires_on - (now() AT TIME ZONE 'Asia/Dhaka')::date)::int AS "dayLeft",
  c.version`;

const CLIENT_FROM = `FROM clients c
  JOIN packages p ON p.id = c.package_id
  LEFT JOIN branches br ON br.id = c.branch_id
  LEFT JOIN pops pop ON pop.id = c.pop_id
  LEFT JOIN zones z ON z.id = c.zone_id
  LEFT JOIN areas a ON a.id = c.area_id
  LEFT JOIN splitter_boxes sb ON sb.id = c.splitter_box_id
  LEFT JOIN users u ON u.id = c.reseller_id
  LEFT JOIN users sr ON sr.id = c.sub_reseller_id
  LEFT JOIN routers r ON r.id = c.router_id`;

clients.get("/", requirePermission("clients.view"), zValidator("query", z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(["active", "expired", "due", "paid", "unpaid", "free", "inactive", "blocked", "disabled", "left", "online", "offline", "others"]).optional(),
  due: z.coerce.boolean().optional(),
  popId: z.string().uuid().optional(),
  zoneId: z.string().uuid().optional(),
  areaId: z.string().uuid().optional(),
  boxId: z.string().uuid().optional(),
  packageId: z.string().uuid().optional(),
  resellerId: z.string().uuid().optional(),
  routerId: z.string().uuid().optional(),
  oltId: z.string().uuid().optional(),
  billDay: z.coerce.number().int().min(1).max(31).optional(),
  online: z.enum(["online", "offline", "unknown"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(PAGE_MAX).optional(),
  sort: z.string().max(20).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
})), async (c) => {
  const user = c.get("user");
  const { q, status, due, popId, zoneId, areaId, boxId, packageId, resellerId, routerId, oltId, billDay, online, page, pageSize, sort, dir } = c.req.valid("query");
  const policy = clientQueryPolicy({ granted: user.permissions, entitlements: new Set() }, q);
  if (!policy.allowed) throw new HTTPException(403, { message: policy.reason });
  // A search finds the client in whichever branch it is; the plain list stays with the current branch.
  const branchScope = q?.trim() && reachesAllBranches(user) ? null : getBranchScope(user);
  const limit = Math.min(pageSize ?? 100, policy.limit);
  const offset = (page - 1) * limit;

  const { rows, total, summary } = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [empScope] = user.role !== "merchant" && !isResellerRole(user.role)
      ? await tx<{ specific_clients_only: boolean }[]>`SELECT specific_clients_only FROM users WHERE id = ${user.userId}`
      : [];
    const specificScopeUserId = empScope?.specific_clients_only ? user.userId : null;
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);

    const scopeWhere = (pEmp: number, pBox: number, pRouter: number, pBillDay: number, pOnline: number, pOlt: number, pOwners: number, pSubOnly: number) => `
       WHERE c.deleted_at IS NULL
         AND c.approval_status = 'approved'
         AND ($1::uuid IS NULL OR c.branch_id = $1)
         AND ($2::uuid IS NULL OR c.zone_id = $2)
         AND ($3::uuid IS NULL OR c.package_id = $3)
         AND ($4::uuid IS NULL OR c.reseller_id = $4 OR c.sub_reseller_id = $4)
         AND ($5::uuid IS NULL OR c.pop_id = $5)
         AND ($6::uuid IS NULL OR c.area_id = $6)
         AND ($${pEmp}::uuid IS NULL OR EXISTS (SELECT 1 FROM employee_clients ec WHERE ec.user_id = $${pEmp} AND ec.client_id = c.id))
         AND ($${pBox}::uuid IS NULL OR c.splitter_box_id = $${pBox})
         AND ($${pRouter}::uuid IS NULL OR c.router_id = $${pRouter})
         AND ($${pBillDay}::int IS NULL OR c.bill_day = $${pBillDay})
         AND ($${pOnline}::text IS NULL OR ($${pOnline} = 'online' AND c.is_online = true) OR ($${pOnline} = 'offline' AND c.is_online = false) OR ($${pOnline} = 'unknown' AND c.is_online IS NULL))
         AND ($${pOlt}::uuid IS NULL OR EXISTS (SELECT 1 FROM olt_onus o WHERE o.olt_id = $${pOlt} AND (o.client_id = c.id OR upper(c.last_caller_id_mac) = ANY(o.cpe_macs))))
         AND ($${pOwners}::uuid[] IS NULL OR c.sub_reseller_id = ANY($${pOwners}::uuid[]) OR (NOT $${pSubOnly}::boolean AND c.reseller_id = ANY($${pOwners}::uuid[])) OR ($${pSubOnly}::boolean AND c.reseller_id = ANY($${pOwners}::uuid[]) AND c.sub_reseller_id IS NULL))`;
    const effectiveResellerFilter = isResellerRole(user.role) ? null : (resellerId ?? null);
    const sq = normalizeSearchQuery(q);
    const scopeParams = [branchScope, zoneId ?? null, packageId ?? null, effectiveResellerFilter, popId ?? null, areaId ?? null];
    const [sum] = await tx.unsafe<Record<string, string>[]>(
      `SELECT COUNT(*) AS all_cnt,
              COUNT(*) FILTER (WHERE c.due_paisa = 0 AND c.client_type <> 'free' AND c.status = 'active') AS paid_cnt,
              COUNT(*) FILTER (WHERE c.due_paisa > 0 AND c.client_type <> 'free' AND c.status NOT IN ('expired', 'blocked', 'inactive')) AS unpaid_cnt,
              COUNT(*) FILTER (WHERE c.is_inactive = false AND c.due_paisa > 0 AND c.client_type <> 'free') AS due_cnt,
              COUNT(*) FILTER (WHERE c.status = 'expired' AND c.client_type NOT IN ('free', 'vip')) AS expired_cnt,
              COUNT(*) FILTER (WHERE c.status = 'blocked') AS blocked_cnt,
              COUNT(*) FILTER (WHERE c.status = 'inactive') AS inactive_cnt,
              COUNT(*) FILTER (WHERE c.client_type = 'free') AS free_cnt,
              COUNT(*) FILTER (WHERE NOT (
                (c.due_paisa = 0 AND c.client_type <> 'free' AND c.status = 'active')
                OR (c.due_paisa > 0 AND c.client_type <> 'free' AND c.status NOT IN ('expired', 'blocked', 'inactive'))
                OR (c.status IN ('expired', 'blocked', 'inactive'))
                OR (c.client_type = 'free')
              )) AS others_cnt,
              COALESCE(SUM(CASE WHEN c.client_type = 'free' THEN 0 ELSE GREATEST(0, p.price_paisa - c.discount_paisa) END), 0) AS total_bill_paisa,
              COALESCE(SUM(c.advance_paisa), 0) AS total_advance_paisa,
              COALESCE(SUM(CASE WHEN c.client_type = 'free' OR c.is_inactive = true THEN 0 ELSE c.due_paisa END), 0) AS total_due_paisa
       FROM clients c
       JOIN packages p ON p.id = c.package_id
       ${scopeWhere(7, 8, 9, 10, 11, 12, 13, 14)}`,
      [...scopeParams, specificScopeUserId, boxId ?? null, routerId ?? null, billDay ?? null, online ?? null, oltId ?? null, ownerIds, subOnly],
    );

    const searchQ = sq.q;
    const searchPhoneLike = sq.phoneDigits ? `%${sq.phoneDigits}%` : null;
    const whereSql = `
       ${scopeWhere(10, 11, 12, 13, 14, 15, 16, 17)}
         AND ($7::text IS NULL
              OR c.name ILIKE '%'||$7||'%'
              OR c.pppoe_username::text ILIKE '%'||$7||'%'
              OR c.address ILIKE '%'||$7||'%'
              OR LOWER(c.code) = LOWER($7::text)
              OR ($18::boolean AND regexp_replace(c.phone, '[^0-9]', '', 'g') LIKE $19::text)
              OR (NOT $18::boolean AND c.phone = $7::text))
         AND ($8::text IS NULL
              OR ($8 = 'paid' AND c.due_paisa = 0 AND c.client_type <> 'free' AND c.status = 'active')
              OR ($8 = 'unpaid' AND c.due_paisa > 0 AND c.client_type <> 'free' AND c.status NOT IN ('expired', 'blocked', 'inactive'))
              OR ($8 = 'due' AND c.is_inactive = false AND c.due_paisa > 0 AND c.client_type <> 'free')
              OR ($8 = 'free' AND c.client_type = 'free')
              OR ($8 = 'online' AND COALESCE(c.is_online, false) = true)
              OR ($8 = 'offline' AND c.is_online = false)
              OR ($8 = 'others' AND NOT (
                (c.due_paisa = 0 AND c.client_type <> 'free' AND c.status = 'active')
                OR (c.due_paisa > 0 AND c.client_type <> 'free' AND c.status NOT IN ('expired', 'blocked', 'inactive'))
                OR (c.status IN ('expired', 'blocked', 'inactive'))
                OR (c.client_type = 'free')
              ))
              OR ($8 NOT IN ('paid', 'unpaid', 'due', 'free', 'online', 'offline', 'others') AND c.status = $8))
         AND (NOT $9::boolean OR c.due_paisa > 0)`;
    const params = [...scopeParams, searchQ, status ?? null, due ?? false, specificScopeUserId, boxId ?? null, routerId ?? null, billDay ?? null, online ?? null, oltId ?? null, ownerIds, subOnly, sq.allowPhoneSubstr, searchPhoneLike];
    const [cnt] = await tx.unsafe<{ total: string }[]>(
      `SELECT COUNT(*) AS total FROM clients c ${whereSql}`,
      params,
    );
    const items = await tx.unsafe(
      `SELECT ${COLUMNS}
       ${CLIENT_FROM}
       ${whereSql}
       ORDER BY ${orderBy(CLIENT_SORT, sort, dir, "c.created_at DESC, c.id")} LIMIT $20 OFFSET $21`,
      [...params, limit, offset],
    );
    return { rows: items, total: Number(cnt?.total ?? 0), summary: sum ?? {} };
  });
  return c.json({
    items: rows,
    mode: policy.mode,
    total,
    page,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    totals: {
      billPaisa: Number(summary.total_bill_paisa ?? 0),
      advancePaisa: Number(summary.total_advance_paisa ?? 0),
      duePaisa: Number(summary.total_due_paisa ?? 0),
    },
    counts: {
      all: Number(summary.all_cnt ?? 0),
      paid: Number(summary.paid_cnt ?? 0),
      unpaid: Number(summary.unpaid_cnt ?? 0),
      due: Number(summary.due_cnt ?? 0),
      expired: Number(summary.expired_cnt ?? 0),
      blocked: Number(summary.blocked_cnt ?? 0),
      inactive: Number(summary.inactive_cnt ?? 0),
      free: Number(summary.free_cnt ?? 0),
      others: Number(summary.others_cnt ?? 0),
    },
  });
});

clients.get("/:id", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const [row] = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertClientInScope(tx, user, id);
    return tx.unsafe(
      `SELECT ${COLUMNS} ${CLIENT_FROM}
       WHERE c.id = $1 AND c.deleted_at IS NULL`,
      [id],
    );
  });
  if (!row) throw new HTTPException(404, { message: "client not found" });
  return c.json(row);
});

const CreateClient = z.object({
  name: z.string().trim().min(1).max(120),
  phone: z.string().transform((v, ctx) => {
    const n = normalizeBdPhone(v);
    if (!n) ctx.addIssue({ code: "custom", message: "invalid Bangladeshi mobile number" });
    return n ?? "";
  }),
  address: z.string().trim().max(300).optional(),
  pppoeUsername: z.string().trim().min(3).max(64).regex(/^[A-Za-z0-9._-]+$/),
  pppoePassword: z.string().min(6).max(64),
  packageId: z.string().uuid(),
  billDay: z.number().int().min(1).max(31),
  popId: z.string().uuid().optional(),
  zoneId: z.string().uuid().optional(),
  areaId: z.string().uuid().optional(),
  branchId: z.string().uuid().optional(),
  connectionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), // BTRC asks for it
  customClientId: z.string().trim().max(40).optional(),
  routerId: z.string().uuid().nullable().optional(),
});

clients.post("/", requirePermission("clients.create"), zValidator("json", CreateClient), async (c) => {
  const user = c.get("user");
  const body = c.req.valid("json");
  const { sql, kek } = c.get("deps");
  const branchScope = getBranchScope(user);

  const created = await tenantTx(sql, user, async (tx) => {
    await assertResellerMaySell(tx, user, { routerId: body.routerId ?? null, packageId: body.packageId });
    const resolved = await resolveHierarchyPath(tx, user.tenantId, await clientPlace(tx, user, body));
    const finalBranchId = await resolveDefaultBranchId(tx, user.tenantId, {
      explicitBranchId: body.branchId ?? null,
      popBranchId: resolved.branchId,
      routerId: body.routerId ?? null,
      userBranchId: branchScope,
    }).catch(() => {
      throw new HTTPException(400, { message: "Invalid branch" });
    });
    const dek = await tenantDek(tx, user.tenantId, kek);
    let resellerId: string | null = null;
    let subResellerId: string | null = null;
    if (user.role === "sub_reseller" || user.role === "retailer") {
      const [meU] = await tx<{ parent_user_id: string | null }[]>`SELECT parent_user_id FROM users WHERE id = ${user.userId}`;
      resellerId = meU?.parent_user_id ?? user.userId;
      subResellerId = user.userId;
    } else if (user.role === "reseller") {
      resellerId = user.userId;
    }
    const approvalStatus = isResellerRole(user.role)
      ? (await (async () => {
          const [rp] = await tx<{ perm_clients: boolean }[]>`SELECT COALESCE(perm_clients, true) AS perm_clients FROM reseller_profiles WHERE user_id = ${user.userId}`;
          return rp?.perm_clients === false && !user.permissions.has("reseller.csv_import_direct") ? "pending" : "approved";
        })())
      : "approved";
    const code = await allocateClientCode(tx, user.tenantId, {
      pppoeUsername: body.pppoeUsername,
      explicitCode: body.customClientId ?? null,
      resellerId,
      subResellerId,
    }).catch((err: Error) => {
      throw new HTTPException(409, { message: err.message });
    });
    const promiseDays = await resolveOwnerPromiseDays(tx, user.tenantId, resellerId, subResellerId);
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO clients (
        tenant_id, branch_id, reseller_id, sub_reseller_id, router_id,
        pop_id, zone_id, area_id, code, name, phone, address, pppoe_username, package_id, bill_day, grace_days, approval_status, connection_date
      )
      VALUES (
        ${user.tenantId}, ${finalBranchId}, ${resellerId}, ${subResellerId}, ${body.routerId ?? null},
        ${resolved.popId}, ${resolved.zoneId}, ${resolved.areaId}, ${code}, ${body.name}, ${body.phone},
        ${body.address ?? null}, ${body.pppoeUsername}, ${body.packageId}, ${body.billDay}, ${promiseDays}, ${approvalStatus}, ${body.connectionDate}::date
      )
      RETURNING id`;
    await tx`INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc) VALUES (${row!.id}, ${user.tenantId}, ${encrypt(body.pppoePassword, dek)})`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.created", entity: "client", entityId: row!.id, diff: { code, pppoeUsername: body.pppoeUsername } });
    if (body.routerId) {
      await enqueue(tx, user.tenantId, "net.create", { clientId: row!.id });
    }
    return { id: row!.id, code };
  }).catch((e: unknown) => {
    if (e && typeof e === "object" && "code" in e && e.code === "23505") throw new HTTPException(409, { message: "PPPoE username already exists" });
    throw e;
  });
  return c.json(created, 201);
});

/** Tap-to-show password. Permission-gated and written to the tamper-evident activity log. */
clients.post("/:id/password:reveal", requirePermission("clients.password.reveal"), async (c) => {
  const user = c.get("user");
  const { sql, kek } = c.get("deps");
  const id = c.req.param("id");
  const password = await tenantTx(sql, user, async (tx) => {
    await assertClientInScope(tx, user, id);
    const [s] = await tx<{ pppoe_password_enc: Buffer }[]>`SELECT pppoe_password_enc FROM client_secrets WHERE client_id = ${id}`;
    if (!s) return null;
    const dek = await tenantDek(tx, user.tenantId, kek);
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.password.revealed", entity: "client", entityId: id });
    return decrypt(s.pppoe_password_enc, dek).toString("utf8");
  });
  if (password === null) throw new HTTPException(404, { message: "client not found" });
  c.header("Cache-Control", "no-store");
  return c.json({ password, hideAfterSeconds: 10 });
});

/** Promise date: keep the line active until that date even with a due balance. */
clients.post("/:id/promise", requirePermission("billing.collect"), zValidator("json", z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })), async (c) => {
  const user = c.get("user");
  const { date } = c.req.valid("json");
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertClientInScope(tx, user, c.req.param("id"));
    return setPromiseDate(tx, user.tenantId, user.userId, c.req.param("id"), date);
  }).catch((e: Error) => {
    if (e.message === "client not found") throw new HTTPException(404, { message: e.message });
    throw e;
  });
  return c.json(out);
});

/** Delete goes to Trash, never a hard delete. Trashed clients are never auto-restored on routers. */
clients.delete("/:id", requirePermission("clients.delete"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const n = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertClientInScope(tx, user, id);
    const r = await tx`UPDATE clients SET deleted_at = now(), version = version + 1 WHERE id = ${id} AND deleted_at IS NULL`;
    if (r.count) {
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.trashed", entity: "client", entityId: id });
      await enqueue(tx, user.tenantId, "net.disable", { clientId: id, reason: "trashed" });
      try { await removeClientSecretLive(tx, user.tenantId, id, c.get("deps").kek); } catch { /* outbox fallback */ }
    }
    return r.count;
  });
  if (!n) throw new HTTPException(404, { message: "client not found" });
  return c.json({ ok: true });
});

import { clientQueryPolicy } from "@isp/authz";
import { decrypt, encrypt, generateKey, unwrapKey, wrapKey } from "@isp/crypto";
import { appendActivity, enqueue, tenantTx, type Tx } from "@isp/db";
import { normalizeBdPhone } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";

export const clients = new Hono<AppEnv>();

/** Per-tenant data key, created on first use and stored wrapped by the master key. */
async function tenantDek(tx: Tx, tenantId: string, kek: Buffer): Promise<Buffer> {
  const [row] = await tx<{ wrapped_dek: Buffer }[]>`SELECT wrapped_dek FROM tenant_keys WHERE tenant_id = ${tenantId}`;
  if (row) return unwrapKey(row.wrapped_dek, kek);
  const dek = generateKey();
  await tx`INSERT INTO tenant_keys (tenant_id, wrapped_dek) VALUES (${tenantId}, ${wrapKey(dek, kek)}) ON CONFLICT DO NOTHING`;
  const [again] = await tx<{ wrapped_dek: Buffer }[]>`SELECT wrapped_dek FROM tenant_keys WHERE tenant_id = ${tenantId}`;
  return unwrapKey(again!.wrapped_dek, kek);
}

// Lists NEVER include secrets. Password is only available through the audited reveal endpoint.
const COLUMNS = `id, code, name, phone, address, pppoe_username AS "pppoeUsername", package_id AS "packageId",
  bill_day AS "billDay", status, due_paisa AS "duePaisa", advance_paisa AS "advancePaisa", expires_on AS "expiresOn", version`;

clients.get("/", requirePermission("clients.view"), zValidator("query", z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(["active", "expired", "disabled", "left"]).optional(),
  due: z.coerce.boolean().optional(),
})), async (c) => {
  const user = c.get("user");
  const { q, status, due } = c.req.valid("query");
  const policy = clientQueryPolicy({ granted: user.permissions, entitlements: new Set() }, q);
  if (!policy.allowed) throw new HTTPException(403, { message: policy.reason });

  const rows = await tenantTx(c.get("deps").sql, user, (tx) =>
    tx.unsafe(
      `SELECT ${COLUMNS} FROM clients
       WHERE deleted_at IS NULL
         AND ($1::text IS NULL OR name ILIKE '%'||$1||'%' OR pppoe_username::text ILIKE '%'||$1||'%' OR phone LIKE '%'||$1||'%' OR address ILIKE '%'||$1||'%')
         AND ($2::text IS NULL OR status = $2)
         AND (NOT $3::boolean OR due_paisa > 0)
       ORDER BY created_at DESC LIMIT $4`,
      [q ?? null, status ?? null, due ?? false, policy.limit],
    ),
  );
  return c.json({ items: rows, mode: policy.mode });
});

clients.get("/:id", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  const [row] = await tenantTx(c.get("deps").sql, user, (tx) =>
    tx.unsafe(`SELECT ${COLUMNS} FROM clients WHERE id = $1 AND deleted_at IS NULL`, [c.req.param("id")]),
  );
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
  areaId: z.string().uuid().optional(),
});

clients.post("/", requirePermission("clients.create"), zValidator("json", CreateClient), async (c) => {
  const user = c.get("user");
  const body = c.req.valid("json");
  const { sql, kek } = c.get("deps");

  const created = await tenantTx(sql, user, async (tx) => {
    const dek = await tenantDek(tx, user.tenantId, kek);
    const [{ value } = { value: "1" }] = await tx<{ value: string }[]>`
      INSERT INTO counters (tenant_id, name, value) VALUES (${user.tenantId}, 'client_code', 1)
      ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1 RETURNING value`;
    const code = `C-${String(value).padStart(5, "0")}`;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO clients (tenant_id, code, name, phone, address, pppoe_username, package_id, bill_day, area_id)
      VALUES (${user.tenantId}, ${code}, ${body.name}, ${body.phone}, ${body.address ?? null}, ${body.pppoeUsername},
              ${body.packageId}, ${body.billDay}, ${body.areaId ?? null})
      RETURNING id`;
    await tx`INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc) VALUES (${row!.id}, ${user.tenantId}, ${encrypt(body.pppoePassword, dek)})`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.created", entity: "client", entityId: row!.id, diff: { code, pppoeUsername: body.pppoeUsername } });
    await enqueue(tx, user.tenantId, "net.create", { clientId: row!.id }); // router user is created by the network daemon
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

/** Delete goes to Trash, never a hard delete. Trashed clients are never auto-restored on routers. */
clients.delete("/:id", requirePermission("clients.delete"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const n = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const r = await tx`UPDATE clients SET deleted_at = now(), version = version + 1 WHERE id = ${id} AND deleted_at IS NULL`;
    if (r.count) {
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.trashed", entity: "client", entityId: id });
      await enqueue(tx, user.tenantId, "net.disable", { clientId: id, reason: "trashed" });
    }
    return r.count;
  });
  if (!n) throw new HTTPException(404, { message: "client not found" });
  return c.json({ ok: true });
});

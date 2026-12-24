import { verifyChain } from "@isp/crypto";
import { isResellerRole, type Permission } from "@isp/authz";
import { appendActivity, listDeleted, listTrashedClients, purgeClient, purgeDeleted, restoreClient, restoreDeleted, tenantTx, type TrashSection } from "@isp/db";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv, AuthUser } from "../context.js";
import { CodedError } from "../lib/errors.js";
import { getResellerScopeIds, requirePermission } from "../middleware.js";

/* ───────── Trash ───────── */
export const trash = new Hono<AppEnv>();

for (const path of ["/", "/clients"]) {
  trash.get(path, requirePermission("trash.view"), async (c) => {
    const user = c.get("user");
    const items = await tenantTx(c.get("deps").sql, user, async (tx) => listTrashedClients(tx, (await getResellerScopeIds(tx, user)).ownerIds));
    return c.json({ items });
  });
}

/** Reseller accounts that were deleted. */
trash.get("/resellers", requirePermission("resellers.manage"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT u.id, u.name, u.email::text AS email, u.role, rp.phone, p.name AS "parentName", u.deleted_at AS "deletedAt"
    FROM users u LEFT JOIN reseller_profiles rp ON rp.user_id = u.id LEFT JOIN users p ON p.id = u.parent_user_id
    WHERE u.role IN ('reseller', 'sub_reseller', 'retailer') AND u.deleted_at IS NOT NULL
    ORDER BY u.deleted_at DESC`);
  return c.json({ items });
});

trash.post("/resellers/:id/restore", requirePermission("resellers.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const r = await tx`
      UPDATE users u SET deleted_at = NULL, active = true, panel_status = 'on'
      WHERE u.id = ${id} AND u.deleted_at IS NOT NULL AND u.role IN ('reseller', 'sub_reseller', 'retailer')
        AND NOT EXISTS (SELECT 1 FROM users p WHERE p.id = u.parent_user_id AND p.deleted_at IS NOT NULL)`;
    if (!r.count) throw new HTTPException(404, { message: "not in trash" });
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "reseller.restored", entity: "user", entityId: id });
  });
  return c.json({ ok: true });
});

trash.post("/clients/:id/restore", requirePermission("trash.restore"), async (c) => {
  const u = c.get("user");
  const ok = await tenantTx(c.get("deps").sql, u, async (tx) => restoreClient(tx, u.tenantId, u.userId, c.req.param("id"), (await getResellerScopeIds(tx, u)).ownerIds));
  if (!ok) throw new HTTPException(404, { message: "not in trash" });
  return c.json({ ok: true });
});

trash.delete("/clients/:id", requirePermission("trash.purge"), async (c) => {
  const u = c.get("user");
  const r = await tenantTx(c.get("deps").sql, u, (tx) => purgeClient(tx, u.tenantId, u.userId, c.req.param("id")));
  if (r === "not_found") throw new HTTPException(404, { message: "not in trash" });
  if (r === "has_history") throw new HTTPException(409, { message: "client has financial history and is kept in trash" });
  return c.json({ ok: true });
});

/* ───────── Trash of the other sections ───────── */
/** Whoever may delete in a section may also see its trash and put things back. */
const SECTION_PERMS: Record<TrashSection, Permission[]> = {
  packages: ["packages.manage"], mikrotik: ["mikrotik.manage"], olt: ["olt.manage"], places: ["settings.manage", "zones.manage", "areas.manage"],
  tickets: ["tickets.manage"], schedule: ["schedule.manage"], assets: ["assets.manage"], inventory: ["inventory.manage"], employees: ["employees.manage"],
  accounts: ["accounts.manage"], hotspot: ["hotspot.manage"], sms: ["sms.manage"], callcenter: ["settings.manage"], app: ["settings.manage"],
  vouchers: ["settings.manage"], settings: ["settings.manage"],
};
const openSections = (user: AuthUser) =>
  (Object.keys(SECTION_PERMS) as TrashSection[]).filter((s) => SECTION_PERMS[s].some((p) => user.permissions.has(p)));

trash.get("/items", async (c) => {
  const user = c.get("user");
  const asked = c.req.query("section") as TrashSection | undefined;
  const open = openSections(user);
  if (asked && !open.includes(asked)) throw new HTTPException(403, { message: "no access to this trash" });
  const items = await tenantTx(c.get("deps").sql, user, (tx) => listDeleted(tx, asked ? [asked] : open, isResellerRole(user.role) ? user.userId : null));
  return c.json({ items });
});

async function assertTrashItem(tx: Parameters<Parameters<typeof tenantTx>[2]>[0], user: AuthUser, id: string) {
  const [d] = await tx<{ section: TrashSection; deleted_by: string | null }[]>`SELECT section, deleted_by FROM deleted_records WHERE id = ${id}`;
  if (!d || !openSections(user).includes(d.section) || (isResellerRole(user.role) && d.deleted_by !== user.userId)) {
    throw new HTTPException(404, { message: "not in trash" });
  }
}

trash.post("/items/:id/restore", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const r = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertTrashItem(tx, user, id);
    return restoreDeleted(tx, user.tenantId, user.userId, id);
  });
  if (r === "taken") throw new CodedError(409, "trash_taken", "Something with the same name or number exists now");
  if (r === "parent_gone") throw new CodedError(409, "trash_parent_gone", "What this belonged to is gone. Restore that first");
  if (r === "not_found") throw new HTTPException(404, { message: "not in trash" });
  return c.json({ ok: true });
});

trash.delete("/items/:id", requirePermission("trash.purge"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant") throw new HTTPException(403, { message: "Only Merchant can delete forever" });
  const ok = await tenantTx(c.get("deps").sql, user, (tx) => purgeDeleted(tx, user.tenantId, user.userId, c.req.param("id")));
  if (!ok) throw new HTTPException(404, { message: "not in trash" });
  return c.json({ ok: true });
});

/* ───────── Activity log ───────── */
export const activity = new Hono<AppEnv>();

activity.get("/", requirePermission("activity.view"), async (c) => {
  const limit = Math.min(Number(c.req.query("limit")) || 5000, 5000);
  const action = c.req.query("action") || null;
  const q = (c.req.query("q") ?? "").trim();
  const like = q ? `%${q}%` : null;
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT al.seq, al.actor_id AS "actorId", u.name AS "actorName",
           al.action, al.entity, al.entity_id AS "entityId", al.diff, al.created_at AS "createdAt"
    FROM activity_log al
    LEFT JOIN users u ON u.id = al.actor_id
    WHERE al.created_at >= now() - interval '45 days'
      AND (${action}::text IS NULL OR al.action = ${action})
      AND (${like}::text IS NULL
           OR al.action ILIKE ${like}
           OR COALESCE(al.entity, '') ILIKE ${like}
           OR COALESCE(u.name, '') ILIKE ${like}
           OR COALESCE(al.diff::text, '') ILIKE ${like})
    ORDER BY al.seq DESC
    LIMIT ${limit}`);
  return c.json({ items: rows, retentionDays: 45 });
});

/** Recomputes the hash chain; any edited or deleted row is pinpointed. */
activity.get("/verify", requirePermission("activity.view"), async (c) => {
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx<{
    seq: string; actor_id: string | null; action: string; entity: string | null; entity_id: string | null; diff: unknown; prev_hash: string; hash: string;
  }[]>`SELECT seq, actor_id, action, entity, entity_id, diff, prev_hash, hash FROM activity_log ORDER BY seq`);
  const res = verifyChain(rows.map((r) => ({
    prevHash: r.prev_hash,
    hash: r.hash,
    body: { seq: Number(r.seq), actorId: r.actor_id ?? null, action: r.action, entity: r.entity ?? null, entityId: r.entity_id ?? null, diff: r.diff ?? null },
  })));
  return c.json({ entries: rows.length, ...res });
});

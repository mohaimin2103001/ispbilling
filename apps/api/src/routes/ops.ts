import { verifyChain } from "@isp/crypto";
import { listTrashedClients, purgeClient, restoreClient, tenantTx } from "@isp/db";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";

/* ───────── Trash ───────── */
export const trash = new Hono<AppEnv>();

trash.get("/", requirePermission("trash.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => listTrashedClients(tx));
  return c.json({ items });
});

trash.get("/clients", requirePermission("trash.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => listTrashedClients(tx));
  return c.json({ items });
});

trash.post("/clients/:id/restore", requirePermission("trash.restore"), async (c) => {
  const u = c.get("user");
  const ok = await tenantTx(c.get("deps").sql, u, (tx) => restoreClient(tx, u.tenantId, u.userId, c.req.param("id")));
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

/* ───────── Activity log ───────── */
export const activity = new Hono<AppEnv>();

activity.get("/", requirePermission("activity.view"), async (c) => {
  const limit = Math.min(Number(c.req.query("limit") ?? 200) || 200, 500);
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

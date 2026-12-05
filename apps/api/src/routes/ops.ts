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
  const limit = Math.min(Number(c.req.query("limit") ?? 100) || 100, 500);
  const action = c.req.query("action") ?? null;
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT seq, actor_id AS "actorId", action, entity, entity_id AS "entityId", diff, created_at AS "createdAt"
    FROM activity_log WHERE (${action}::text IS NULL OR action = ${action}) ORDER BY seq DESC LIMIT ${limit}`);
  return c.json({ items: rows });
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

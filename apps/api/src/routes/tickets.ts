import { addTicketMessage, assignTicket, createTicket, setTicketStatus, tenantTx } from "@isp/db";
import { appendActivity } from "@isp/db";
import { slaStatus } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";

export const tickets = new Hono<AppEnv>();

const mapErr = (e: Error) => {
  if (/not found/.test(e.message)) throw new HTTPException(404, { message: e.message });
  if (/comment|closed/.test(e.message)) throw new HTTPException(422, { message: e.message });
  throw e;
};

tickets.get("/topics", requirePermission("tickets.view"), async (c) => {
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), (tx) =>
    tx`SELECT id, name, team, sla_hours AS "slaHours" FROM ticket_topics ORDER BY name`);
  return c.json({ items: rows });
});

tickets.post("/topics", requirePermission("tickets.manage"), zValidator("json", z.object({
  name: z.string().trim().min(1).max(60),
  team: z.string().trim().min(1).max(40).default("support"),
  slaHours: z.number().int().min(1).max(720), // mandatory — no blank SLA
})), async (c) => {
  const user = c.get("user");
  const b = c.req.valid("json");
  const [r] = await tenantTx(c.get("deps").sql, user, (tx) => tx<{ id: string }[]>`
    INSERT INTO ticket_topics (tenant_id, name, team, sla_hours) VALUES (${user.tenantId}, ${b.name}, ${b.team}, ${b.slaHours}) RETURNING id`)
    .catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") throw new HTTPException(409, { message: "topic already exists" });
      throw e;
    });
  return c.json(r, 201);
});

tickets.get("/", requirePermission("tickets.view"), zValidator("query", z.object({
  status: z.enum(["open", "pending", "in_progress", "resolved", "closed"]).optional(),
  ticketType: z.enum(["client_problem", "cable_team_work"]).optional(),
  assigneeId: z.string().uuid().optional(),
  clientId: z.string().uuid().optional(),
})), async (c) => {
  const { status, ticketType, assigneeId, clientId } = c.req.valid("query");
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx<{
    id: string; ticket_no: string; subject: string; status: string; ticket_type: string;
    area_location: string | null; work_description: string | null;
    client_id: string | null; client_name: string | null; pppoe_username: string | null; client_online: boolean | null;
    topic: string; assignee_id: string | null; assignee_name: string | null;
    created_at: Date; sla_due_at: Date;
  }[]>`
    SELECT t.id, t.ticket_no, t.subject, t.status, t.ticket_type,
           t.area_location, t.work_description,
           t.client_id, cl.name AS client_name, cl.pppoe_username, cl.is_online AS client_online,
           tp.name AS topic, t.assignee_id, u.name AS assignee_name,
           t.created_at, t.sla_due_at
    FROM tickets t
    JOIN ticket_topics tp ON tp.id = t.topic_id
    LEFT JOIN clients cl ON cl.id = t.client_id
    LEFT JOIN users u ON u.id = t.assignee_id
    WHERE t.deleted_at IS NULL
      AND (${status ?? null}::text IS NULL OR t.status = ${status ?? null})
      AND (${ticketType ?? null}::text IS NULL OR t.ticket_type = ${ticketType ?? null})
      AND (${assigneeId ?? null}::uuid IS NULL OR t.assignee_id = ${assigneeId ?? null})
      AND (${clientId ?? null}::uuid IS NULL OR t.client_id = ${clientId ?? null})
    ORDER BY t.created_at DESC LIMIT 200`);
  const now = Date.now();
  return c.json({
    items: rows.map((r) => {
      const hours = (r.sla_due_at.getTime() - r.created_at.getTime()) / 3_600_000;
      const s = slaStatus(r.created_at.getTime(), hours, now);
      return {
        id: r.id,
        ticketNo: r.ticket_no,
        subject: r.subject,
        status: r.status,
        ticketType: r.ticket_type,
        areaLocation: r.area_location,
        workDescription: r.work_description,
        clientId: r.client_id,
        clientName: r.client_name,
        pppoeUsername: r.pppoe_username,
        clientOnline: r.client_online,
        topic: r.topic,
        assigneeId: r.assignee_id,
        assigneeName: r.assignee_name,
        slaDueAt: r.sla_due_at,
        sla: r.status === "closed" || r.status === "resolved" ? null : { state: s.state, remainingMs: s.remainingMs },
      };
    }),
  });
});

tickets.post("/", requirePermission("tickets.manage"), zValidator("json", z.object({
  ticketType: z.enum(["client_problem", "cable_team_work"]).default("client_problem"),
  clientId: z.string().uuid().nullable().optional(),
  areaLocation: z.string().trim().max(200).nullable().optional(),
  workDescription: z.string().trim().max(2000).nullable().optional(),
  topicId: z.string().uuid(),
  subject: z.string().trim().min(3).max(200),
  body: z.string().trim().max(5000).optional(),
  assigneeId: z.string().uuid().optional(),
})), async (c) => {
  const user = c.get("user");
  const b = c.req.valid("json");
  if (b.ticketType === "client_problem" && !b.clientId) {
    throw new HTTPException(400, { message: "Client is required for Client Problem ticket" });
  }
  if (b.ticketType === "cable_team_work" && !b.areaLocation && !b.workDescription) {
    throw new HTTPException(400, { message: "Area / Location or Work Description is required for Cable Team Work" });
  }
  const out = await tenantTx(c.get("deps").sql, user, (tx) =>
    createTicket(tx, user.tenantId, user.userId, {
      ticketType: b.ticketType,
      clientId: b.clientId ?? null,
      areaLocation: b.areaLocation ?? null,
      workDescription: b.workDescription ?? null,
      topicId: b.topicId,
      subject: b.subject,
      ...(b.body ? { body: b.body } : {}),
      ...(b.assigneeId ? { assigneeId: b.assigneeId } : {}),
    }),
  ).catch(mapErr);
  return c.json(out, 201);
});

tickets.get("/:id", requirePermission("tickets.view"), async (c) => {
  const id = c.req.param("id");
  const out = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const [t] = await tx`SELECT * FROM tickets WHERE id = ${id}`;
    if (!t) return null;
    const messages = await tx`SELECT id, author_id AS "authorId", kind, body, created_at AS "createdAt" FROM ticket_messages WHERE ticket_id = ${id} ORDER BY created_at`;
    return { ticket: t, messages };
  });
  if (!out) throw new HTTPException(404, { message: "ticket not found" });
  return c.json(out);
});

tickets.post("/:id/messages", requirePermission("tickets.manage"), zValidator("json", z.object({
  kind: z.enum(["reply", "internal"]).default("reply"),
  body: z.string().trim().min(1).max(5000),
})), async (c) => {
  const user = c.get("user");
  const b = c.req.valid("json");
  await tenantTx(c.get("deps").sql, user, (tx) => addTicketMessage(tx, user.tenantId, user.userId, c.req.param("id"), b.kind, b.body)).catch(mapErr);
  return c.json({ ok: true }, 201);
});

tickets.post("/:id/status", requirePermission("tickets.manage"), zValidator("json", z.object({
  status: z.enum(["open", "pending", "in_progress", "resolved", "closed"]),
  comment: z.string().trim().max(2000).optional(), // required when closing
})), async (c) => {
  const user = c.get("user");
  const b = c.req.valid("json");
  await tenantTx(c.get("deps").sql, user, (tx) => setTicketStatus(tx, user.tenantId, user.userId, c.req.param("id"), b.status, b.comment)).catch(mapErr);
  return c.json({ ok: true });
});

tickets.post("/:id/assign", requirePermission("tickets.manage"), zValidator("json", z.object({ assigneeId: z.string().uuid() })), async (c) => {
  const user = c.get("user");
  const { assigneeId } = c.req.valid("json");
  await tenantTx(c.get("deps").sql, user, (tx) => assignTicket(tx, user.tenantId, user.userId, c.req.param("id"), assigneeId)).catch(mapErr);
  return c.json({ ok: true });
});

tickets.delete("/:id", requirePermission("tickets.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const r = await tx`
      UPDATE tickets SET deleted_at = now(), deleted_by = ${user.userId}
      WHERE id = ${id} AND deleted_at IS NULL`;
    if (!r.count) throw new HTTPException(404, { message: "ticket not found" });
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "ticket.deleted",
      entity: "ticket",
      entityId: id,
    });
  });
  return c.json({ ok: true });
});

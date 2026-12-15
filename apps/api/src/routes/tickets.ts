import { addTicketMessage, assignTicket, createTicket, setTicketStatus, syncClientFiberInventory, tenantTx } from "@isp/db";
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
  if (/comment|closed|Resolution note/.test(e.message)) throw new HTTPException(422, { message: e.message });
  throw e;
};

tickets.get("/topics", requirePermission("tickets.view"), async (c) => {
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), (tx) =>
    tx`SELECT id, name, team, sla_hours AS "slaHours", checklist_steps AS "checklistSteps", COALESCE(is_new_connection, false) AS "isNewConnection" FROM ticket_topics ORDER BY is_new_connection DESC, name`);
  return c.json({ items: rows });
});

tickets.post("/topics", requirePermission("tickets.manage"), zValidator("json", z.object({
  name: z.string().trim().min(1).max(60),
  team: z.string().trim().min(1).max(40).default("support"),
  slaHours: z.number().int().min(1).max(720), // mandatory — no blank SLA
  checklistSteps: z.array(z.string().trim().min(1).max(160)).default([]),
  isNewConnection: z.boolean().default(false),
})), async (c) => {
  const user = c.get("user");
  const b = c.req.valid("json");
  const [r] = await tenantTx(c.get("deps").sql, user, (tx) => tx<{ id: string }[]>`
    INSERT INTO ticket_topics (tenant_id, name, team, sla_hours, checklist_steps, is_new_connection)
    VALUES (${user.tenantId}, ${b.name}, ${b.team}, ${b.slaHours}, ${tx.json(b.checklistSteps)}, ${b.isNewConnection}) RETURNING id`)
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
  const { rows, counts } = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const [cnt] = await tx<{ solved_cnt: number; pending_cnt: number }[]>`
      SELECT COUNT(*) FILTER (WHERE t.status IN ('resolved', 'closed'))::int AS solved_cnt,
             COUNT(*) FILTER (WHERE t.status IN ('open', 'pending', 'in_progress'))::int AS pending_cnt
      FROM tickets t
      WHERE t.deleted_at IS NULL
        AND (${ticketType ?? null}::text IS NULL OR t.ticket_type = ${ticketType ?? null})
        AND (${assigneeId ?? null}::uuid IS NULL OR t.assignee_id = ${assigneeId ?? null})
        AND (${clientId ?? null}::uuid IS NULL OR t.client_id = ${clientId ?? null})`;
    const list = await tx<{
      id: string; ticket_no: string; subject: string; status: string; ticket_type: string;
      ticket_source: string; opened_by_label: string | null; updated_by_name: string | null;
      area_location: string | null; work_description: string | null;
      client_id: string | null; client_code: string | null; client_name: string | null; pppoe_username: string | null; client_online: boolean | null;
      topic_id: string; topic: string; is_new_connection: boolean; checklist_steps: unknown; checklist_progress: unknown;
      assignee_id: string | null; assignee_name: string | null;
      backup_assignee_id: string | null; backup_assignee_name: string | null; companion_assignee_ids: string[];
      fiber_meters: string | null; install_map_link: string | null; onu_mac: string | null; home_router_vendor: string | null; resolution_note: string | null;
      created_at: Date; sla_due_at: Date;
    }[]>`
      SELECT t.id, t.ticket_no, t.subject, t.status, t.ticket_type,
             COALESCE(t.ticket_source, 'staff') AS ticket_source,
             t.opened_by_label, t.updated_by_name,
             t.area_location, t.work_description,
             t.client_id, cl.code AS client_code, cl.name AS client_name, cl.pppoe_username, cl.is_online AS client_online,
             tp.id AS topic_id, tp.name AS topic, COALESCE(tp.is_new_connection, false) AS is_new_connection,
             tp.checklist_steps, COALESCE(t.checklist_progress, '[]'::jsonb) AS checklist_progress,
             t.assignee_id, u.name AS assignee_name,
             t.backup_assignee_id, bu.name AS backup_assignee_name,
             COALESCE(t.companion_assignee_ids, '{}') AS companion_assignee_ids,
             t.fiber_meters::text, t.install_map_link, t.onu_mac, t.home_router_vendor, t.resolution_note,
             t.created_at, t.sla_due_at
      FROM tickets t
      JOIN ticket_topics tp ON tp.id = t.topic_id
      LEFT JOIN clients cl ON cl.id = t.client_id
      LEFT JOIN users u ON u.id = t.assignee_id
      LEFT JOIN users bu ON bu.id = t.backup_assignee_id
      WHERE t.deleted_at IS NULL
        AND (${status ?? null}::text IS NULL OR t.status = ${status ?? null})
        AND (${ticketType ?? null}::text IS NULL OR t.ticket_type = ${ticketType ?? null})
        AND (${assigneeId ?? null}::uuid IS NULL OR t.assignee_id = ${assigneeId ?? null})
        AND (${clientId ?? null}::uuid IS NULL OR t.client_id = ${clientId ?? null})
      ORDER BY t.created_at DESC LIMIT 200`;
    return { rows: list, counts: cnt };
  });
  const now = Date.now();
  return c.json({
    solvedCount: counts?.solved_cnt ?? 0,
    pendingCount: counts?.pending_cnt ?? 0,
    items: rows.map((r) => {
      const hours = (r.sla_due_at.getTime() - r.created_at.getTime()) / 3_600_000;
      const s = slaStatus(r.created_at.getTime(), hours, now);
      return {
        id: r.id,
        ticketNo: r.ticket_no,
        subject: r.subject,
        status: r.status,
        ticketType: r.ticket_type,
        ticketSource: r.ticket_source,
        openedByLabel: r.opened_by_label,
        updatedByName: r.updated_by_name,
        areaLocation: r.area_location,
        workDescription: r.work_description,
        clientId: r.client_id,
        clientCode: r.client_code,
        clientName: r.client_name,
        pppoeUsername: r.pppoe_username,
        clientOnline: r.client_online,
        topicId: r.topic_id,
        topic: r.topic,
        isNewConnection: r.is_new_connection,
        checklistSteps: Array.isArray(r.checklist_steps) ? r.checklist_steps : [],
        checklistProgress: Array.isArray(r.checklist_progress) ? r.checklist_progress : [],
        assigneeId: r.assignee_id,
        assigneeName: r.assignee_name,
        backupAssigneeId: r.backup_assignee_id,
        backupAssigneeName: r.backup_assignee_name,
        companionAssigneeIds: r.companion_assignee_ids ?? [],
        fiberMeters: r.fiber_meters != null ? Number(r.fiber_meters) : null,
        installMapLink: r.install_map_link,
        onuMac: r.onu_mac,
        homeRouterVendor: r.home_router_vendor,
        resolutionNote: r.resolution_note,
        slaDueAt: r.sla_due_at,
        sla: r.status === "closed" || r.status === "resolved" ? null : { state: s.state, remainingMs: s.remainingMs },
      };
    }),
  });
});

tickets.post("/", requirePermission("tickets.manage"), zValidator("json", z.object({
  ticketType: z.enum(["client_problem", "cable_team_work"]).default("client_problem"),
  ticketSource: z.enum(["staff", "portal", "phone_call", "new_connection"]).default("staff"),
  openedByLabel: z.string().trim().max(120).optional(),
  clientId: z.string().uuid().nullable().optional(),
  areaLocation: z.string().trim().max(200).nullable().optional(),
  workDescription: z.string().trim().max(2000).nullable().optional(),
  topicId: z.string().uuid(),
  subject: z.string().trim().min(3).max(200),
  body: z.string().trim().max(5000).optional(),
  assigneeId: z.string().uuid().optional(),
  backupAssigneeId: z.string().uuid().optional(),
  companionAssigneeIds: z.array(z.string().uuid()).optional(),
  fiberMeters: z.number().nonnegative().nullable().optional(),
  installMapLink: z.string().trim().max(400).nullable().optional(),
  onuMac: z.string().trim().max(40).nullable().optional(),
  homeRouterVendor: z.string().trim().max(80).nullable().optional(),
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
      ticketSource: b.ticketSource,
      openedByLabel: b.openedByLabel ?? null,
      clientId: b.clientId ?? null,
      areaLocation: b.areaLocation ?? null,
      workDescription: b.workDescription ?? null,
      topicId: b.topicId,
      subject: b.subject,
      ...(b.body ? { body: b.body } : {}),
      ...(b.assigneeId ? { assigneeId: b.assigneeId } : {}),
      ...(b.backupAssigneeId ? { backupAssigneeId: b.backupAssigneeId } : {}),
      ...(b.companionAssigneeIds ? { companionAssigneeIds: b.companionAssigneeIds } : {}),
      ...(b.fiberMeters !== undefined ? { fiberMeters: b.fiberMeters } : {}),
      ...(b.installMapLink !== undefined ? { installMapLink: b.installMapLink } : {}),
      ...(b.onuMac !== undefined ? { onuMac: b.onuMac } : {}),
      ...(b.homeRouterVendor !== undefined ? { homeRouterVendor: b.homeRouterVendor } : {}),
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

tickets.patch(
  "/:id",
  requirePermission("tickets.manage"),
  zValidator("json", z.object({
    subject: z.string().trim().min(3).max(200).optional(),
    assigneeId: z.string().uuid().nullable().optional(),
    backupAssigneeId: z.string().uuid().nullable().optional(),
    companionAssigneeIds: z.array(z.string().uuid()).optional(),
    checklistProgress: z.array(z.boolean()).optional(),
    fiberMeters: z.number().nonnegative().nullable().optional(),
    installMapLink: z.string().trim().max(400).nullable().optional(),
    onuMac: z.string().trim().max(40).nullable().optional(),
    homeRouterVendor: z.string().trim().max(80).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [tk] = await tx<{ id: string; client_id: string | null; is_new_connection: boolean; fiber_meters: string | null }[]>`
        SELECT t.id, t.client_id, COALESCE(tp.is_new_connection, false) OR t.ticket_source = 'new_connection' AS is_new_connection,
               t.fiber_meters::text
        FROM tickets t JOIN ticket_topics tp ON tp.id = t.topic_id
        WHERE t.id = ${id} AND t.deleted_at IS NULL FOR UPDATE`;
      if (!tk) throw new HTTPException(404, { message: "ticket not found" });

      const [u] = await tx<{ name: string }[]>`SELECT name FROM users WHERE id = ${user.userId}`;
      const updName = u?.name ?? null;

      await tx`
        UPDATE tickets
        SET subject = COALESCE(${b.subject ?? null}, subject),
            assignee_id = CASE WHEN ${b.assigneeId !== undefined} THEN ${b.assigneeId ?? null}::uuid ELSE assignee_id END,
            backup_assignee_id = CASE WHEN ${b.backupAssigneeId !== undefined} THEN ${b.backupAssigneeId ?? null}::uuid ELSE backup_assignee_id END,
            companion_assignee_ids = COALESCE(${b.companionAssigneeIds ?? null}::uuid[], companion_assignee_ids),
            checklist_progress = COALESCE(${b.checklistProgress ? tx.json(b.checklistProgress) : null}::jsonb, checklist_progress),
            fiber_meters = CASE WHEN ${b.fiberMeters !== undefined} THEN ${b.fiberMeters ?? null} ELSE fiber_meters END,
            install_map_link = CASE WHEN ${tk.is_new_connection && b.installMapLink !== undefined} THEN ${b.installMapLink ?? null} ELSE install_map_link END,
            onu_mac = CASE WHEN ${!tk.is_new_connection && b.onuMac !== undefined} THEN ${b.onuMac ?? null} ELSE onu_mac END,
            home_router_vendor = CASE WHEN ${!tk.is_new_connection && b.homeRouterVendor !== undefined} THEN ${b.homeRouterVendor ?? null} ELSE home_router_vendor END,
            updated_by_id = ${user.userId},
            updated_by_name = ${updName}
        WHERE id = ${id}`;

      if (b.fiberMeters != null && tk.client_id) {
        const [cl] = await tx<{ fiber_meters_used: number | null }[]>`
          SELECT fiber_meters_used FROM clients WHERE id = ${tk.client_id} AND tenant_id = ${user.tenantId} FOR UPDATE`;
        const prevM = Number(cl?.fiber_meters_used ?? 0);
        if (b.fiberMeters !== prevM) {
          await tx`UPDATE clients SET fiber_meters_used = ${Math.round(b.fiberMeters)}, version = version + 1 WHERE id = ${tk.client_id}`;
          await syncClientFiberInventory(tx, user.tenantId, user.userId, tk.client_id, prevM, b.fiberMeters);
        }
      }
        if (tk.is_new_connection && b.installMapLink && tk.client_id) {
          await tx`UPDATE clients SET google_maps_link = ${b.installMapLink}, version = version + 1 WHERE id = ${tk.client_id}`;
        }
        if (!tk.is_new_connection && tk.client_id && (b.onuMac || b.homeRouterVendor)) {
          await tx`
            UPDATE clients
            SET onu_mac = COALESCE(${b.onuMac ?? null}, onu_mac),
                home_router_vendor = COALESCE(${b.homeRouterVendor ?? null}, home_router_vendor),
                version = version + 1
            WHERE id = ${tk.client_id}`;
        }
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "ticket.edited", entity: "ticket", entityId: id });
    });
    return c.json({ ok: true });
  },
);

tickets.delete("/:id", requirePermission("tickets.manage"), async (c) => {
  const user = c.get("user");
  const canDelete =
    user.role === "merchant" || user.role === "manager" || user.permissions.has("tickets.delete" as never);
  if (!canDelete) {
    throw new HTTPException(403, { message: "Only Merchant, Manager, or permitted employees can delete tickets" });
  }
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

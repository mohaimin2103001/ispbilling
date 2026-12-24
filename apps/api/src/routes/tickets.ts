import { isResellerRole } from "@isp/authz";
import { encrypt } from "@isp/crypto";
import {
  addTicketMessage, allocateClientCode, appendActivity, applyFieldJobFiberStock, assignTicket, createTicket, enqueue, keepDeleted,
  resolveDefaultBranchId, resolveHierarchyPath, resolveOwnerPromiseDays, setTicketStatus, syncClientFiberInventory, tenantTx,
} from "@isp/db";
import { slaStatus } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { assertResellerMaySell, clientPlace } from "../lib/reseller.js";
import { tenantDek } from "../secrets.js";
import { assertClientInScope, getBranchScope, requirePermission } from "../middleware.js";

export const tickets = new Hono<AppEnv>();

const mapErr = (e: Error) => {
  if (/not found/.test(e.message)) throw new HTTPException(404, { message: e.message });
  if (/comment|closed|Resolution note/.test(e.message)) throw new HTTPException(422, { message: e.message });
  throw e;
};

tickets.get("/topics", requirePermission("tickets.view"), async (c) => {
  const user = c.get("user");
  const rows = await tenantTx(c.get("deps").sql, user, async (tx) => {
    let existing = await tx`
      SELECT id, name, team, sla_hours AS "slaHours", checklist_steps AS "checklistSteps",
             COALESCE(is_new_connection, false) AS "isNewConnection"
      FROM ticket_topics
      ORDER BY is_new_connection DESC, name`;
    if (existing.length === 0) {
      const defaults = [
        { name: "Line Down", team: "support", sla: 8, newConn: false },
        { name: "Slow Speed", team: "support", sla: 24, newConn: false },
        { name: "ONU/Router Problem", team: "support", sla: 12, newConn: false },
        { name: "Billing", team: "support", sla: 48, newConn: false },
        { name: "New Connection", team: "field", sla: 72, newConn: true },
        { name: "Others", team: "support", sla: 24, newConn: false },
      ];
      for (const d of defaults) {
        await tx`
          INSERT INTO ticket_topics (tenant_id, name, team, sla_hours, checklist_steps, is_new_connection)
          VALUES (${user.tenantId}, ${d.name}, ${d.team}, ${d.sla}, '[]'::jsonb, ${d.newConn})
          ON CONFLICT DO NOTHING`;
      }
      existing = await tx`
        SELECT id, name, team, sla_hours AS "slaHours", checklist_steps AS "checklistSteps",
               COALESCE(is_new_connection, false) AS "isNewConnection"
        FROM ticket_topics
        ORDER BY is_new_connection DESC, name`;
    }
    return existing;
  });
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

tickets.patch("/topics/:id", requirePermission("tickets.manage"), zValidator("json", z.object({
  name: z.string().trim().min(1).max(60).optional(),
  team: z.string().trim().min(1).max(40).optional(),
  slaHours: z.number().int().min(1).max(720).optional(),
  checklistSteps: z.array(z.string().trim().min(1).max(160)).optional(),
  isNewConnection: z.boolean().optional(),
})), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const b = c.req.valid("json");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    await tx`
      UPDATE ticket_topics
      SET name = COALESCE(${b.name ?? null}, name),
          team = COALESCE(${b.team ?? null}, team),
          sla_hours = COALESCE(${b.slaHours ?? null}, sla_hours),
          checklist_steps = COALESCE(${b.checklistSteps !== undefined ? tx.json(b.checklistSteps) : null}, checklist_steps),
          is_new_connection = COALESCE(${b.isNewConnection ?? null}, is_new_connection)
      WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "ticket_topic.updated", entity: "ticket_topic", entityId: id, diff: b });
  });
  return c.json({ ok: true });
});

tickets.get("/client-lookup", requirePermission("tickets.view"), async (c) => {
  const clientId = c.req.query("clientId");
  if (!clientId) throw new HTTPException(400, { message: "clientId is required" });
  const data = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const [cl] = await tx`
      SELECT c.id, c.code, c.name, c.phone, c.pppoe_username AS "pppoeUsername",
             c.address, c.status, c.is_online AS "isOnline",
             c.due_paisa::text AS "duePaisa", c.advance_paisa::text AS "advancePaisa",
             to_char(c.expires_on, 'YYYY-MM-DD') AS "expiresOn",
             p.name AS "packageName", p.price_paisa::text AS "monthlyBillPaisa",
             pop.name AS "popName", z.name AS "zoneName", a.name AS "areaName"
      FROM clients c
      JOIN packages p ON p.id = c.package_id
      LEFT JOIN pops pop ON pop.id = c.pop_id
      LEFT JOIN zones z ON z.id = c.zone_id
      LEFT JOIN areas a ON a.id = c.area_id
      WHERE c.id = ${clientId} AND c.deleted_at IS NULL`;
    if (!cl) return null;
    const recentPayments = await tx`
      SELECT id, amount_paisa::text AS "amountPaisa", method, received_at AS "receivedAt"
      FROM payments WHERE client_id = ${clientId} AND received_at > now() - interval '30 days'
      ORDER BY received_at DESC LIMIT 10`;
    const recentTickets = await tx`
      SELECT id, ticket_no AS "ticketNo", subject, status, created_at AS "createdAt"
      FROM tickets WHERE client_id = ${clientId} AND deleted_at IS NULL AND created_at > now() - interval '30 days'
      ORDER BY created_at DESC LIMIT 10`;
    return { client: cl, recentPayments, recentTickets };
  });
  if (!data) throw new HTTPException(404, { message: "Client not found" });
  return c.json(data);
});

tickets.get("/check-applicant-phone", requirePermission("tickets.view"), async (c) => {
  const phone = (c.req.query("phone") ?? "").trim();
  if (phone.length < 4) return c.json({ items: [] });
  const norm = phone.replace(/\D/g, "").slice(-10);
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, ticket_no AS "ticketNo", subject, status, applicant_name AS "applicantName",
           applicant_phone AS "applicantPhone", created_at AS "createdAt"
    FROM tickets
    WHERE deleted_at IS NULL
      AND status IN ('open', 'pending', 'in_progress')
      AND (regexp_replace(COALESCE(applicant_phone, ''), '\D', '', 'g') LIKE '%' || ${norm}
           OR EXISTS (SELECT 1 FROM clients cl WHERE cl.id = tickets.client_id AND regexp_replace(cl.phone, '\D', '', 'g') LIKE '%' || ${norm}))
    ORDER BY created_at DESC LIMIT 10`);
  return c.json({ items });
});

tickets.get("/", requirePermission("tickets.view"), zValidator("query", z.object({
  status: z.enum(["open", "pending", "in_progress", "resolved", "closed"]).optional(),
  ticketType: z.enum(["client_problem", "cable_team_work"]).optional(),
  priority: z.enum(["low", "medium", "high", "very_high", "normal", "urgent"]).optional(),
  customerKind: z.enum(["home", "corporate", "reseller"]).optional(),
  topicId: z.string().uuid().optional(),
  assigneeId: z.string().uuid().optional(),
  clientId: z.string().uuid().optional(),
  q: z.string().max(80).optional(),
})), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const { status, ticketType, priority, customerKind, topicId, assigneeId, clientId, q } = c.req.valid("query");
  const { rows, counts } = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cnt] = await tx<{
      solved_cnt: number;
      pending_cnt: number;
      open_cnt: number;
      in_prog_cnt: number;
      resolved_cnt: number;
      closed_cnt: number;
      breached_cnt: number;
    }[]>`
      SELECT COUNT(*) FILTER (WHERE t.status IN ('resolved', 'closed'))::int AS solved_cnt,
             COUNT(*) FILTER (WHERE t.status IN ('open', 'pending', 'in_progress'))::int AS pending_cnt,
             COUNT(*) FILTER (WHERE t.status = 'open')::int AS open_cnt,
             COUNT(*) FILTER (WHERE t.status = 'in_progress')::int AS in_prog_cnt,
             COUNT(*) FILTER (WHERE t.status = 'resolved')::int AS resolved_cnt,
             COUNT(*) FILTER (WHERE t.status = 'closed')::int AS closed_cnt,
             COUNT(*) FILTER (WHERE t.status IN ('open', 'pending', 'in_progress') AND t.sla_due_at < now())::int AS breached_cnt
      FROM tickets t
      LEFT JOIN clients cl ON cl.id = t.client_id
      LEFT JOIN users cr ON cr.id = t.created_by
      WHERE t.deleted_at IS NULL
        AND (${branchScope}::uuid IS NULL OR COALESCE(cl.branch_id, cr.branch_id) = ${branchScope})
        AND (${ticketType ?? null}::text IS NULL OR t.ticket_type = ${ticketType ?? null})
        AND (${assigneeId ?? null}::uuid IS NULL OR t.assignee_id = ${assigneeId ?? null})
        AND (${clientId ?? null}::uuid IS NULL OR t.client_id = ${clientId ?? null})`;
    const qLike = q ? `%${q.trim().toLowerCase()}%` : null;
    const list = await tx<{
      id: string; ticket_no: string; subject: string; status: string; ticket_type: string;
      ticket_source: string; opened_by_label: string | null; updated_by_name: string | null;
      closed_by_name: string | null; priority: string; customer_kind: string; team: string | null;
      applicant_name: string | null; applicant_phone: string | null; applicant_address: string | null;
      attachment_name: string | null; is_fiber_cut: boolean; handoff_schedule_id: string | null;
      last_comment: string | null;
      area_location: string | null; work_description: string | null;
      client_id: string | null; client_code: string | null; client_name: string | null; pppoe_username: string | null; client_online: boolean | null;
      topic_id: string; topic: string; is_new_connection: boolean; checklist_steps: unknown; checklist_progress: unknown;
      assignee_id: string | null; assignee_name: string | null;
      backup_assignee_id: string | null; backup_assignee_name: string | null; companion_assignee_ids: string[];
      fiber_meters: string | null; install_map_link: string | null; onu_mac: string | null; home_router_vendor: string | null; resolution_note: string | null;
      created_at: Date; sla_due_at: Date; closed_at: Date | null;
    }[]>`
      SELECT t.id, t.ticket_no, t.subject, t.status, t.ticket_type,
             COALESCE(t.ticket_source, 'staff') AS ticket_source,
             t.opened_by_label, t.updated_by_name, cb.name AS closed_by_name,
             COALESCE(t.priority, 'medium') AS priority,
             COALESCE(t.customer_kind, 'home') AS customer_kind,
             COALESCE(t.team, tp.team) AS team,
             t.applicant_name, t.applicant_phone, t.applicant_address,
             t.attachment_name, COALESCE(t.is_fiber_cut, false) AS is_fiber_cut,
             t.handoff_schedule_id,
             (SELECT tm.body FROM ticket_messages tm WHERE tm.ticket_id = t.id ORDER BY tm.created_at DESC LIMIT 1) AS last_comment,
             t.area_location, t.work_description,
             t.client_id, cl.code AS client_code, cl.name AS client_name, cl.pppoe_username, cl.is_online AS client_online,
             tp.id AS topic_id, tp.name AS topic, COALESCE(tp.is_new_connection, false) AS is_new_connection,
             tp.checklist_steps, COALESCE(t.checklist_progress, '[]'::jsonb) AS checklist_progress,
             t.assignee_id, u.name AS assignee_name,
             t.backup_assignee_id, bu.name AS backup_assignee_name,
             COALESCE(t.companion_assignee_ids, '{}') AS companion_assignee_ids,
             t.fiber_meters::text, t.install_map_link, t.onu_mac, t.home_router_vendor, t.resolution_note,
             t.created_at, t.sla_due_at, t.closed_at
      FROM tickets t
      JOIN ticket_topics tp ON tp.id = t.topic_id
      LEFT JOIN clients cl ON cl.id = t.client_id
      LEFT JOIN users u ON u.id = t.assignee_id
      LEFT JOIN users bu ON bu.id = t.backup_assignee_id
      LEFT JOIN users cb ON cb.id = t.closed_by
      LEFT JOIN users cr ON cr.id = t.created_by
      WHERE t.deleted_at IS NULL
        AND (${branchScope}::uuid IS NULL OR COALESCE(cl.branch_id, cr.branch_id) = ${branchScope})
        AND (${status ?? null}::text IS NULL OR t.status = ${status ?? null})
        AND (${ticketType ?? null}::text IS NULL OR t.ticket_type = ${ticketType ?? null})
        AND (${priority ?? null}::text IS NULL OR COALESCE(t.priority, 'medium') = ${priority ?? null})
        AND (${customerKind ?? null}::text IS NULL OR COALESCE(t.customer_kind, 'home') = ${customerKind ?? null})
        AND (${topicId ?? null}::uuid IS NULL OR t.topic_id = ${topicId ?? null})
        AND (${assigneeId ?? null}::uuid IS NULL OR t.assignee_id = ${assigneeId ?? null})
        AND (${clientId ?? null}::uuid IS NULL OR t.client_id = ${clientId ?? null})
        AND (${qLike}::text IS NULL OR lower(t.ticket_no) LIKE ${qLike} OR lower(t.subject) LIKE ${qLike}
             OR lower(COALESCE(cl.name, t.applicant_name, '')) LIKE ${qLike}
             OR lower(COALESCE(cl.pppoe_username, t.applicant_phone, '')) LIKE ${qLike})
      ORDER BY t.created_at DESC LIMIT 5000`;
    return { rows: list, counts: cnt };
  });
  const now = Date.now();
  return c.json({
    solvedCount: counts?.solved_cnt ?? 0,
    pendingCount: counts?.pending_cnt ?? 0,
    summary: {
      open: counts?.open_cnt ?? 0,
      inProgress: counts?.in_prog_cnt ?? 0,
      resolved: counts?.resolved_cnt ?? 0,
      closed: counts?.closed_cnt ?? 0,
      breached: counts?.breached_cnt ?? 0,
    },
    items: rows.map((r) => {
      const hours = (r.sla_due_at.getTime() - r.created_at.getTime()) / 3_600_000;
      const s = slaStatus(r.created_at.getTime(), hours, now);
      return {
        id: r.id,
        ticketNo: r.ticket_no,
        subject: r.subject,
        status: r.status,
        priority: r.priority,
        customerKind: r.customer_kind,
        team: r.team,
        ticketType: r.ticket_type,
        ticketSource: r.ticket_source,
        openedByLabel: r.opened_by_label,
        updatedByName: r.updated_by_name,
        closedByName: r.closed_by_name,
        lastComment: r.last_comment,
        ageMinutes: Math.max(0, Math.round((now - r.created_at.getTime()) / 60000)),
        createdAt: r.created_at,
        closedAt: r.closed_at,
        applicantName: r.applicant_name,
        applicantPhone: r.applicant_phone,
        applicantAddress: r.applicant_address,
        attachmentName: r.attachment_name,
        isFiberCut: r.is_fiber_cut,
        handoffScheduleId: r.handoff_schedule_id,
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
  customerKind: z.enum(["home", "corporate", "reseller"]).default("home"),
  priority: z.enum(["low", "medium", "high", "very_high", "normal", "urgent"]).default("medium"),
  team: z.string().trim().max(40).optional(),
  openedByLabel: z.string().trim().max(120).optional(),
  clientId: z.string().uuid().nullable().optional(),
  applicantName: z.string().trim().max(120).nullable().optional(),
  applicantPhone: z.string().trim().max(30).nullable().optional(),
  applicantAddress: z.string().trim().max(300).nullable().optional(),
  requestedPackageId: z.string().uuid().nullable().optional(),
  attachmentName: z.string().trim().max(120).nullable().optional(),
  attachmentDataUrl: z.string().max(1_500_000).nullable().optional(),
  isFiberCut: z.boolean().default(false),
  smsClient: z.boolean().optional(),
  smsAssignee: z.boolean().optional(),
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
  const isNewConn = b.ticketSource === "new_connection";
  if (b.ticketType === "client_problem" && !isNewConn && !b.clientId && !b.applicantName) {
    throw new HTTPException(400, { message: "Client is required for Client Problem ticket" });
  }
  if (b.ticketType === "cable_team_work" && !b.areaLocation && !b.workDescription) {
    throw new HTTPException(400, { message: "Area / Location or Work Description is required for Cable Team Work" });
  }
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    if (b.clientId) await assertClientInScope(tx, user, b.clientId);
    return createTicket(tx, user.tenantId, user.userId, {
      ticketType: b.ticketType,
      ticketSource: b.ticketSource,
      customerKind: b.customerKind,
      priority: b.priority,
      team: b.team ?? null,
      openedByLabel: b.openedByLabel ?? null,
      clientId: b.clientId ?? null,
      applicantName: b.applicantName ?? null,
      applicantPhone: b.applicantPhone ?? null,
      applicantAddress: b.applicantAddress ?? null,
      requestedPackageId: b.requestedPackageId ?? null,
      attachmentName: b.attachmentName ?? null,
      attachmentDataUrl: b.attachmentDataUrl ?? null,
      isFiberCut: b.isFiberCut,
      ...(b.smsClient !== undefined ? { smsClient: b.smsClient } : {}),
      ...(b.smsAssignee !== undefined ? { smsAssignee: b.smsAssignee } : {}),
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
    });
  }).catch(mapErr);
  return c.json(out, 201);
});

tickets.get("/:id", requirePermission("tickets.view"), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const id = c.req.param("id");
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [t] = await tx<({ client_id: string | null } & Record<string, unknown>)[]>`
      SELECT t.* FROM tickets t
      LEFT JOIN clients cl ON cl.id = t.client_id
      LEFT JOIN users cr ON cr.id = t.created_by
      WHERE t.id = ${id} AND t.deleted_at IS NULL
        AND (${branchScope}::uuid IS NULL OR COALESCE(cl.branch_id, cr.branch_id) = ${branchScope})`;
    if (!t) return null;
    const messages = await tx`
      SELECT m.id, m.author_id AS "authorId", u.name AS "authorName", m.kind, m.body, m.created_at AS "createdAt"
      FROM ticket_messages m
      LEFT JOIN users u ON u.id = m.author_id
      WHERE m.ticket_id = ${id}
      ORDER BY m.created_at ASC`;
    const activityLog = await tx`
      SELECT a.id, a.action, a.diff, u.name AS "actorName", a.created_at AS at
      FROM activity_log a
      LEFT JOIN users u ON u.id = a.actor_id
      WHERE a.entity = 'ticket' AND a.entity_id = ${id}
      ORDER BY a.created_at DESC LIMIT 50`;
    let clientCard: Record<string, unknown> | null = null;
    if (t.client_id) {
      const [cl] = await tx`
        SELECT c.id, c.code, c.name, c.phone, c.pppoe_username AS "pppoeUsername", c.address,
               c.status, c.is_online AS "isOnline", c.due_paisa::text AS "duePaisa",
               c.advance_paisa::text AS "advancePaisa", to_char(c.expires_on, 'YYYY-MM-DD') AS "expiresOn",
               p.name AS "packageName", p.price_paisa::text AS "monthlyBillPaisa"
        FROM clients c JOIN packages p ON p.id = c.package_id
        WHERE c.id = ${t.client_id}`;
      clientCard = cl ?? null;
    }
    return { ticket: t, clientCard, messages, activityLog };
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

tickets.post(
  "/:id/assign-field",
  requirePermission("tickets.manage"),
  zValidator("json", z.object({
    technicianId: z.string().uuid(),
    scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    slotStart: z.string().regex(/^\d{2}:\d{2}$/).default("10:00"),
    slotEnd: z.string().regex(/^\d{2}:\d{2}$/).default("12:00"),
    jobKind: z.enum(["new_connection", "fiber_maintenance", "fiber_cut", "shifting", "other"]).default("fiber_cut"),
    fiberMetersTaken: z.number().nonnegative().default(0),
    fiberMetersReturned: z.number().nonnegative().default(0),
    notes: z.string().max(300).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [tk] = await tx<{
        id: string; ticket_no: string; subject: string; client_id: string | null;
        applicant_address: string | null; applicant_phone: string | null;
        area_location: string | null; install_map_link: string | null;
      }[]>`
        SELECT id, ticket_no, subject, client_id, applicant_address, applicant_phone, area_location, install_map_link
        FROM tickets WHERE id = ${id} AND deleted_at IS NULL`;
      if (!tk) throw new HTTPException(404, { message: "ticket not found" });

      let clAddr = tk.applicant_address ?? tk.area_location;
      let clPhone = tk.applicant_phone;
      let clMap = tk.install_map_link;
      if (tk.client_id) {
        const [cl] = await tx<{ address: string | null; phone: string; google_maps_link: string | null }[]>`
          SELECT address, phone, google_maps_link FROM clients WHERE id = ${tk.client_id}`;
        clAddr = cl?.address ?? clAddr;
        clPhone = cl?.phone ?? clPhone;
        clMap = cl?.google_maps_link ?? clMap;
      }
      const title = `${tk.ticket_no}: ${tk.subject}`;
      const [fs] = await tx<{ id: string }[]>`
        INSERT INTO field_schedules (
          tenant_id, technician_id, client_id, ticket_id, job_kind, scheduled_date,
          slot_start, slot_end, title, address, phone, map_link, fiber_meters_taken, fiber_meters_returned, notes, created_by
        )
        VALUES (
          ${user.tenantId}, ${b.technicianId}, ${tk.client_id}, ${id}, ${b.jobKind}, ${b.scheduledDate}::date,
          ${b.slotStart}::time, ${b.slotEnd}::time, ${title},
          ${clAddr ?? null}, ${clPhone ?? null}, ${clMap ?? null}, ${b.fiberMetersTaken}, ${b.fiberMetersReturned}, ${b.notes ?? null}, ${user.userId}
        )
        RETURNING id`;
      const stock = await applyFieldJobFiberStock(tx, user.tenantId, user.userId, {
        technicianId: b.technicianId,
        clientId: tk.client_id,
        ticketId: id,
        address: clAddr ?? null,
        title,
        takenMeters: b.fiberMetersTaken,
        returnedMeters: b.fiberMetersReturned,
      });
      await tx`UPDATE tickets SET handoff_schedule_id = ${fs!.id}, status = CASE WHEN status = 'open' THEN 'in_progress' ELSE status END WHERE id = ${id}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "ticket.assigned_to_field",
        entity: "ticket",
        entityId: id,
        diff: {
          scheduleId: fs!.id,
          technicianId: b.technicianId,
          jobKind: b.jobKind,
          fiberMetersTaken: b.fiberMetersTaken,
          fiberMetersReturned: b.fiberMetersReturned,
          stockBefore: stock.stockBefore,
          stockAfter: stock.stockAfter,
        },
      });
      return { scheduleId: fs!.id, ...stock };
    });
    return c.json({ ok: true, ...out }, 201);
  },
);

tickets.post(
  "/:id/create-client",
  requirePermission("tickets.manage"),
  zValidator("json", z.object({
    pppoeUsername: z.string().trim().min(2).max(64),
    pppoePassword: z.string().min(4).max(128),
    packageId: z.string().uuid(),
    routerId: z.string().uuid().nullable().optional(),
    expireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    connectionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const clientId = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [tk] = await tx<{ applicant_name: string | null; applicant_phone: string | null; applicant_address: string | null; client_id: string | null }[]>`
        SELECT applicant_name, applicant_phone, applicant_address, client_id FROM tickets WHERE id = ${id} AND deleted_at IS NULL`;
      if (!tk) throw new HTTPException(404, { message: "ticket not found" });
      if (tk.client_id) return tk.client_id;
      const routerId = b.routerId ?? null;
      await assertResellerMaySell(tx, user, { routerId, packageId: b.packageId });
      const place = await resolveHierarchyPath(tx, user.tenantId, await clientPlace(tx, user, {}));
      const branchId = await resolveDefaultBranchId(tx, user.tenantId, { popBranchId: place.branchId, routerId, userBranchId: getBranchScope(user) });
      let resellerId: string | null = null;
      let subResellerId: string | null = null;
      if (isResellerRole(user.role)) {
        const [me] = await tx<{ parent_user_id: string | null }[]>`SELECT parent_user_id FROM users WHERE id = ${user.userId}`;
        resellerId = user.role === "reseller" ? user.userId : (me?.parent_user_id ?? user.userId);
        subResellerId = user.role === "reseller" ? null : user.userId;
      }
      const code = await allocateClientCode(tx, user.tenantId, { pppoeUsername: b.pppoeUsername, resellerId, subResellerId });
      const promiseDays = await resolveOwnerPromiseDays(tx, user.tenantId, resellerId, subResellerId);
      const [ins] = await tx<{ id: string }[]>`
        INSERT INTO clients (tenant_id, branch_id, pop_id, zone_id, reseller_id, sub_reseller_id, router_id, code, name, phone, address,
                             pppoe_username, package_id, expires_on, bill_day, grace_days, connection_date, status)
        VALUES (${user.tenantId}, ${branchId}, ${place.popId}, ${place.zoneId}, ${resellerId}, ${subResellerId}, ${routerId}, ${code},
                ${tk.applicant_name ?? b.pppoeUsername}, ${tk.applicant_phone ?? ""}, ${tk.applicant_address ?? null}, ${b.pppoeUsername}, ${b.packageId},
                ${b.expireDate}::date, ${Number(b.expireDate.slice(8, 10))}, ${promiseDays}, ${b.connectionDate}::date, 'active')
        RETURNING id`.catch((e: unknown) => {
        if ((e as { code?: string }).code === "23505") throw new HTTPException(409, { message: "PPPoE username already exists" });
        throw e;
      });
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      await tx`INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc) VALUES (${ins!.id}, ${user.tenantId}, ${encrypt(b.pppoePassword, dek)})`;
      if (routerId) await enqueue(tx, user.tenantId, "net.create", { clientId: ins!.id });
      await tx`UPDATE tickets SET client_id = ${ins!.id} WHERE id = ${id}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "ticket.client_created",
        entity: "ticket",
        entityId: id,
        diff: { clientId: ins!.id, pppoeUsername: b.pppoeUsername },
      });
      return ins!.id;
    });
    return c.json({ ok: true, clientId }, 201);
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
    const [r] = await tx<{ ticket_no: string; subject: string }[]>`
      UPDATE tickets SET deleted_at = now(), deleted_by = ${user.userId}
      WHERE id = ${id} AND deleted_at IS NULL RETURNING ticket_no, subject`;
    if (!r) throw new HTTPException(404, { message: "ticket not found" });
    await keepDeleted(tx, user.tenantId, user.userId, { section: "tickets", table: "tickets", id, name: `${r.ticket_no} ${r.subject}`, reset: { deleted_at: null, deleted_by: null } });
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "ticket.deleted",
      entity: "ticket",
      entityId: id,
    });
  });
  return c.json({ ok: true });
});

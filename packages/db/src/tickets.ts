import { slaStatus } from "@isp/domain";
import { appendActivity, enqueue } from "./ledger.js";
import type { Tx } from "./tenant.js";

export const DEFAULT_TOPICS: { name: string; team: string; slaHours: number }[] = [
  { name: "Billing", team: "support", slaHours: 24 },
  { name: "Fiber Down", team: "technician", slaHours: 4 },
  { name: "Internet Slow", team: "technician", slaHours: 12 },
  { name: "Package Change", team: "support", slaHours: 24 },
];

export async function createTicket(
  tx: Tx,
  tenantId: string,
  actorId: string | null,
  input: {
    clientId?: string | null;
    topicId: string;
    subject: string;
    ticketType?: "client_problem" | "cable_team_work";
    areaLocation?: string | null;
    workDescription?: string | null;
    assigneeId?: string | null;
    body?: string;
  },
) {
  const [topic] = await tx<{ sla_hours: number }[]>`SELECT sla_hours FROM ticket_topics WHERE id = ${input.topicId}`;
  if (!topic) throw new Error("topic not found");

  const tType = input.ticketType ?? "client_problem";
  if (tType === "client_problem" && !input.clientId) {
    throw new Error("clientId is required for client problem tickets");
  }

  // The creator sees the client's tickets from the last 30 days (avoid duplicates).
  const recent = input.clientId
    ? await tx<{ id: string; ticket_no: string; subject: string; status: string }[]>`
        SELECT id, ticket_no, subject, status FROM tickets
        WHERE client_id = ${input.clientId} AND deleted_at IS NULL AND created_at > now() - interval '30 days' ORDER BY created_at DESC`
    : [];

  const [n] = await tx<{ value: string }[]>`
    INSERT INTO counters (tenant_id, name, value) VALUES (${tenantId}, 'ticket_no', 1)
    ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1 RETURNING value`;
  const ticketNo = `T-${String(n!.value).padStart(5, "0")}`;

  const [t] = await tx<{ id: string }[]>`
    INSERT INTO tickets (
      tenant_id, ticket_no, client_id, topic_id, subject, ticket_type,
      area_location, work_description, assignee_id, created_by, sla_due_at
    )
    VALUES (
      ${tenantId}, ${ticketNo}, ${input.clientId ?? null}, ${input.topicId}, ${input.subject}, ${tType},
      ${input.areaLocation ?? null}, ${input.workDescription ?? null}, ${input.assigneeId ?? null},
      ${actorId}, now() + make_interval(hours => ${topic.sla_hours})
    )
    RETURNING id`;
  if (input.body) {
    await tx`INSERT INTO ticket_messages (tenant_id, ticket_id, author_id, kind, body) VALUES (${tenantId}, ${t!.id}, ${actorId}, 'reply', ${input.body})`;
  }
  await appendActivity(tx, tenantId, {
    actorId,
    action: "ticket.created",
    entity: "ticket",
    entityId: t!.id,
    diff: { ticketNo, ticketType: tType, areaLocation: input.areaLocation ?? null },
  });
  return { id: t!.id, ticketNo, recentTickets: recent };
}

export async function addTicketMessage(tx: Tx, tenantId: string, actorId: string | null, ticketId: string, kind: "reply" | "internal", body: string) {
  const [t] = await tx<{ status: string }[]>`SELECT status FROM tickets WHERE id = ${ticketId}`;
  if (!t) throw new Error("ticket not found");
  if (t.status === "closed") throw new Error("ticket is closed");
  await tx`INSERT INTO ticket_messages (tenant_id, ticket_id, author_id, kind, body) VALUES (${tenantId}, ${ticketId}, ${actorId}, ${kind}, ${body})`;
}

export type TicketStatus = "open" | "pending" | "in_progress" | "resolved" | "closed";

/** Closing needs a comment; resolving stamps resolved_at (auto-closes after 3 days). */
export async function setTicketStatus(tx: Tx, tenantId: string, actorId: string | null, ticketId: string, status: TicketStatus, comment?: string) {
  if (status === "closed" && !comment?.trim()) throw new Error("a close comment is required");
  const closing = status === "closed";
  const resolving = status === "resolved";
  const r = await tx`
    UPDATE tickets SET status = ${status},
      resolved_at = CASE WHEN ${resolving} THEN now() ELSE resolved_at END,
      closed_at = CASE WHEN ${closing} THEN now() ELSE closed_at END,
      close_comment = CASE WHEN ${closing} THEN ${comment ?? null} ELSE close_comment END
    WHERE id = ${ticketId} AND status <> 'closed'`;
  if (!r.count) throw new Error("ticket not found or already closed");
  await appendActivity(tx, tenantId, { actorId, action: `ticket.${status}`, entity: "ticket", entityId: ticketId });
}

export async function assignTicket(tx: Tx, tenantId: string, actorId: string | null, ticketId: string, assigneeId: string) {
  const r = await tx`UPDATE tickets SET assignee_id = ${assigneeId} WHERE id = ${ticketId} AND status <> 'closed'`;
  if (!r.count) throw new Error("ticket not found or closed");
  await appendActivity(tx, tenantId, { actorId, action: "ticket.assigned", entity: "ticket", entityId: ticketId, diff: { assigneeId } });
}

/**
 * Run every minute: 75% reminder, escalation on breach, auto-close of tickets resolved ≥ 3 days ago.
 * Notifications are queued, never sent inside the transaction.
 */
export async function slaTick(tx: Tx, tenantId: string, now = new Date()) {
  const open = await tx<{ id: string; created_at: Date; sla_due_at: Date; reminder_sent_at: Date | null; escalated_at: Date | null; assignee_id: string | null }[]>`
    SELECT id, created_at, sla_due_at, reminder_sent_at, escalated_at, assignee_id FROM tickets
    WHERE status IN ('open','in_progress') FOR UPDATE`;
  let reminded = 0;
  let escalated = 0;
  for (const t of open) {
    const hours = (t.sla_due_at.getTime() - t.created_at.getTime()) / 3_600_000;
    const s = slaStatus(t.created_at.getTime(), hours, now.getTime());
    if (s.state === "breached" && !t.escalated_at) {
      await tx`UPDATE tickets SET escalated_at = ${now} WHERE id = ${t.id}`;
      await enqueue(tx, tenantId, "notify.telegram", { event: "sla_breach", ticketId: t.id });
      await appendActivity(tx, tenantId, { action: "ticket.escalated", entity: "ticket", entityId: t.id });
      escalated++;
    } else if (s.state === "warning" && !t.reminder_sent_at) {
      await tx`UPDATE tickets SET reminder_sent_at = ${now} WHERE id = ${t.id}`;
      await enqueue(tx, tenantId, "notify.push", { event: "sla_75", ticketId: t.id, assigneeId: t.assignee_id });
      reminded++;
    }
  }
  const closed = await tx`
    UPDATE tickets SET status = 'closed', closed_at = ${now}, close_comment = 'Auto-closed 3 days after resolution'
    WHERE status = 'resolved' AND resolved_at <= ${new Date(now.getTime() - 3 * 86_400_000)}`;
  return { reminded, escalated, autoClosed: closed.count };
}

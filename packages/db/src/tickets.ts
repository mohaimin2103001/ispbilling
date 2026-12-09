import { slaStatus } from "@isp/domain";
import { syncClientFiberInventory } from "./client-code.js";
import { appendActivity, enqueue } from "./ledger.js";
import type { Tx } from "./tenant.js";

export const DEFAULT_TOPICS: { name: string; team: string; slaHours: number; steps?: string[]; isNewConnection?: boolean }[] = [
  { name: "Fiber", team: "technician", slaHours: 4, steps: ["Inspect drop fiber continuity", "Check ONU optical RX power", "Splice / re-terminate connector", "Verify link & speed"] },
  { name: "Home", team: "technician", slaHours: 8, steps: ["Check ONT / router power & WAN LED", "Verify PPPoE credentials", "Test Wi-Fi / LAN throughput"] },
  { name: "Bill", team: "support", slaHours: 12, steps: ["Verify invoice & payment history", "Check discounts / advance allocation", "Confirm updated status with client"] },
  { name: "Online Support", team: "support", slaHours: 4, steps: ["Ping / session check in MikroTik", "Clear stale PPPoE session if needed", "Verify browsing with subscriber"] },
  { name: "New Connection", team: "technician", slaHours: 24, steps: ["Survey drop path & pole route", "Lay drop fiber & record meters", "Splice ONU & configure router", "Mark Google Map location"], isNewConnection: true },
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
    ticketSource?: "staff" | "portal" | "phone_call" | "new_connection";
    openedByLabel?: string | null;
    areaLocation?: string | null;
    workDescription?: string | null;
    assigneeId?: string | null;
    backupAssigneeId?: string | null;
    companionAssigneeIds?: string[];
    fiberMeters?: number | null;
    installMapLink?: string | null;
    onuMac?: string | null;
    homeRouterVendor?: string | null;
    checklistProgress?: boolean[];
    body?: string;
  },
) {
  const [topic] = await tx<{ sla_hours: number; is_new_connection: boolean; name: string; checklist_steps: unknown }[]>`
    SELECT sla_hours, COALESCE(is_new_connection, false) AS is_new_connection, name, checklist_steps
    FROM ticket_topics WHERE id = ${input.topicId}`;
  if (!topic) throw new Error("topic not found");

  const tType = input.ticketType ?? "client_problem";
  const isNewConn = topic.is_new_connection || input.ticketSource === "new_connection";
  const source = isNewConn ? "new_connection" : (input.ticketSource ?? "staff");

  if (tType === "client_problem" && !input.clientId) {
    throw new Error("clientId is required for client problem tickets");
  }

  let openedByLabel = input.openedByLabel ?? null;
  if (!openedByLabel && actorId) {
    const [u] = await tx<{ name: string }[]>`SELECT name FROM users WHERE id = ${actorId}`;
    openedByLabel = u?.name ?? null;
  }
  if (source === "portal" && input.clientId && !input.openedByLabel) {
    const [cl] = await tx<{ code: string; pppoe_username: string }[]>`
      SELECT code, pppoe_username FROM clients WHERE id = ${input.clientId}`;
    openedByLabel = cl ? `${cl.code} / ${cl.pppoe_username}` : null;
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

  const steps = Array.isArray(topic.checklist_steps) ? topic.checklist_steps : [];
  const checklistProgress =
    input.checklistProgress && input.checklistProgress.length > 0
      ? input.checklistProgress
      : steps.map(() => false);

  const fiberVal = isNewConn && input.fiberMeters != null ? Math.max(0, Number(input.fiberMeters)) : null;
  const mapVal = isNewConn && input.installMapLink ? input.installMapLink.trim() : null;
  const onuMacVal = !isNewConn && input.onuMac ? input.onuMac.trim() : null;
  const routerVendorVal = !isNewConn && input.homeRouterVendor ? input.homeRouterVendor.trim() : null;

  const [t] = await tx<{ id: string }[]>`
    INSERT INTO tickets (
      tenant_id, ticket_no, client_id, topic_id, subject, ticket_type, ticket_source,
      opened_by_label, area_location, work_description, assignee_id, backup_assignee_id,
      companion_assignee_ids, checklist_progress, fiber_meters, install_map_link,
      onu_mac, home_router_vendor, created_by, sla_due_at
    )
    VALUES (
      ${tenantId}, ${ticketNo}, ${input.clientId ?? null}, ${input.topicId}, ${input.subject}, ${tType}, ${source},
      ${openedByLabel}, ${input.areaLocation ?? null}, ${input.workDescription ?? null},
      ${input.assigneeId ?? null}, ${input.backupAssigneeId ?? null},
      ${input.companionAssigneeIds ?? []}::uuid[], ${tx.json(checklistProgress)},
      ${fiberVal}, ${mapVal}, ${onuMacVal}, ${routerVendorVal},
      ${actorId}, now() + make_interval(hours => ${topic.sla_hours})
    )
    RETURNING id`;

  // Mirror permanent fields onto client profile (Part 8.3 & Part 8.8)
  if (input.clientId) {
    if (fiberVal != null && fiberVal >= 0) {
      const [cl] = await tx<{ fiber_meters_used: number | null }[]>`
        SELECT fiber_meters_used FROM clients WHERE id = ${input.clientId} AND tenant_id = ${tenantId} FOR UPDATE`;
      const prevM = Number(cl?.fiber_meters_used ?? 0);
      if (fiberVal !== prevM) {
        await tx`UPDATE clients SET fiber_meters_used = ${Math.round(fiberVal)}, version = version + 1 WHERE id = ${input.clientId}`;
        await syncClientFiberInventory(tx, tenantId, actorId, input.clientId, prevM, fiberVal);
      }
    }
    if (mapVal) {
      await tx`UPDATE clients SET google_maps_link = ${mapVal}, version = version + 1 WHERE id = ${input.clientId}`;
    }
    if (onuMacVal || routerVendorVal) {
      await tx`
        UPDATE clients
        SET onu_mac = COALESCE(${onuMacVal}, onu_mac),
            home_router_vendor = COALESCE(${routerVendorVal}, home_router_vendor),
            version = version + 1
        WHERE id = ${input.clientId}`;
    }
  }

  if (input.body) {
    await tx`INSERT INTO ticket_messages (tenant_id, ticket_id, author_id, kind, body) VALUES (${tenantId}, ${t!.id}, ${actorId}, 'reply', ${input.body})`;
  }
  await appendActivity(tx, tenantId, {
    actorId,
    action: "ticket.created",
    entity: "ticket",
    entityId: t!.id,
    diff: { ticketNo, ticketType: tType, ticketSource: source, areaLocation: input.areaLocation ?? null },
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

/** Solving (resolved) & Closing require a mandatory resolution note; stamps updated_by. */
export async function setTicketStatus(
  tx: Tx,
  tenantId: string,
  actorId: string | null,
  ticketId: string,
  status: TicketStatus,
  comment?: string,
) {
  if ((status === "resolved" || status === "closed") && !comment?.trim()) {
    throw new Error(status === "resolved" ? "Resolution note is required when marking a ticket Solved" : "A close comment is required");
  }
  let updName: string | null = null;
  if (actorId) {
    const [u] = await tx<{ name: string }[]>`SELECT name FROM users WHERE id = ${actorId}`;
    updName = u?.name ?? null;
  }
  const closing = status === "closed";
  const resolving = status === "resolved";
  const r = await tx`
    UPDATE tickets SET status = ${status},
      resolved_at = CASE WHEN ${resolving} THEN now() ELSE resolved_at END,
      closed_at = CASE WHEN ${closing} THEN now() ELSE closed_at END,
      resolution_note = CASE WHEN ${resolving} THEN ${comment ? comment.trim() : null} ELSE resolution_note END,
      close_comment = CASE WHEN ${closing} THEN ${comment ?? null} ELSE close_comment END,
      updated_by_id = COALESCE(${actorId}, updated_by_id),
      updated_by_name = COALESCE(${updName}, updated_by_name)
    WHERE id = ${ticketId} AND deleted_at IS NULL AND status <> 'closed'`;
  if (!r.count) throw new Error("ticket not found or already closed");
  await appendActivity(tx, tenantId, { actorId, action: `ticket.${status}`, entity: "ticket", entityId: ticketId, diff: { note: comment ?? null } });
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

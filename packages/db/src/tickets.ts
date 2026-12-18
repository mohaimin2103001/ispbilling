import { slaStatus } from "@isp/domain";
import { syncClientFiberInventory } from "./client-code.js";
import { appendActivity, enqueue } from "./ledger.js";
import { queueSms } from "./sms.js";
import type { Tx } from "./tenant.js";

export const DEFAULT_TOPICS: { name: string; team: string; slaHours: number; steps?: string[]; isNewConnection?: boolean }[] = [
  { name: "Fiber", team: "field", slaHours: 4, steps: ["Inspect drop fiber continuity", "Check ONU optical RX power", "Verify splice and speed"] },
  { name: "Line", team: "support", slaHours: 8, steps: ["Inspect drop line", "Check switch/ONU link LED", "Verify PPPoE reachability"] },
  { name: "ONU Power", team: "support", slaHours: 12, steps: ["Confirm adapter power", "Verify PON light status", "Reboot ONU"] },
  { name: "Slow", team: "support", slaHours: 24, steps: ["Check bandwidth utilization", "Check RX power level", "Test router throughput"] },
  { name: "Billing", team: "billing", slaHours: 48, steps: ["Check invoice & payment history", "Verify discount / advance allocation", "Confirm updated status with client"] },
  { name: "New Connection", team: "field", slaHours: 72, steps: ["Survey drop path & pole route", "Lay drop fiber & record meters", "Splice ONU & configure router", "Mark Google Map location"], isNewConnection: true },
];

async function tryTicketSms(tx: Tx, tenantId: string, toPhone: string | null | undefined, body: string, clientId?: string | null) {
  if (!toPhone) return;
  try {
    await queueSms(tx, tenantId, { to: toPhone, body, clientId: clientId ?? null });
  } catch {
    /* Stop cleanly when SMS balance is zero or phone is invalid — never fail ticket write */
  }
}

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
    priority?: "low" | "medium" | "high" | "very_high" | "normal" | "urgent";
    customerKind?: "home" | "corporate" | "reseller";
    team?: string | null;
    applicantName?: string | null;
    applicantPhone?: string | null;
    applicantAddress?: string | null;
    requestedPackageId?: string | null;
    attachmentName?: string | null;
    attachmentDataUrl?: string | null;
    isFiberCut?: boolean;
    smsClient?: boolean;
    smsAssignee?: boolean;
    body?: string;
  },
) {
  const [topic] = await tx<{ sla_hours: number; team: string; is_new_connection: boolean; name: string; checklist_steps: unknown }[]>`
    SELECT sla_hours, team, COALESCE(is_new_connection, false) AS is_new_connection, name, checklist_steps
    FROM ticket_topics WHERE id = ${input.topicId}`;
  if (!topic) throw new Error("topic not found");

  const tType = input.ticketType ?? "client_problem";
  const isNewConn = topic.is_new_connection || input.ticketSource === "new_connection";
  const source = isNewConn ? "new_connection" : (input.ticketSource ?? "staff");

  if (tType === "client_problem" && !isNewConn && !input.clientId) {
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

  const fiberVal = input.fiberMeters != null ? Math.max(0, Number(input.fiberMeters)) : null;
  const mapVal = isNewConn && input.installMapLink ? input.installMapLink.trim() : null;
  const onuMacVal = !isNewConn && input.onuMac ? input.onuMac.trim() : null;
  const routerVendorVal = !isNewConn && input.homeRouterVendor ? input.homeRouterVendor.trim() : null;

  const effectiveTeam = input.team ?? topic.team ?? "support";
  const fiberCut = Boolean(input.isFiberCut) || (/fiber/i.test(topic.name) && /cut/i.test(input.subject));
  const sendClientSms = fiberCut ? false : (input.smsClient ?? true);
  const sendAssigneeSms = input.smsAssignee ?? true;
  const prio = input.priority ?? "medium";
  const custKind = input.customerKind ?? "home";

  const [t] = await tx<{ id: string }[]>`
    INSERT INTO tickets (
      tenant_id, ticket_no, client_id, topic_id, subject, ticket_type, ticket_source,
      opened_by_label, area_location, work_description, assignee_id, backup_assignee_id,
      companion_assignee_ids, checklist_progress, fiber_meters, install_map_link,
      onu_mac, home_router_vendor, priority, customer_kind, team,
      applicant_name, applicant_phone, applicant_address, requested_package_id,
      attachment_name, attachment_data_url, is_fiber_cut, sms_client, sms_assignee,
      created_by, sla_due_at
    )
    VALUES (
      ${tenantId}, ${ticketNo}, ${input.clientId ?? null}, ${input.topicId}, ${input.subject}, ${tType}, ${source},
      ${openedByLabel}, ${input.areaLocation ?? null}, ${input.workDescription ?? null},
      ${input.assigneeId ?? null}, ${input.backupAssigneeId ?? null},
      ${input.companionAssigneeIds ?? []}::uuid[], ${tx.json(checklistProgress)},
      ${fiberVal}, ${mapVal}, ${onuMacVal}, ${routerVendorVal},
      ${prio}, ${custKind}, ${effectiveTeam},
      ${input.applicantName ?? null}, ${input.applicantPhone ?? null}, ${input.applicantAddress ?? null}, ${input.requestedPackageId ?? null},
      ${input.attachmentName ?? null}, ${input.attachmentDataUrl ?? null}, ${fiberCut}, ${sendClientSms}, ${sendAssigneeSms},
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
  if (sendClientSms) {
    let clientPhone = input.applicantPhone ?? null;
    if (!clientPhone && input.clientId) {
      const [cp] = await tx<{ phone: string }[]>`SELECT phone FROM clients WHERE id = ${input.clientId}`;
      clientPhone = cp?.phone ?? null;
    }
    await tryTicketSms(tx, tenantId, clientPhone, `Ticket ${ticketNo}: ${input.subject} opened (${topic.name}).`, input.clientId);
  }
  if (sendAssigneeSms && input.assigneeId) {
    const [ap] = await tx<{ phone: string | null }[]>`SELECT phone FROM users WHERE id = ${input.assigneeId}`;
    await tryTicketSms(tx, tenantId, ap?.phone ?? null, `Assigned Ticket ${ticketNo} (${topic.name}): ${input.subject}`);
  }
  await appendActivity(tx, tenantId, {
    actorId,
    action: "ticket.created",
    entity: "ticket",
    entityId: t!.id,
    diff: { ticketNo, topicId: input.topicId, team: effectiveTeam, priority: prio, customerKind: custKind, isFiberCut: fiberCut, areaLocation: input.areaLocation ?? null },
  });

  // Item 4: Notify Merchant when the same client has >3 tickets in the last 30 days
  let frequentClientAlert = 0;
  if (input.clientId && recent.length >= 3) {
    const total30d = recent.length + 1;
    frequentClientAlert = total30d;
    const [cl] = await tx<{ code: string; name: string }[]>`SELECT code, name FROM clients WHERE id = ${input.clientId}`;
    const merchants = await tx<{ id: string }[]>`SELECT id FROM users WHERE tenant_id = ${tenantId} AND role = 'merchant' AND active = true`;
    const alertMsg = `Alert: Client ${cl?.name ?? input.clientId} (${cl?.code ?? ""}) has ${total30d} tickets in the last 30 days`;
    for (const m of merchants) {
      await tx`
        INSERT INTO employee_notifications (tenant_id, employee_id, actor_id, kind, amount_paisa, message)
        VALUES (${tenantId}, ${m.id}, ${actorId}, 'frequent_tickets', 0, ${alertMsg})`;
    }
    await appendActivity(tx, tenantId, {
      actorId,
      action: "ticket.repeat_client_alert",
      entity: "client",
      entityId: input.clientId,
      diff: { ticketNo, countLast30d: total30d },
    });
  }

  return { id: t!.id, ticketNo, recentTickets: recent, frequentClientAlert };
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
  const reopening = status === "open";
  const r = await tx<{ id: string; ticket_no: string; subject: string; client_id: string | null; applicant_phone: string | null }[]>`
    UPDATE tickets SET status = ${status},
      resolved_at = CASE WHEN ${resolving} THEN now() WHEN ${reopening} THEN NULL ELSE resolved_at END,
      closed_at = CASE WHEN ${closing} THEN now() WHEN ${reopening} THEN NULL ELSE closed_at END,
      closed_by = CASE WHEN ${closing} THEN ${actorId} WHEN ${reopening} THEN NULL ELSE closed_by END,
      resolution_note = CASE WHEN ${resolving} THEN ${comment ? comment.trim() : null} ELSE resolution_note END,
      close_comment = CASE WHEN ${closing} THEN ${comment ?? null} WHEN ${reopening} THEN NULL ELSE close_comment END,
      updated_by_id = COALESCE(${actorId}, updated_by_id),
      updated_by_name = COALESCE(${updName}, updated_by_name)
    WHERE id = ${ticketId} AND deleted_at IS NULL AND (${reopening} OR status <> 'closed')
    RETURNING id, ticket_no, subject, client_id, applicant_phone`;
  if (!r.length) throw new Error("ticket not found or already closed");
  const tk = r[0]!;
  if (resolving) {
    let clPhone = tk.applicant_phone;
    if (!clPhone && tk.client_id) {
      const [cp] = await tx<{ phone: string }[]>`SELECT phone FROM clients WHERE id = ${tk.client_id}`;
      clPhone = cp?.phone ?? null;
    }
    await tryTicketSms(tx, tenantId, clPhone, `Ticket ${tk.ticket_no} (${tk.subject}) solved: ${comment?.trim() ?? ""}`, tk.client_id);
  }
  await appendActivity(tx, tenantId, { actorId, action: reopening ? "ticket.reopened" : `ticket.${status}`, entity: "ticket", entityId: ticketId, diff: { note: comment ?? null } });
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
  const closed = await tx<{ id: string; ticket_no: string; client_id: string | null; applicant_phone: string | null }[]>`
    UPDATE tickets SET status = 'closed', closed_at = ${now}, close_comment = 'Auto-closed 3 days after resolution'
    WHERE status = 'resolved' AND resolved_at <= ${new Date(now.getTime() - 3 * 86_400_000)}
    RETURNING id, ticket_no, client_id, applicant_phone`;
  for (const row of closed) {
    let clPhone = row.applicant_phone;
    if (!clPhone && row.client_id) {
      const [cp] = await tx<{ phone: string }[]>`SELECT phone FROM clients WHERE id = ${row.client_id}`;
      clPhone = cp?.phone ?? null;
    }
    await tryTicketSms(tx, tenantId, clPhone, `Ticket ${row.ticket_no} has been automatically closed 3 days after resolution.`, row.client_id);
  }
  return { reminded, escalated, autoClosed: closed.length };
}

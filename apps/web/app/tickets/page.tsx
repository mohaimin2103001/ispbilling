"use client";
import { readyName } from "../../lib/readyNames";
import { useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { DateInput } from "../../components/DateInput";
import { PasswordInput } from "../../components/PasswordInput";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { activityText } from "../../lib/activityText";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import {
  formatDateTime,
  formatDisplayDate,
  formatMoney,
  formatNum,
  formatPriorityLabel,
  formatStatusLabel,
} from "../../lib/format";
import { t, tf, type Lang } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";
import { TableBox } from "../../components/TableBox";

interface Ticket {
  id: string;
  ticketNo: string;
  subject: string;
  status: string;
  priority?: "low" | "medium" | "high" | "very_high" | string;
  customerKind?: "home" | "corporate" | "reseller" | string;
  team?: string | null;
  ticketType: "client_problem" | "cable_team_work";
  ticketSource?: "staff" | "portal" | "phone_call" | "new_connection";
  openedByLabel?: string | null;
  updatedByName?: string | null;
  closedByName?: string | null;
  lastComment?: string | null;
  ageMinutes?: number;
  createdAt?: string;
  closedAt?: string | null;
  applicantName?: string | null;
  applicantPhone?: string | null;
  applicantAddress?: string | null;
  attachmentName?: string | null;
  isFiberCut?: boolean;
  handoffScheduleId?: string | null;
  areaLocation?: string | null;
  workDescription?: string | null;
  clientId?: string | null;
  clientName?: string | null;
  pppoeUsername?: string | null;
  clientOnline?: boolean | null;
  topicId?: string;
  topic: string;
  isNewConnection?: boolean;
  checklistSteps?: string[];
  checklistProgress?: boolean[];
  assigneeId?: string | null;
  assigneeName?: string | null;
  backupAssigneeId?: string | null;
  backupAssigneeName?: string | null;
  companionAssigneeIds?: string[];
  fiberMeters?: number | null;
  installMapLink?: string | null;
  onuMac?: string | null;
  homeRouterVendor?: string | null;
  resolutionNote?: string | null;
  slaDueAt: string;
  sla: { state: "ok" | "warning" | "breached"; remainingMs: number } | null;
}

interface Topic {
  id: string;
  name: string;
  team?: string;
  slaHours: number;
  checklistSteps?: string[];
  isNewConnection?: boolean;
}

interface TicketDetailPayload {
  ticket: Record<string, unknown>;
  clientCard: {
    id: string;
    code: string;
    name: string;
    phone: string;
    pppoeUsername: string;
    address: string | null;
    status: string;
    isOnline: boolean;
    duePaisa: string;
    advancePaisa: string;
    expiresOn: string | null;
    packageName: string;
    monthlyBillPaisa: string;
  } | null;
  messages: { id: string; authorId: string | null; authorName: string | null; kind: "reply" | "internal"; body: string; createdAt: string }[];
  activityLog: { id: string; action: string; diff: unknown; actorName: string | null; at: string }[];
}

interface ClientLookupPayload {
  client: NonNullable<TicketDetailPayload["clientCard"]> & { popName?: string | null; zoneName?: string | null; areaName?: string | null };
  recentPayments: { id: string; amountPaisa: string; method: string; receivedAt: string }[];
  recentTickets: { id: string; ticketNo: string; subject: string; status: string; createdAt: string }[];
}

const fmtRemaining = (ms: number, lang: Lang) => {
  const m = Math.abs(Math.round(ms / 60000));
  const h = Math.floor(m / 60);
  const minUnit = lang === "bn" ? "মি." : "m";
  return `${ms < 0 ? "-" : ""}${formatNum(h, lang)}${t(lang, "hoursUnit")} ${formatNum(m % 60, lang)}${minUnit}`;
};

const fmtAge = (mins: number | undefined, lang: Lang) => {
  const m = Math.max(0, Number(mins ?? 0));
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const rem = m % 60;
  if (d > 0) return lang === "bn" ? `${formatNum(d, lang)} দি ${formatNum(h, lang)} ঘ.` : `${d}d ${h}h`;
  if (h > 0) return lang === "bn" ? `${formatNum(h, lang)} ঘ. ${formatNum(rem, lang)} মি.` : `${h}h ${rem}m`;
  return lang === "bn" ? `${formatNum(rem, lang)} মি.` : `${rem}m`;
};

const PILL = { ok: "green", warning: "amber", breached: "red" } as const;
const PRIO_PILL: Record<string, string> = { low: "gray", medium: "blue", high: "amber", very_high: "red" };

export default function TicketsPage() {
  const { lang, me } = useAppShell();
  const canViewTickets = !me || me.role === "merchant" || me.role === "branch_manager" || me.permissions.includes("tickets.view");
  const canDeleteTicket = !me || me.role === "merchant" || me.role === "branch_manager" || me.permissions.includes("tickets.delete");

  const [status, setStatus] = useState("all");
  const [priorityFilter, setPriorityFilter] = useState("");
  const [customerKindFilter, setCustomerKindFilter] = useState("");
  const [topicFilter, setTopicFilter] = useState("");
  const [assigneeFilter, setAssigneeFilter] = useState("");
  const [searchQ, setSearchQ] = useState("");

  const [ticketType, setTicketType] = useState<"client_problem" | "cable_team_work">("client_problem");
  const [ticketSource, setTicketSource] = useState<"staff" | "phone_call" | "new_connection">("staff");
  const [customerKind, setCustomerKind] = useState<"home" | "corporate" | "reseller">("home");
  const [priority, setPriority] = useState<"low" | "medium" | "high" | "very_high">("medium");
  const [selectedTopicId, setSelectedTopicId] = useState("");
  const [teamOverride, setTeamOverride] = useState("");
  const [selectedClientId, setSelectedClientId] = useState("");
  const [clientLookup, setClientLookup] = useState<ClientLookupPayload | null>(null);

  const [applicantName, setApplicantName] = useState("");
  const [applicantPhone, setApplicantPhone] = useState("");
  const [applicantAddress, setApplicantAddress] = useState("");
  const [requestedPkgId, setRequestedPkgId] = useState("");
  const [dupMatches, setDupMatches] = useState<{ id: string; ticketNo: string; subject: string; status: string; applicantPhone: string | null }[]>([]);

  const [isFiberCut, setIsFiberCut] = useState(false);
  const [smsClient, setSmsClient] = useState(true);
  const [smsAssignee, setSmsAssignee] = useState(true);
  const [attachName, setAttachName] = useState<string | null>(null);
  const [attachDataUrl, setAttachDataUrl] = useState<string | null>(null);

  const [backupAssigneeId, setBackupAssigneeId] = useState("");
  const [companionIds, setCompanionIds] = useState<string[]>([]);
  const [createFiberMeters, setCreateFiberMeters] = useState("");
  const [createMapLink, setCreateMapLink] = useState("");
  const [showTechExtra, setShowTechExtra] = useState(false);
  const [createOnuMac, setCreateOnuMac] = useState("");
  const [createRouterVendor, setCreateRouterVendor] = useState("");

  // Topics & SLA manager modal (Merchant-editable)
  const [topicModalOpen, setTopicModalOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [editTopicId, setEditTopicId] = useState<string | null>(null);
  const [newTopicName, setNewTopicName] = useState("");
  const [newTopicTeam, setNewTopicTeam] = useState<string>("support");
  const [newTopicSla, setNewTopicSla] = useState("24");
  const [newTopicSteps, setNewTopicSteps] = useState("");
  const [newTopicIsConn, setNewTopicIsConn] = useState(false);

  // Resolution / Close mandatory comment modal
  const [solveTarget, setSolveTarget] = useState<{ tk: Ticket; nextStatus: "resolved" | "closed" } | null>(null);
  const [solveNote, setSolveNote] = useState("");

  // Detail Modal (client card + chat thread + internal note + activity log)
  const [detailTk, setDetailTk] = useState<Ticket | null>(null);
  const [detailFull, setDetailFull] = useState<TicketDetailPayload | null>(null);
  const [detailSubject, setDetailSubject] = useState("");
  const [detailAssigneeId, setDetailAssigneeId] = useState("");
  const [detailBackupId, setDetailBackupId] = useState("");
  const [detailCompanions, setDetailCompanions] = useState<string[]>([]);
  const [detailProgress, setDetailProgress] = useState<boolean[]>([]);
  const [detailFiber, setDetailFiber] = useState("");
  const [detailMap, setDetailMap] = useState("");
  const [detailOnuMac, setDetailOnuMac] = useState("");
  const [detailVendor, setDetailVendor] = useState("");
  const [detailExtraOpen, setDetailExtraOpen] = useState(false);
  const [detailSaving, setDetailSaving] = useState(false);
  const [msgKind, setMsgKind] = useState<"reply" | "internal">("reply");
  const [msgBody, setMsgBody] = useState("");

  // Assign to Field modal
  const [fieldTarget, setFieldTarget] = useState<Ticket | null>(null);
  const [fieldTechId, setFieldTechId] = useState("");
  const [fieldDate, setFieldDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [fieldStart, setFieldStart] = useState("10:00");
  const [fieldEnd, setFieldEnd] = useState("12:00");
  const [fieldJobKind, setFieldJobKind] = useState<"new_connection" | "fiber_maintenance" | "fiber_cut" | "shifting" | "other">("fiber_cut");
  const [fieldMeters, setFieldMeters] = useState("0");
  const [fieldReturned, setFieldReturned] = useState("0");

  // Create Client from New Connection ticket modal
  const [createClientTk, setCreateClientTk] = useState<Ticket | null>(null);
  const [ccPppoeUser, setCcPppoeUser] = useState("");
  const [ccPppoePass, setCcPppoePass] = useState("");
  const [ccPkgId, setCcPkgId] = useState("");
  const [ccRouterId, setCcRouterId] = useState("");
  const [ccConnected, setCcConnected] = useState(() => new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10));
  const [ccExpireDate, setCcExpireDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 30);
    return d.toISOString().slice(0, 10);
  });

  const qs = new URLSearchParams();
  if (status !== "all") qs.set("status", status);
  if (priorityFilter) qs.set("priority", priorityFilter);
  if (customerKindFilter) qs.set("customerKind", customerKindFilter);
  if (topicFilter) qs.set("topicId", topicFilter);
  if (assigneeFilter) qs.set("assigneeId", assigneeFilter);
  if (searchQ.trim()) qs.set("q", searchQ.trim());
  const query = qs.toString() ? `?${qs}` : "";

  const { data, error, reload } = useApi<{
    solvedCount?: number;
    pendingCount?: number;
    summary?: { open: number; inProgress: number; resolved: number; closed: number; breached: number };
    items: Ticket[];
  }>(canViewTickets ? `/v1/merchant/tickets${query}` : null);
  const topics = useApi<{ items: Topic[] }>(canViewTickets ? "/v1/merchant/tickets/topics" : null);
  const staff = useApi<{ items: { id: string; name: string; role: string }[] }>(canViewTickets ? "/v1/merchant/employees" : null);
  const pkgs = useApi<{ items: { id: string; name: string; pricePaisa: string }[] }>(canViewTickets ? "/v1/merchant/packages" : null);
  const routers = useApi<{ items: { id: string; name: string }[] }>(canViewTickets ? "/v1/merchant/routers" : null);

  const chosenTopic = (topics.data?.items ?? []).find((tp) => tp.id === selectedTopicId);
  const isNewConnFlow = ticketSource === "new_connection" || Boolean(chosenTopic?.isNewConnection);

  const [q, setQ] = useState("");
  const [preClient, setPreClient] = useState<{ id: string; code: string; name: string } | null>(null);
  const found = useApi<{ items: { id: string; code: string; name: string; pppoeUsername?: string }[] }>(
    canViewTickets && q.length >= 2 ? `/v1/merchant/clients?q=${encodeURIComponent(q)}` : null,
  );
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const p = new URLSearchParams(window.location.search);
    const cid = p.get("clientId");
    const cname = p.get("clientName");
    const pppoe = p.get("pppoe");
    if (cid) {
      setPreClient({ id: cid, code: pppoe ?? "", name: cname ?? cid.slice(0, 8) });
      setSelectedClientId(cid);
      if (pppoe || cname) setQ(pppoe ?? cname ?? "");
      void loadClientCardInfo(cid);
      setCreateOpen(true);
    }
  }, []);

  useEffect(() => {
    if (chosenTopic) {
      setTeamOverride(chosenTopic.team ?? "support");
      if (/fiber/i.test(chosenTopic.name) && /cut/i.test(chosenTopic.name)) {
        setIsFiberCut(true);
        setSmsClient(false);
      }
    }
  }, [chosenTopic]);

  async function loadClientCardInfo(cid: string) {
    if (!cid) return;
    try {
      const r = await api<ClientLookupPayload>(`/v1/merchant/tickets/client-lookup?clientId=${encodeURIComponent(cid)}`);
      setClientLookup(r);
      if (r.client?.pppoeUsername) {
        setQ((prev) => prev.trim() ? prev : r.client.pppoeUsername);
      }
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${errText(lang, ex)}`);
    }
  }

  async function checkApplicantDup(phone: string) {
    setApplicantPhone(phone);
    const norm = phone.replace(/\D/g, "");
    if (norm.length < 6) {
      setDupMatches([]);
      return;
    }
    try {
      const r = await api<{ items: typeof dupMatches }>(`/v1/merchant/tickets/check-applicant-phone?phone=${encodeURIComponent(phone)}`);
      setDupMatches(r.items ?? []);
    } catch {
      setDupMatches([]);
    }
  }

  function handleFileAttach(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) {
      setAttachName(null);
      setAttachDataUrl(null);
      return;
    }
    setAttachName(file.name);
    const reader = new FileReader();
    reader.onload = () => setAttachDataUrl(typeof reader.result === "string" ? reader.result : null);
    reader.readAsDataURL(file);
  }

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const topicVal = selectedTopicId || (f.get("topicId") as string);
    try {
      const payload =
        ticketType === "client_problem"
          ? {
              ticketType: "client_problem",
              ticketSource: isNewConnFlow ? "new_connection" : ticketSource,
              customerKind,
              priority,
              team: teamOverride || chosenTopic?.team || undefined,
              ...(isNewConnFlow
                ? {
                    applicantName: applicantName.trim() || undefined,
                    applicantPhone: applicantPhone.trim() || undefined,
                    applicantAddress: applicantAddress.trim() || undefined,
                    requestedPackageId: requestedPkgId || undefined,
                  }
                : { clientId: selectedClientId || (f.get("clientId") as string) }),
              topicId: topicVal,
              subject: f.get("subject"),
              body: f.get("body") || undefined,
              assigneeId: f.get("assigneeId") || undefined,
              isFiberCut,
              smsClient: isFiberCut ? false : smsClient,
              smsAssignee,
              ...(attachName ? { attachmentName: attachName, attachmentDataUrl: attachDataUrl } : {}),
              ...(backupAssigneeId ? { backupAssigneeId } : {}),
              ...(companionIds.length > 0 ? { companionAssigneeIds: companionIds } : {}),
              ...(isNewConnFlow && createFiberMeters ? { fiberMeters: Number(createFiberMeters) } : {}),
              ...(isNewConnFlow && createMapLink.trim() ? { installMapLink: createMapLink.trim() } : {}),
              ...(!isNewConnFlow && createOnuMac.trim() ? { onuMac: createOnuMac.trim() } : {}),
              ...(!isNewConnFlow && createRouterVendor.trim() ? { homeRouterVendor: createRouterVendor.trim() } : {}),
            }
          : {
              ticketType: "cable_team_work",
              ticketSource,
              customerKind,
              priority,
              team: teamOverride || chosenTopic?.team || undefined,
              areaLocation: f.get("areaLocation"),
              workDescription: f.get("workDescription"),
              topicId: topicVal,
              subject: f.get("subject"),
              assigneeId: f.get("assigneeId") || undefined,
              isFiberCut,
              smsClient: isFiberCut ? false : smsClient,
              smsAssignee,
              ...(attachName ? { attachmentName: attachName, attachmentDataUrl: attachDataUrl } : {}),
              ...(backupAssigneeId ? { backupAssigneeId } : {}),
              ...(companionIds.length > 0 ? { companionAssigneeIds: companionIds } : {}),
            };
      const r = await api<{ ticketNo: string; recentTickets: unknown[]; frequentClientAlert?: number }>("/v1/merchant/tickets", {
        method: "POST",
        json: payload,
      });
      const freqNote = r.frequentClientAlert && r.frequentClientAlert > 3 ? ` · ${t(lang, "frequentTicketNotice")} (${formatNum(r.frequentClientAlert, lang)})` : "";
      setMsg(`${r.ticketNo} ${t(lang, "ticketCreatedMsg")}${r.recentTickets.length ? ` · ${t(lang, "recentTicketsMsg")} ${formatNum(r.recentTickets.length, lang)}` : ""}${freqNote}`);
      setCreateOpen(false);
      form.reset();
      setBackupAssigneeId("");
      setCompanionIds([]);
      setCreateFiberMeters("");
      setCreateMapLink("");
      setCreateOnuMac("");
      setCreateRouterVendor("");
      setApplicantName("");
      setApplicantPhone("");
      setApplicantAddress("");
      setDupMatches([]);
      setAttachName(null);
      setAttachDataUrl(null);
      setClientLookup(null);
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${errText(lang, ex)}`);
    }
  }

  async function changeStatus(tk: Ticket, nextStatus: string) {
    if (nextStatus === "resolved" || nextStatus === "closed") {
      setSolveNote(tk.resolutionNote ?? "");
      setSolveTarget({ tk, nextStatus });
      return;
    }
    try {
      await api(`/v1/merchant/tickets/${tk.id}/status`, { method: "POST", json: { status: nextStatus } });
      reload();
      if (detailTk?.id === tk.id) void openDetailDrawer({ ...tk, status: nextStatus });
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${errText(lang, ex)}`);
    }
  }

  async function submitSolveNote(e: FormEvent) {
    e.preventDefault();
    if (!solveTarget || !solveNote.trim()) return;
    try {
      await api(`/v1/merchant/tickets/${solveTarget.tk.id}/status`, {
        method: "POST",
        json: { status: solveTarget.nextStatus, comment: solveNote.trim() },
      });
      setSolveTarget(null);
      setSolveNote("");
      setDetailTk(null);
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${errText(lang, ex)}`);
    }
  }

  async function openDetailDrawer(tk: Ticket) {
    setDetailTk(tk);
    setDetailSubject(tk.subject);
    setDetailAssigneeId(tk.assigneeId ?? "");
    setDetailBackupId(tk.backupAssigneeId ?? "");
    setDetailCompanions(tk.companionAssigneeIds ?? []);
    const steps = tk.checklistSteps ?? [];
    const curProg = tk.checklistProgress ?? [];
    setDetailProgress(steps.map((_, i) => Boolean(curProg[i])));
    setDetailFiber(tk.fiberMeters != null ? String(tk.fiberMeters) : "");
    setDetailMap(tk.installMapLink ?? "");
    setDetailOnuMac(tk.onuMac ?? "");
    setDetailVendor(tk.homeRouterVendor ?? "");
    setDetailExtraOpen(Boolean(tk.onuMac || tk.homeRouterVendor));
    setDetailFull(null);
    try {
      const full = await api<TicketDetailPayload>(`/v1/merchant/tickets/${tk.id}`);
      setDetailFull(full);
    } catch {
      /* optional enrichment */
    }
  }

  async function sendThreadMessage(e: FormEvent) {
    e.preventDefault();
    if (!detailTk || !msgBody.trim()) return;
    try {
      await api(`/v1/merchant/tickets/${detailTk.id}/messages`, {
        method: "POST",
        json: { kind: msgKind, body: msgBody.trim() },
      });
      setMsgBody("");
      const full = await api<TicketDetailPayload>(`/v1/merchant/tickets/${detailTk.id}`);
      setDetailFull(full);
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${errText(lang, ex)}`);
    }
  }

  async function saveDetailDrawer(e: FormEvent) {
    e.preventDefault();
    if (!detailTk) return;
    setDetailSaving(true);
    try {
      await api(`/v1/merchant/tickets/${detailTk.id}`, {
        method: "PATCH",
        json: {
          subject: detailSubject.trim(),
          assigneeId: detailAssigneeId || null,
          backupAssigneeId: detailBackupId || null,
          companionAssigneeIds: detailCompanions,
          checklistProgress: detailProgress,
          ...(detailTk.isNewConnection
            ? {
                fiberMeters: detailFiber !== "" ? Number(detailFiber) : null,
                installMapLink: detailMap.trim() || null,
              }
            : {
                onuMac: detailOnuMac.trim() || null,
                homeRouterVendor: detailVendor.trim() || null,
              }),
        },
      });
      setMsg(`${detailTk.ticketNo}: ${t(lang, "savedMsg")}`);
      setDetailTk(null);
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${errText(lang, ex)}`);
    } finally {
      setDetailSaving(false);
    }
  }

  async function submitTopicForm(e: FormEvent) {
    e.preventDefault();
    if (!newTopicName.trim()) return;
    const steps = newTopicSteps.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    try {
      if (editTopicId) {
        await api(`/v1/merchant/tickets/topics/${editTopicId}`, {
          method: "PATCH",
          json: {
            name: newTopicName.trim(),
            team: newTopicTeam,
            slaHours: Math.max(1, Number(newTopicSla) || 24),
            checklistSteps: steps,
            isNewConnection: newTopicIsConn,
          },
        });
      } else {
        await api("/v1/merchant/tickets/topics", {
          method: "POST",
          json: {
            name: newTopicName.trim(),
            team: newTopicTeam,
            slaHours: Math.max(1, Number(newTopicSla) || 24),
            checklistSteps: steps,
            isNewConnection: newTopicIsConn,
          },
        });
      }
      setEditTopicId(null);
      setNewTopicName("");
      setNewTopicSteps("");
      setNewTopicIsConn(false);
      topics.reload();
      setMsg(t(lang, "savedMsg"));
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${errText(lang, ex)}`);
    }
  }

  async function submitAssignField(e: FormEvent) {
    e.preventDefault();
    if (!fieldTarget || !fieldTechId) return;
    try {
      await api(`/v1/merchant/tickets/${fieldTarget.id}/assign-field`, {
        method: "POST",
        json: {
          technicianId: fieldTechId,
          scheduledDate: fieldDate,
          slotStart: fieldStart,
          slotEnd: fieldEnd,
          jobKind: fieldJobKind,
          fiberMetersTaken: Math.max(0, Number(fieldMeters) || 0),
          fiberMetersReturned: Math.max(0, Number(fieldReturned) || 0),
        },
      });
      setMsg(`${fieldTarget.ticketNo}: ${t(lang, "savedMsg")}`);
      setFieldTarget(null);
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${errText(lang, ex)}`);
    }
  }

  async function submitCreateClientFromTicket(e: FormEvent) {
    e.preventDefault();
    if (!createClientTk || !ccPkgId) return;
    try {
      await api(`/v1/merchant/tickets/${createClientTk.id}/create-client`, {
        method: "POST",
        json: {
          pppoeUsername: ccPppoeUser.trim(),
          pppoePassword: ccPppoePass,
          packageId: ccPkgId,
          ...(ccRouterId ? { routerId: ccRouterId } : {}),
          expireDate: ccExpireDate,
          connectionDate: ccConnected,
        },
      });
      setMsg(`${createClientTk.ticketNo}: ${t(lang, "savedMsg")}`);
      setCreateClientTk(null);
      setCcPppoeUser("");
      setCcPppoePass("");
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${errText(lang, ex)}`);
    }
  }

  async function deleteTicket(tk: Ticket) {
    if (!window.confirm(`${tk.ticketNo}: ${t(lang, "confirmDeleteTicket")}`)) return;
    try {
      await api(`/v1/merchant/tickets/${tk.id}`, { method: "DELETE" });
      setMsg(`${tk.ticketNo}: ${t(lang, "deletedMsg")}`);
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${errText(lang, ex)}`);
    }
  }

  if (!canViewTickets) {
    return (
      <Shell>
        <div className="banner danger" style={{ marginTop: 16 }}>{t(lang, "noTicketAccessBanner")}</div>
      </Shell>
    );
  }

  const clientOptions = found.data?.items?.length ? found.data.items : preClient ? [preClient] : [];
  const activeClientId = selectedClientId || clientOptions[0]?.id || "";
  const sum = data?.summary ?? { open: 0, inProgress: 0, resolved: 0, closed: 0, breached: 0 };

  return (
    <Shell>
      {/* Summary tiles */}
      <div className="stats" style={{ marginBottom: 14 }}>
        <div className="stat"><div className="k">{formatStatusLabel("open", lang)}</div><div className="v">{formatNum(sum.open, lang)}</div></div>
        <div className="stat"><div className="k">{formatStatusLabel("in_progress", lang)}</div><div className="v" style={{ color: "var(--amber)" }}>{formatNum(sum.inProgress, lang)}</div></div>
        <div className="stat"><div className="k">{formatStatusLabel("resolved", lang)}</div><div className="v" style={{ color: "var(--green-600)" }}>{formatNum(sum.resolved, lang)}</div></div>
        <div className="stat"><div className="k">{formatStatusLabel("closed", lang)}</div><div className="v">{formatNum(sum.closed, lang)}</div></div>
        <div className="stat"><div className="k">{t(lang, "breachedTicketsLabel")}</div><div className="v" style={{ color: "var(--red)" }}>{formatNum(sum.breached, lang)}</div></div>
      </div>

      {/* Action Bar: + New Ticket (modal) & Topic/SLA Settings */}
      <div className="toolbar" style={{ marginBottom: 14, justifyContent: "space-between", alignItems: "center" }}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="sc-btn primary" onClick={() => setCreateOpen(true)}>
            + {t(lang, "newTicketTitle")}
          </button>
          <button type="button" className="sc-btn" onClick={() => setTopicModalOpen(true)}>
            {t(lang, "ticketTopicsManageBtn")}
          </button>
        </div>
        {(me?.role === "merchant" || me?.permissions.includes("tickets.manage")) && <SectionTrash section="tickets" lang={lang} onRestored={reload} />}
      </div>

      {/* Create Ticket Modal / Drawer (5.4: never sits open in the middle of page) */}
      {createOpen && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(680px, 96vw)", maxHeight: "90vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <form className="form" style={{ maxWidth: "100%", width: "100%" }} onSubmit={create}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <h3 style={{ margin: 0 }}>{t(lang, "newTicketTitle")}</h3>
                <button type="button" className="sc-btn" onClick={() => setCreateOpen(false)} aria-label={t(lang, "cancel")}>×</button>
              </div>

              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <button type="button" className={`sc-btn ${ticketType === "client_problem" ? "primary" : ""}`} onClick={() => setTicketType("client_problem")}>
                  {t(lang, "clientProblemType")}
                </button>
                <button type="button" className={`sc-btn ${ticketType === "cable_team_work" ? "primary" : ""}`} onClick={() => setTicketType("cable_team_work")}>
                  {t(lang, "cableTeamWorkType")}
                </button>
                <label style={{ marginLeft: "auto", display: "inline-flex", flexDirection: "row", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                  <span>{t(lang, "ticketChannelLabel")}:</span>
                  <select value={ticketSource} onChange={(e) => setTicketSource(e.target.value as "staff" | "phone_call" | "new_connection")}>
                    <option value="staff">{t(lang, "ticketSourceStaff")}</option>
                    <option value="phone_call">{t(lang, "ticketSourcePhone")}</option>
                    <option value="new_connection">{t(lang, "ticketSourceNewConn")}</option>
                  </select>
                </label>
              </div>

        <div className="wiz-grid">
          <label>{t(lang, "customerKindLabel")}
            <select value={customerKind} onChange={(e) => setCustomerKind(e.target.value as "home" | "corporate" | "reseller")}>
              <option value="home">{t(lang, "customerKindHome")}</option>
              <option value="corporate">{t(lang, "customerKindCorporate")}</option>
              <option value="reseller">{t(lang, "customerKindReseller")}</option>
            </select>
          </label>
          <label>{t(lang, "ticketPriorityLabel")}
            <select value={priority} onChange={(e) => setPriority(e.target.value as "low" | "medium" | "high" | "very_high")}>
              <option value="low">{formatPriorityLabel("low", lang)}</option>
              <option value="medium">{formatPriorityLabel("medium", lang)}</option>
              <option value="high">{formatPriorityLabel("high", lang)}</option>
              <option value="very_high">{formatPriorityLabel("very_high", lang)}</option>
            </select>
          </label>
        </div>

        {ticketType === "client_problem" && !isNewConnFlow && (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "minmax(180px, 1fr) minmax(200px, 1fr) auto", gap: 10, alignItems: "end" }}>
              <label className="wiz-field">
                <span>{t(lang, "clientSearchPlaceholder")}</span>
                <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t(lang, "clientSearchPlaceholder")} />
              </label>
              <label className="wiz-field">
                <span>{t(lang, "selectClientLabel")} *</span>
                <select name="clientId" required value={activeClientId} onChange={(e) => setSelectedClientId(e.target.value)}>
                  {clientOptions.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
                </select>
              </label>
              <button type="button" className="sc-btn" disabled={!activeClientId} onClick={() => void loadClientCardInfo(activeClientId)}>
                {t(lang, "loadClientInfoBtn")}
              </button>
            </div>

            {clientLookup && (
              <div style={{ border: "1px solid var(--line)", borderRadius: 8, padding: 10, background: "var(--surface2)", fontSize: 12.5 }}>
                <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                  <strong>{clientLookup.client.name} ({clientLookup.client.pppoeUsername}) · {formatNum(clientLookup.client.phone, lang)}</strong>
                  <span>{clientLookup.client.packageName} · {t(lang, "dueBucketLabel")}: {formatMoney(clientLookup.client.duePaisa, lang)} · {t(lang, "advanceBucketLabel")}: {formatMoney(clientLookup.client.advancePaisa, lang)}</span>
                </div>
                <div style={{ color: "var(--muted)", marginTop: 4 }}>
                  {t(lang, "recent30DaysHistory")}: {tf(lang, "lg_payTickets", { p: formatNum(clientLookup.recentPayments.length, lang), k: formatNum(clientLookup.recentTickets.length, lang) })}
                </div>
              </div>
            )}
          </>
        )}

        {ticketType === "client_problem" && isNewConnFlow && (
          <div style={{ display: "grid", gap: 8 }}>
            <div className="wiz-grid">
              <label>{t(lang, "applicantNameLabel")} *
                <input required value={applicantName} onChange={(e) => setApplicantName(e.target.value)} />
              </label>
              <label>{t(lang, "applicantPhoneLabel")} *
                <input required value={applicantPhone} onChange={(e) => void checkApplicantDup(e.target.value)} placeholder="017..." />
              </label>
            </div>
            {dupMatches.length > 0 && (
              <div className="banner danger" style={{ fontSize: 12.5 }}>
                {t(lang, "duplicateMobileWarn")} {dupMatches.map((d) => `${d.ticketNo} (${d.subject})`).join(", ")}
              </div>
            )}
            <div className="wiz-grid">
              <label>{t(lang, "applicantAddressLabel")}
                <input value={applicantAddress} onChange={(e) => setApplicantAddress(e.target.value)} />
              </label>
              <label>{t(lang, "packageLabel")}
                <select value={requestedPkgId} onChange={(e) => setRequestedPkgId(e.target.value)}>
                  <option value="">{t(lang, "selectShort")}</option>
                  {(pkgs.data?.items ?? []).map((pk) => <option key={pk.id} value={pk.id}>{pk.name}</option>)}
                </select>
              </label>
            </div>
          </div>
        )}

        {ticketType === "cable_team_work" && (
          <>
            <label>{t(lang, "areaLocationLabel")} *<input name="areaLocation" required placeholder={t(lang, "cableAreaPlaceholder")} /></label>
            <label>{t(lang, "workDescLabel")} *<textarea name="workDescription" required rows={2} placeholder={t(lang, "cableWorkDescPlaceholder")} /></label>
          </>
        )}

        <div className="wiz-grid">
          <label>{t(lang, "topicLabel")} *
            <select name="topicId" required value={selectedTopicId} onChange={(e) => setSelectedTopicId(e.target.value)}>
              <option value="">{t(lang, "selectShort")}</option>
              {(topics.data?.items ?? []).map((tp) => (
                <option key={tp.id} value={tp.id}>{readyName(tp.name, lang)} · {formatNum(tp.slaHours, lang)}{t(lang, "hoursUnit")}</option>
              ))}
            </select>
          </label>
          <label>{t(lang, "teamLabel")} / SLA
            <input
              value={teamOverride || chosenTopic?.team || ""}
              onChange={(e) => setTeamOverride(e.target.value)}
              placeholder={chosenTopic ? `${chosenTopic.team} (${chosenTopic.slaHours}h)` : "support"}
            />
          </label>
          <label>{t(lang, "assignedToLabel")}
            <select name="assigneeId">
              <option value="">{t(lang, "unassignedOpt")}</option>
              {(staff.data?.items ?? []).map((s) => <option key={s.id} value={s.id}>{s.name} ({s.role})</option>)}
            </select>
          </label>
        </div>

        {(ticketSource === "phone_call" || backupAssigneeId) && (
          <div style={{ border: "1px solid var(--line)", borderRadius: 8, padding: 10, display: "grid", gap: 8 }}>
            <label>{t(lang, "backupAssigneeLabel")}
              <select value={backupAssigneeId} onChange={(e) => setBackupAssigneeId(e.target.value)}>
                <option value="">{t(lang, "unassignedOpt")}</option>
                {(staff.data?.items ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {(staff.data?.items ?? []).map((s) => (
                <label key={s.id} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}>
                  <input type="checkbox" checked={companionIds.includes(s.id)} onChange={(e) => setCompanionIds((prev) => (e.target.checked ? [...prev, s.id] : prev.filter((x) => x !== s.id)))} style={{ width: "auto" }} />
                  {s.name}
                </label>
              ))}
            </div>
          </div>
        )}

        {ticketType === "client_problem" && isNewConnFlow && (
          <div className="wiz-grid">
            <label>{t(lang, "fiberMetersLabel")}<input type="number" min={0} value={createFiberMeters} onChange={(e) => setCreateFiberMeters(e.target.value)} /></label>
            <label>{t(lang, "installMapLinkLabel")}<input value={createMapLink} onChange={(e) => setCreateMapLink(e.target.value)} placeholder="https://maps.google.com/..." /></label>
          </div>
        )}

        {ticketType === "client_problem" && !isNewConnFlow && (
          <div>
            <button type="button" className="sc-btn" onClick={() => setShowTechExtra((v) => !v)}>
              {showTechExtra ? "▾" : "▸"} {t(lang, "onuMacLabel")} & {t(lang, "homeRouterVendorLabel")}
            </button>
            {showTechExtra && (
              <div className="wiz-grid" style={{ marginTop: 8 }}>
                <label>{t(lang, "onuMacLabel")}<input value={createOnuMac} onChange={(e) => setCreateOnuMac(e.target.value)} placeholder="AA:BB:CC:11:22:33" /></label>
                <label>{t(lang, "homeRouterVendorLabel")}<input value={createRouterVendor} onChange={(e) => setCreateRouterVendor(e.target.value)} placeholder="TP-Link / Tenda" /></label>
              </div>
            )}
          </div>
        )}

        <div className="wiz-grid">
          <label>{t(lang, "subjectLabel")} *<input name="subject" minLength={3} required /></label>
          <label>{t(lang, "attachFileLabel")}<input type="file" onChange={handleFileAttach} /></label>
        </div>
        {ticketType === "client_problem" && <label>{t(lang, "descriptionLabel")}<textarea name="body" rows={2} /></label>}

        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center" }}>
          <label style={{ display: "inline-flex", flexDirection: "row", alignItems: "center", gap: 6, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={isFiberCut}
              onChange={(e) => {
                setIsFiberCut(e.target.checked);
                if (e.target.checked) setSmsClient(false);
              }}
              style={{ width: "auto" }}
            />
            <span>{t(lang, "isFiberCutLabel")}</span>
          </label>
          <label style={{ display: "inline-flex", flexDirection: "row", alignItems: "center", gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={isFiberCut ? false : smsClient} disabled={isFiberCut} onChange={(e) => setSmsClient(e.target.checked)} style={{ width: "auto" }} />
            <span>{t(lang, "smsClientLabel")}</span>
          </label>
          <label style={{ display: "inline-flex", flexDirection: "row", alignItems: "center", gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={smsAssignee} onChange={(e) => setSmsAssignee(e.target.checked)} style={{ width: "auto" }} />
            <span>{t(lang, "smsAssigneeLabel")}</span>
          </label>
        </div>

        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button type="button" className="sc-btn" onClick={() => setCreateOpen(false)}>{t(lang, "cancel")}</button>
          <button className="sc-btn primary" type="submit">{t(lang, "createBtn")}</button>
        </div>
            </form>
          </div>
        </div>
      )}

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {error && <div className="error" style={{ marginBottom: 12 }}>{error}</div>}

      {/* Filter bar */}
      <div className="toolbar" style={{ alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        {[
          { k: "all", label: t(lang, "allStatus") },
          { k: "open", label: formatStatusLabel("open", lang) },
          { k: "in_progress", label: formatStatusLabel("in_progress", lang) },
          { k: "resolved", label: formatStatusLabel("resolved", lang) },
          { k: "closed", label: formatStatusLabel("closed", lang) },
        ].map((p) => (
          <button key={p.k} type="button" className={`sc-btn ${status === p.k ? "primary" : ""}`} onClick={() => setStatus(p.k)}>
            {p.label}
          </button>
        ))}

        <input type="search" value={searchQ} onChange={(e) => setSearchQ(e.target.value)} placeholder={t(lang, "clientSearchPlaceholder")} style={{ minWidth: 160 }} />
        <select value={priorityFilter} onChange={(e) => setPriorityFilter(e.target.value)}>
          <option value="">{t(lang, "ticketPriorityLabel")}: {t(lang, "allStatus")}</option>
          <option value="low">{formatPriorityLabel("low", lang)}</option>
          <option value="medium">{formatPriorityLabel("medium", lang)}</option>
          <option value="high">{formatPriorityLabel("high", lang)}</option>
          <option value="very_high">{formatPriorityLabel("very_high", lang)}</option>
        </select>
        <select value={customerKindFilter} onChange={(e) => setCustomerKindFilter(e.target.value)}>
          <option value="">{t(lang, "customerKindLabel")}: {t(lang, "allStatus")}</option>
          <option value="home">{t(lang, "customerKindHome")}</option>
          <option value="corporate">{t(lang, "customerKindCorporate")}</option>
          <option value="reseller">{t(lang, "customerKindReseller")}</option>
        </select>
        <select value={topicFilter} onChange={(e) => setTopicFilter(e.target.value)}>
          <option value="">{t(lang, "topicLabel")}: {t(lang, "allStatus")}</option>
          {(topics.data?.items ?? []).map((tp) => <option key={tp.id} value={tp.id}>{readyName(tp.name, lang)}</option>)}
        </select>
        <select value={assigneeFilter} onChange={(e) => setAssigneeFilter(e.target.value)}>
          <option value="">{t(lang, "assignedToLabel")}: {t(lang, "allStatus")}</option>
          {(staff.data?.items ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </div>

      {/* Ticket List Table */}
      <TableBox>
        <table>
          <thead>
            <tr>
              <th>{t(lang, "noCol")}</th>
              <th>{t(lang, "ticketPriorityLabel")}</th>
              <th>{t(lang, "clientLocationCol")}</th>
              <th>{t(lang, "topicLabel")} / {t(lang, "teamLabel")}</th>
              <th>{t(lang, "subjectLabel")} / {t(lang, "lastCommentCol")}</th>
              <th>{t(lang, "assignedToLabel")}</th>
              <th>{t(lang, "ageCol")} / {t(lang, "slaCol")}</th>
              <th>{t(lang, "openedClosedCol")}</th>
              <th>{t(lang, "statusCol")}</th>
              <th>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {(data?.items ?? []).map((tk) => (
              <tr key={tk.id}>
                <td>
                  <strong>{tk.ticketNo}</strong>
                  <div style={{ fontSize: 11, color: "var(--muted)" }}>
                    {tk.customerKind ? t(lang, tk.customerKind === "corporate" ? "customerKindCorporate" : tk.customerKind === "reseller" ? "customerKindReseller" : "customerKindHome") : ""}
                  </div>
                </td>
                <td>
                  <span className={`pill ${PRIO_PILL[tk.priority ?? "medium"] ?? "gray"}`}>{formatPriorityLabel(tk.priority ?? "medium", lang)}</span>
                </td>
                <td>
                  {tk.ticketType === "cable_team_work" ? (
                    <span>{tk.areaLocation ?? "—"}</span>
                  ) : tk.clientName ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <ClientStatusDot online={tk.clientOnline} lang={lang} />
                      <span>{tk.clientName} {tk.pppoeUsername ? `(${tk.pppoeUsername})` : ""}</span>
                    </span>
                  ) : (
                    <span>{tk.applicantName ?? "—"} {tk.applicantPhone ? `(${formatNum(tk.applicantPhone, lang)})` : ""}</span>
                  )}
                </td>
                <td>
                  <div>{readyName(tk.topic, lang)}</div>
                  {tk.team && <div style={{ fontSize: 11, color: "var(--muted)" }}>{tk.team}</div>}
                </td>
                <td>
                  <div><strong>{tk.subject}</strong>{tk.attachmentName ? ` ${tk.attachmentName}` : ""}</div>
                  {tk.lastComment && <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{tk.lastComment.slice(0, 70)}</div>}
                  {tk.resolutionNote && <div style={{ fontSize: 11, color: "var(--green-600)" }}>✓ {tk.resolutionNote}</div>}
                </td>
                <td>
                  <div>{tk.assigneeName ?? "—"}</div>
                  {tk.backupAssigneeName && <div style={{ fontSize: 11, color: "var(--muted)" }}>{t(lang, "backupAssigneeLabel")}: {tk.backupAssigneeName}</div>}
                </td>
                <td>
                  <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{fmtAge(tk.ageMinutes, lang)}</div>
                  {tk.sla ? <span className={`pill ${PILL[tk.sla.state]}`}>{fmtRemaining(tk.sla.remainingMs, lang)}</span> : "—"}
                </td>
                <td style={{ fontSize: 11.5 }}>
                  <div>{tk.openedByLabel ?? tk.ticketSource ?? "Staff"} · {formatDateTime(tk.createdAt, lang)}</div>
                  {tk.closedByName && <div style={{ color: "var(--muted)" }}>✓ {tk.closedByName} ({formatDateTime(tk.closedAt, lang)})</div>}
                </td>
                <td>
                  <select
                    value={tk.status}
                    disabled={tk.status === "closed"}
                    onChange={(e) => void changeStatus(tk, e.target.value)}
                    style={{ minHeight: 30, padding: "2px 6px", fontSize: 12 }}
                  >
                    <option value="open">{formatStatusLabel("open", lang)}</option>
                    <option value="pending">{t(lang, "pendingStatus")}</option>
                    <option value="in_progress">{formatStatusLabel("in_progress", lang)}</option>
                    <option value="resolved">{formatStatusLabel("resolved", lang)}</option>
                    <option value="closed">{formatStatusLabel("closed", lang)}</option>
                  </select>
                </td>
                <td>
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                    <button type="button" className="sc-btn" onClick={() => void openDetailDrawer(tk)}>{t(lang, "editBtn")}</button>
                    <button type="button" className="sc-btn" onClick={() => {
                      setFieldTarget(tk);
                      setFieldMeters("0");
                      setFieldReturned("0");
                      setFieldJobKind(tk.isFiberCut ? "fiber_cut" : tk.isNewConnection ? "new_connection" : "fiber_maintenance");
                      if (staff.data?.items?.[0]) setFieldTechId(staff.data.items[0].id);
                    }}>
                      {t(lang, "assignToFieldBtn")}
                    </button>
                    {!tk.clientId && (tk.isNewConnection || tk.ticketSource === "new_connection") && (
                      <button type="button" className="sc-btn primary" onClick={() => {
                        setCreateClientTk(tk);
                        setCcPppoeUser((tk.applicantName ?? "client").toLowerCase().replace(/\s+/g, "_").slice(0, 16));
                        if (pkgs.data?.items?.[0]) setCcPkgId(pkgs.data.items[0].id);
                      }}>
                        {t(lang, "createClientFromTicketBtn")}
                      </button>
                    )}
                    {canDeleteTicket && (
                      <button type="button" className="sc-btn danger" onClick={() => void deleteTicket(tk)}>{t(lang, "deleteBtn")}</button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {(data?.items ?? []).length === 0 && <tr><td colSpan={10} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
          </tbody>
        </table>
      </TableBox>

      {/* Topics & SLA Manager Modal */}
      {topicModalOpen && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(560px, 95vw)", maxHeight: "90vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "ticketTopicsManageBtn")}</h3>
              <button type="button" className="sc-btn" onClick={() => { setTopicModalOpen(false); setEditTopicId(null); }} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <TableBox style={{ marginBottom: 12 }}>
              <table>
                <thead><tr><th>{t(lang, "nameCol")}</th><th>{t(lang, "teamLabel")}</th><th>SLA</th><th></th></tr></thead>
                <tbody>
                  {(topics.data?.items ?? []).map((tp) => (
                    <tr key={tp.id}>
                      <td>{readyName(tp.name, lang)}</td>
                      <td>{tp.team}</td>
                      <td>{formatNum(tp.slaHours, lang)} {t(lang, "hoursUnit")}</td>
                      <td>
                        <button type="button" className="sc-btn" onClick={() => {
                          setEditTopicId(tp.id);
                          setNewTopicName(tp.name);
                          setNewTopicTeam(tp.team ?? "support");
                          setNewTopicSla(String(tp.slaHours));
                          setNewTopicSteps((tp.checklistSteps ?? []).join("\n"));
                          setNewTopicIsConn(Boolean(tp.isNewConnection));
                        }}>{t(lang, "editBtn")}</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableBox>
            <form className="form" onSubmit={submitTopicForm}>
              <label>{t(lang, "nameCol")} *<input required value={newTopicName} onChange={(e) => setNewTopicName(e.target.value)} /></label>
              <div className="wiz-grid">
                <label>{t(lang, "teamLabel")}
                  <select value={newTopicTeam} onChange={(e) => setNewTopicTeam(e.target.value)}>
                    <option value="support">{t(lang, "lg_support")}</option>
                    <option value="field">{t(lang, "lg_field")}</option>
                    <option value="billing">{t(lang, "lg_billing")}</option>
                    <option value="noc">NOC</option>
                  </select>
                </label>
                <label>SLA ({t(lang, "hoursUnit")})<input type="number" min={1} value={newTopicSla} onChange={(e) => setNewTopicSla(e.target.value)} /></label>
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, flexDirection: "row" }}>
                <input type="checkbox" checked={newTopicIsConn} onChange={(e) => setNewTopicIsConn(e.target.checked)} style={{ width: "auto" }} />
                <span>{t(lang, "lg_newConn")}</span>
              </label>
              <label>{t(lang, "checklistStepsLabel")}<textarea rows={3} value={newTopicSteps} onChange={(e) => setNewTopicSteps(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
                <button type="button" className="sc-btn" onClick={() => { setTopicModalOpen(false); setEditTopicId(null); }}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Mandatory Close / Resolve Comment Modal */}
      {solveTarget && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(440px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{solveTarget.tk.ticketNo} — {formatStatusLabel(solveTarget.nextStatus, lang)}</h3>
              <button type="button" className="sc-btn" onClick={() => setSolveTarget(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={submitSolveNote}>
              <label>{t(lang, "resolutionNoteLabel")} *
                <textarea required minLength={2} rows={3} value={solveNote} onChange={(e) => setSolveNote(e.target.value)} />
              </label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
                <button type="button" className="sc-btn" onClick={() => setSolveTarget(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Assign to Field Modal */}
      {fieldTarget && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(460px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "assignToFieldBtn")} — {fieldTarget.ticketNo}</h3>
              <button type="button" className="sc-btn" onClick={() => setFieldTarget(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={submitAssignField}>
              <label>{t(lang, "invIssueTargetTech")} *
                <select required value={fieldTechId} onChange={(e) => setFieldTechId(e.target.value)}>
                  <option value="">{t(lang, "selectShort")}</option>
                  {(staff.data?.items ?? []).map((s) => <option key={s.id} value={s.id}>{s.name} ({s.role})</option>)}
                </select>
              </label>
              <label>{t(lang, "jobKindLabel")}
                <select value={fieldJobKind} onChange={(e) => setFieldJobKind(e.target.value as typeof fieldJobKind)}>
                  <option value="fiber_cut">{t(lang, "jobKindFiberCut")}</option>
                  <option value="fiber_maintenance">{t(lang, "jobKindFiberMaint")}</option>
                  <option value="new_connection">{t(lang, "jobKindNewConn")}</option>
                  <option value="shifting">{t(lang, "jobKindShifting")}</option>
                  <option value="other">{t(lang, "jobKindOther")}</option>
                </select>
              </label>
              <div className="wiz-grid">
                <label>{t(lang, "dateLabel")}<DateInput required value={fieldDate} onChange={setFieldDate} /></label>
                <label>{t(lang, "fiberTakenLabel")}<input type="number" min={0} value={fieldMeters} onChange={(e) => setFieldMeters(e.target.value)} /></label>
                <label>{t(lang, "fiberReturnedLabel")}<input type="number" min={0} value={fieldReturned} onChange={(e) => setFieldReturned(e.target.value)} /></label>
              </div>
              <div className="wiz-grid">
                <label>{t(lang, "startTimeLabel")}<input type="time" required value={fieldStart} onChange={(e) => setFieldStart(e.target.value)} /></label>
                <label>{t(lang, "endTimeLabel")}<input type="time" required value={fieldEnd} onChange={(e) => setFieldEnd(e.target.value)} /></label>
              </div>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
                <button type="button" className="sc-btn" onClick={() => setFieldTarget(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Create Client from New Connection Ticket Modal */}
      {createClientTk && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(480px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "createClientFromTicketBtn")} — {createClientTk.applicantName}</h3>
              <button type="button" className="sc-btn" onClick={() => setCreateClientTk(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" autoComplete="off" onSubmit={submitCreateClientFromTicket}>
              <label>{t(lang, "pppoeUsername")} *<input required minLength={2} autoComplete="off" value={ccPppoeUser} onChange={(e) => setCcPppoeUser(e.target.value)} /></label>
              <label>{t(lang, "pppoePassword")} *<PasswordInput required minLength={4} value={ccPppoePass} onChange={(e) => setCcPppoePass(e.target.value)} /></label>
              <label>{t(lang, "packageLabel")} *
                <select required value={ccPkgId} onChange={(e) => setCcPkgId(e.target.value)}>
                  {(pkgs.data?.items ?? []).map((pk) => <option key={pk.id} value={pk.id}>{pk.name}</option>)}
                </select>
              </label>
              <div className="wiz-grid">
                <label>{t(lang, "mikrotikRouter")}
                  <select value={ccRouterId} onChange={(e) => setCcRouterId(e.target.value)}>
                    <option value="">{t(lang, "selectShort")}</option>
                    {(routers.data?.items ?? []).map((rt) => <option key={rt.id} value={rt.id}>{rt.name}</option>)}
                  </select>
                </label>
                <label>{t(lang, "cd_label")} *<DateInput required value={ccConnected} onChange={setCcConnected} /></label>
              <label>{t(lang, "expireDate")} *<DateInput required value={ccExpireDate} onChange={setCcExpireDate} /></label>
              </div>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
                <button type="button" className="sc-btn" onClick={() => setCreateClientTk(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "createClientFromTicketBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Full Ticket Detail Modal: Client Card + Thread + Internal Note + Reopen + Activity Log */}
      {detailTk && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(680px, 96vw)", maxHeight: "90vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{detailTk.ticketNo} · {readyName(detailTk.topic, lang)} ({formatStatusLabel(detailTk.status, lang)})</h3>
              <button type="button" className="sc-btn" onClick={() => setDetailTk(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>

            {detailFull?.clientCard && (
              <div style={{ border: "1px solid var(--line)", borderRadius: 8, padding: 10, background: "var(--surface2)", marginBottom: 12, fontSize: 12.5 }}>
                <strong>{detailFull.clientCard.name} ({detailFull.clientCard.pppoeUsername})</strong> · {formatNum(detailFull.clientCard.phone, lang)}
                <div style={{ color: "var(--muted)", marginTop: 2 }}>
                  {detailFull.clientCard.packageName} · {t(lang, "dueBucketLabel")}: {formatMoney(detailFull.clientCard.duePaisa, lang)} · {t(lang, "advanceBucketLabel")}: {formatMoney(detailFull.clientCard.advancePaisa, lang)} · {t(lang, "expireDate")}: {formatDisplayDate(detailFull.clientCard.expiresOn, lang)}
                </div>
              </div>
            )}

            <form className="form" onSubmit={saveDetailDrawer}>
              <label>{t(lang, "subjectLabel")} *<input required value={detailSubject} onChange={(e) => setDetailSubject(e.target.value)} /></label>
              <div className="wiz-grid">
                <label>{t(lang, "assignedToLabel")}
                  <select value={detailAssigneeId} onChange={(e) => setDetailAssigneeId(e.target.value)}>
                    <option value="">{t(lang, "unassignedOpt")}</option>
                    {(staff.data?.items ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
                <label>{t(lang, "backupAssigneeLabel")}
                  <select value={detailBackupId} onChange={(e) => setDetailBackupId(e.target.value)}>
                    <option value="">{t(lang, "unassignedOpt")}</option>
                    {(staff.data?.items ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
              </div>

              {(detailTk.checklistSteps?.length ?? 0) > 0 && (
                <div style={{ border: "1px solid var(--line)", borderRadius: 8, padding: 10 }}>
                  <div style={{ display: "grid", gap: 6 }}>
                    {detailTk.checklistSteps!.map((stepLabel, idx) => (
                      <label key={idx} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
                        <input type="checkbox" checked={Boolean(detailProgress[idx])} onChange={(e) => setDetailProgress((prev) => prev.map((v, i) => (i === idx ? e.target.checked : v)))} style={{ width: "auto" }} />
                        <span>{readyName(stepLabel, lang)}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {detailTk.isNewConnection ? (
                <div className="wiz-grid">
                  <label>{t(lang, "fiberMetersLabel")}<input type="number" min={0} value={detailFiber} onChange={(e) => setDetailFiber(e.target.value)} /></label>
                  <label>{t(lang, "installMapLinkLabel")}<input value={detailMap} onChange={(e) => setDetailMap(e.target.value)} /></label>
                </div>
              ) : (
                <div>
                  <button type="button" className="sc-btn" onClick={() => setDetailExtraOpen((v) => !v)}>
                    {detailExtraOpen ? "▾" : "▸"} {t(lang, "onuMacLabel")} & {t(lang, "homeRouterVendorLabel")}
                  </button>
                  {detailExtraOpen && (
                    <div className="wiz-grid" style={{ marginTop: 8 }}>
                      <label>{t(lang, "onuMacLabel")}<input value={detailOnuMac} onChange={(e) => setDetailOnuMac(e.target.value)} /></label>
                      <label>{t(lang, "homeRouterVendorLabel")}<input value={detailVendor} onChange={(e) => setDetailVendor(e.target.value)} /></label>
                    </div>
                  )}
                </div>
              )}

              <div style={{ display: "flex", gap: 8, justifyContent: "space-between", flexWrap: "wrap", marginTop: 8 }}>
                {(detailTk.status === "resolved" || detailTk.status === "closed") ? (
                  <button type="button" className="sc-btn" onClick={() => void changeStatus(detailTk, "open")}>{t(lang, "reopenTicketBtn")}</button>
                ) : (
                  <button type="button" className="sc-btn" onClick={() => { setSolveNote(detailTk.resolutionNote ?? ""); setSolveTarget({ tk: detailTk, nextStatus: "resolved" }); }}>
                    {t(lang, "solveTicketBtn")}
                  </button>
                )}
                <div style={{ display: "flex", gap: 8, marginLeft: "auto" }}>
                  <button type="button" className="sc-btn" onClick={() => setDetailTk(null)}>{t(lang, "cancel")}</button>
                  <button type="submit" className="sc-btn primary" disabled={detailSaving}>{detailSaving ? t(lang, "saving") : t(lang, "save")}</button>
                </div>
              </div>
            </form>

            {/* Thread + Internal Note */}
            <div style={{ borderTop: "1px solid var(--line)", marginTop: 14, paddingTop: 12 }}>
              <div style={{ display: "grid", gap: 6, maxHeight: 190, overflowY: "auto", marginBottom: 10 }}>
                {(detailFull?.messages ?? []).map((m) => (
                  <div
                    key={m.id}
                    style={{
                      padding: 8,
                      borderRadius: 8,
                      border: "1px solid var(--line)",
                      background: m.kind === "internal" ? "rgba(245, 158, 11, 0.12)" : "var(--surface2)",
                      fontSize: 12.5,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", color: "var(--muted)", fontSize: 11 }}>
                      <strong>{m.kind === "internal" ? t(lang, "internalNoteLabel") : (m.authorName ?? "Subscriber")}</strong>
                      <span>{formatDateTime(m.createdAt, lang)}</span>
                    </div>
                    <div style={{ marginTop: 3 }}>{m.body}</div>
                  </div>
                ))}
              </div>
              <form onSubmit={sendThreadMessage} style={{ display: "grid", gap: 8 }}>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className={`sc-btn ${msgKind === "reply" ? "primary" : ""}`} onClick={() => setMsgKind("reply")}>{t(lang, "replyTabLabel")}</button>
                  <button type="button" className={`sc-btn ${msgKind === "internal" ? "primary" : ""}`} onClick={() => setMsgKind("internal")}>{t(lang, "internalNoteLabel")}</button>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <input value={msgBody} onChange={(e) => setMsgBody(e.target.value)} placeholder={t(lang, "descriptionLabel")} style={{ flex: 1 }} />
                  <button type="submit" className="sc-btn primary">{t(lang, "sendMessageBtn")}</button>
                </div>
              </form>
            </div>

            {/* Ticket Activity Log */}
            {(detailFull?.activityLog?.length ?? 0) > 0 && (
              <div style={{ borderTop: "1px solid var(--line)", marginTop: 14, paddingTop: 10 }}>
                <strong style={{ fontSize: 12.5 }}>{t(lang, "ticketActivityTitle")}</strong>
                <div style={{ display: "grid", gap: 4, marginTop: 6, fontSize: 11.5, color: "var(--muted)" }}>
                  {detailFull!.activityLog.map((a) => (
                    <div key={a.id}>{formatDateTime(a.at, lang)} · {a.actorName ?? t(lang, "systemLabel")} · {activityText(a.action, lang)}</div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </Shell>
  );
}

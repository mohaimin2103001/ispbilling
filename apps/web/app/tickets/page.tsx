"use client";
import { useEffect, useState, type FormEvent } from "react";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatNum, formatStatusLabel } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Ticket {
  id: string;
  ticketNo: string;
  subject: string;
  status: string;
  ticketType: "client_problem" | "cable_team_work";
  ticketSource?: "staff" | "portal" | "phone_call" | "new_connection";
  openedByLabel?: string | null;
  updatedByName?: string | null;
  areaLocation?: string | null;
  workDescription?: string | null;
  clientId?: string | null;
  clientName?: string | null;
  pppoeUsername?: string | null;
  clientOnline?: boolean | null;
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

const fmtRemaining = (ms: number, lang: Lang) => {
  const m = Math.abs(Math.round(ms / 60000));
  const h = Math.floor(m / 60);
  const minUnit = lang === "bn" ? "মি." : "m";
  return `${ms < 0 ? "-" : ""}${formatNum(h, lang)}${t(lang, "hoursUnit")} ${formatNum(m % 60, lang)}${minUnit}`;
};
const PILL = { ok: "green", warning: "amber", breached: "red" } as const;

export default function TicketsPage() {
  const { lang, me } = useAppShell();
  const [status, setStatus] = useState("all");
  const [assigneeFilter, setAssigneeFilter] = useState("");
  const [ticketType, setTicketType] = useState<"client_problem" | "cable_team_work">("client_problem");
  const [ticketSource, setTicketSource] = useState<"staff" | "phone_call" | "new_connection">("staff");
  const [selectedTopicId, setSelectedTopicId] = useState("");
  const [backupAssigneeId, setBackupAssigneeId] = useState("");
  const [companionIds, setCompanionIds] = useState<string[]>([]);
  const [createFiberMeters, setCreateFiberMeters] = useState("");
  const [createMapLink, setCreateMapLink] = useState("");
  const [showTechExtra, setShowTechExtra] = useState(false);
  const [createOnuMac, setCreateOnuMac] = useState("");
  const [createRouterVendor, setCreateRouterVendor] = useState("");

  // Problem Type creation modal (Part 8)
  const [topicModalOpen, setTopicModalOpen] = useState(false);
  const [newTopicName, setNewTopicName] = useState("");
  const [newTopicTeam, setNewTopicTeam] = useState<"support" | "billing" | "noc">("support");
  const [newTopicSla, setNewTopicSla] = useState("24");
  const [newTopicSteps, setNewTopicSteps] = useState("");
  const [newTopicIsConn, setNewTopicIsConn] = useState(false);

  // Resolution Note Modal for Solved / Closed (Part 8)
  const [solveTarget, setSolveTarget] = useState<{ tk: Ticket; nextStatus: "resolved" | "closed" } | null>(null);
  const [solveNote, setSolveNote] = useState("");

  // Ticket Detail & Checklist Drawer/Modal
  const [detailTk, setDetailTk] = useState<Ticket | null>(null);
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

  const qs = new URLSearchParams();
  if (status !== "all") qs.set("status", status);
  if (assigneeFilter) qs.set("assigneeId", assigneeFilter);
  const query = qs.toString() ? `?${qs}` : "";

  const { data, error, reload } = useApi<{ solvedCount?: number; pendingCount?: number; items: Ticket[] }>(`/v1/merchant/tickets${query}`);
  const topics = useApi<{ items: Topic[] }>("/v1/merchant/tickets/topics");
  const staff = useApi<{ items: { id: string; name: string; role: string }[] }>("/v1/merchant/employees");

  const canDeleteTicket = !me || me.role === "merchant" || me.role === "branch_manager" || me.permissions.includes("tickets.delete");
  const chosenTopic = (topics.data?.items ?? []).find((tp) => tp.id === selectedTopicId);
  const isNewConnFlow = ticketSource === "new_connection" || Boolean(chosenTopic?.isNewConnection);

  const [q, setQ] = useState("");
  const [preClient, setPreClient] = useState<{ id: string; code: string; name: string } | null>(null);
  const found = useApi<{ items: { id: string; code: string; name: string; pppoeUsername?: string }[] }>(
    q.length >= 2 ? `/v1/merchant/clients?q=${encodeURIComponent(q)}` : null,
  );
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const p = new URLSearchParams(window.location.search);
    const cid = p.get("clientId");
    const cname = p.get("clientName");
    const pppoe = p.get("pppoe");
    if (cid) setPreClient({ id: cid, code: pppoe ?? "", name: cname ?? cid.slice(0, 8) });
  }, []);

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
              clientId: f.get("clientId"),
              topicId: topicVal,
              subject: f.get("subject"),
              body: f.get("body") || undefined,
              assigneeId: f.get("assigneeId") || undefined,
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
              areaLocation: f.get("areaLocation"),
              workDescription: f.get("workDescription"),
              topicId: topicVal,
              subject: f.get("subject"),
              assigneeId: f.get("assigneeId") || undefined,
              ...(backupAssigneeId ? { backupAssigneeId } : {}),
              ...(companionIds.length > 0 ? { companionAssigneeIds: companionIds } : {}),
            };
      const r = await api<{ ticketNo: string; recentTickets: unknown[] }>("/v1/merchant/tickets", {
        method: "POST",
        json: payload,
      });
      setMsg(`${r.ticketNo} ${t(lang, "ticketCreatedMsg")}${r.recentTickets.length ? ` · ${t(lang, "recentTicketsMsg")} ${formatNum(r.recentTickets.length, lang)}` : ""}`);
      form.reset();
      setBackupAssigneeId("");
      setCompanionIds([]);
      setCreateFiberMeters("");
      setCreateMapLink("");
      setCreateOnuMac("");
      setCreateRouterVendor("");
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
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
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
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
      setMsg(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
    }
  }

  function openDetailDrawer(tk: Ticket) {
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
      setMsg(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
    } finally {
      setDetailSaving(false);
    }
  }

  async function submitNewTopic(e: FormEvent) {
    e.preventDefault();
    if (!newTopicName.trim()) return;
    const steps = newTopicSteps
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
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
      setTopicModalOpen(false);
      setNewTopicName("");
      setNewTopicSteps("");
      setNewTopicIsConn(false);
      topics.reload();
      setMsg(t(lang, "savedMsg"));
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
    }
  }

  async function deleteTicket(tk: Ticket) {
    if (!window.confirm(`${tk.ticketNo}: ${t(lang, "confirmDeleteTicket")}`)) return;
    try {
      await api(`/v1/merchant/tickets/${tk.id}`, { method: "DELETE" });
      setMsg(`${tk.ticketNo}: ${t(lang, "deletedMsg")}`);
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
    }
  }

  const clientOptions = found.data?.items?.length ? found.data.items : preClient ? [preClient] : [];

  return (
    <Shell>
      {/* Live Solved & Pending Counts + Add Problem Type button (Part 8) */}
      <div className="stats" style={{ marginBottom: 14 }}>
        <div className="stat">
          <div className="k">{t(lang, "solvedTicketsCountLabel")}</div>
          <div className="v" style={{ color: "var(--green-600)" }}>{formatNum(data?.solvedCount ?? 0, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "pendingTicketsCountLabel")}</div>
          <div className="v" style={{ color: "var(--amber, #d97706)" }}>{formatNum(data?.pendingCount ?? 0, lang)}</div>
        </div>
      </div>

      <form className="card form" onSubmit={create} style={{ marginBottom: 16, maxWidth: 740 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <h3 style={{ margin: 0 }}>{t(lang, "newTicketTitle")}</h3>
          <button type="button" className="sc-btn" onClick={() => setTopicModalOpen(true)}>
            {t(lang, "addProblemTypeBtn")}
          </button>
        </div>

        {/* Point 25 + Part 8 Source Workflow */}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className={`sc-btn ${ticketType === "client_problem" ? "primary" : ""}`}
            onClick={() => setTicketType("client_problem")}
          >
            {t(lang, "clientProblemType")}
          </button>
          <button
            type="button"
            className={`sc-btn ${ticketType === "cable_team_work" ? "primary" : ""}`}
            onClick={() => setTicketType("cable_team_work")}
          >
            {t(lang, "cableTeamWorkType")}
          </button>
          <select
            value={ticketSource}
            onChange={(e) => setTicketSource(e.target.value as "staff" | "phone_call" | "new_connection")}
            style={{ marginLeft: "auto" }}
          >
            <option value="staff">Staff Desk</option>
            <option value="phone_call">Phone Call (Backup / Companions)</option>
            <option value="new_connection">New Connection</option>
          </select>
        </div>

        {ticketType === "client_problem" ? (
          <>
            <label>
              {t(lang, "clientSearchPlaceholder")}
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t(lang, "clientSearchPlaceholder")} />
            </label>
            <label>
              {t(lang, "selectClientLabel")} *
              <select name="clientId" required defaultValue={preClient?.id ?? ""}>
                {clientOptions.map((c) => (
                  <option key={c.id} value={c.id}>{c.code} · {c.name}</option>
                ))}
              </select>
            </label>
          </>
        ) : (
          <>
            <label>
              {t(lang, "areaLocationLabel")} *
              <input name="areaLocation" required placeholder={t(lang, "cableAreaPlaceholder")} />
            </label>
            <label>
              {t(lang, "workDescLabel")} *
              <textarea name="workDescription" required rows={2} placeholder={t(lang, "cableWorkDescPlaceholder")} />
            </label>
          </>
        )}

        <div className="wiz-grid">
          <label>
            {t(lang, "topicLabel")} *
            <select
              name="topicId"
              required
              value={selectedTopicId}
              onChange={(e) => setSelectedTopicId(e.target.value)}
            >
              <option value="">{t(lang, "selectShort")}</option>
              {(topics.data?.items ?? []).map((tp) => (
                <option key={tp.id} value={tp.id}>{tp.name} · {formatNum(tp.slaHours, lang)}{t(lang, "hoursUnit")}</option>
              ))}
            </select>
          </label>
          <label>
            {t(lang, "assignedToLabel")}
            <select name="assigneeId">
              <option value="">{t(lang, "unassignedOpt")}</option>
              {(staff.data?.items ?? []).map((s) => (
                <option key={s.id} value={s.id}>{s.name} ({s.role})</option>
              ))}
            </select>
          </label>
        </div>

        {(ticketSource === "phone_call" || backupAssigneeId) && (
          <div style={{ border: "1px solid var(--line)", borderRadius: 8, padding: 10, display: "grid", gap: 8 }}>
            <div className="wiz-grid">
              <label>
                {t(lang, "backupAssigneeLabel")}
                <select value={backupAssigneeId} onChange={(e) => setBackupAssigneeId(e.target.value)}>
                  <option value="">{t(lang, "unassignedOpt")}</option>
                  {(staff.data?.items ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </label>
            </div>
            <div>
              <span style={{ fontSize: 12, color: "var(--muted)" }}>{t(lang, "companionsLabel")}:</span>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
                {(staff.data?.items ?? []).map((s) => (
                  <label key={s.id} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={companionIds.includes(s.id)}
                      onChange={(e) =>
                        setCompanionIds((prev) => (e.target.checked ? [...prev, s.id] : prev.filter((x) => x !== s.id)))
                      }
                      style={{ width: "auto" }}
                    />
                    {s.name}
                  </label>
                ))}
              </div>
            </div>
          </div>
        )}

        {ticketType === "client_problem" && isNewConnFlow && (
          <div className="wiz-grid">
            <label>
              {t(lang, "fiberMetersLabel")}
              <input type="number" min={0} value={createFiberMeters} onChange={(e) => setCreateFiberMeters(e.target.value)} placeholder="120" />
            </label>
            <label>
              {t(lang, "installMapLinkLabel")}
              <input value={createMapLink} onChange={(e) => setCreateMapLink(e.target.value)} placeholder="https://maps.google.com/..." />
            </label>
          </div>
        )}

        {ticketType === "client_problem" && !isNewConnFlow && (
          <div>
            <button type="button" className="sc-btn" onClick={() => setShowTechExtra((v) => !v)}>
              {showTechExtra ? "▾" : "▸"} {t(lang, "onuMacLabel")} & {t(lang, "homeRouterVendorLabel")}
            </button>
            {showTechExtra && (
              <div className="wiz-grid" style={{ marginTop: 8 }}>
                <label>
                  {t(lang, "onuMacLabel")}
                  <input value={createOnuMac} onChange={(e) => setCreateOnuMac(e.target.value)} placeholder="AA:BB:CC:11:22:33" />
                </label>
                <label>
                  {t(lang, "homeRouterVendorLabel")}
                  <input value={createRouterVendor} onChange={(e) => setCreateRouterVendor(e.target.value)} placeholder="TP-Link / Tenda" />
                </label>
              </div>
            )}
          </div>
        )}

        <label>{t(lang, "subjectLabel")} *<input name="subject" minLength={3} required /></label>
        {ticketType === "client_problem" && <label>{t(lang, "descriptionLabel")}<input name="body" /></label>}

        <button className="sc-btn primary" type="submit">{t(lang, "createBtn")}</button>
      </form>

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}

      {/* Point 26: Status Filter Pills + Assigned To */}
      <div className="toolbar" style={{ alignItems: "center" }}>
        {[
          { k: "all", label: t(lang, "allStatus") },
          { k: "open", label: formatStatusLabel("open", lang) },
          { k: "pending", label: t(lang, "pendingStatus") },
          { k: "in_progress", label: formatStatusLabel("in_progress", lang) },
          { k: "resolved", label: formatStatusLabel("resolved", lang) },
          { k: "closed", label: formatStatusLabel("closed", lang) },
        ].map((p) => (
          <button key={p.k} type="button" className={`sc-btn ${status === p.k ? "primary" : ""}`} onClick={() => setStatus(p.k)}>
            {p.label}
          </button>
        ))}

        <select style={{ marginLeft: "auto" }} value={assigneeFilter} onChange={(e) => setAssigneeFilter(e.target.value)}>
          <option value="">{t(lang, "assignedToLabel")}: {t(lang, "allStatus")}</option>
          {(staff.data?.items ?? []).map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>
      </div>

      {error && <div className="error">{error}</div>}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t(lang, "noCol")}</th>
              <th>{t(lang, "typeHeaderCol")}</th>
              <th>{t(lang, "clientLocationCol")}</th>
              <th>{t(lang, "topicLabel")}</th>
              <th>{t(lang, "subjectLabel")}</th>
              <th>{t(lang, "assignedToLabel")}</th>
              <th>{t(lang, "slaCol")}</th>
              <th>{t(lang, "statusCol")}</th>
              <th>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {(data?.items ?? []).map((tk) => (
              <tr key={tk.id}>
                <td><strong>{tk.ticketNo}</strong></td>
                <td>
                  <span className={`pill ${tk.ticketType === "cable_team_work" ? "blue" : "gray"}`}>
                    {tk.ticketType === "cable_team_work" ? t(lang, "cableTeamWorkType") : t(lang, "clientProblemType")}
                  </span>
                </td>
                <td>
                  {tk.ticketType === "cable_team_work" ? (
                    <span>{tk.areaLocation ?? "—"}</span>
                  ) : (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <ClientStatusDot online={tk.clientOnline} lang={lang} />
                      <span>{tk.clientName ?? "—"} {tk.pppoeUsername ? `(${tk.pppoeUsername})` : ""}</span>
                    </span>
                  )}
                </td>
                <td>{tk.topic}</td>
                <td>
                  <div>{tk.subject}</div>
                  {tk.workDescription && <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{tk.workDescription}</div>}
                  {tk.openedByLabel && <div style={{ fontSize: 11, color: "var(--muted)" }}>Portal: {tk.openedByLabel}</div>}
                  {tk.resolutionNote && <div style={{ fontSize: 11, color: "var(--green-600)" }}>✓ {tk.resolutionNote}</div>}
                  {(tk.checklistSteps?.length ?? 0) > 0 && (
                    <div style={{ fontSize: 11, color: "var(--muted)" }}>
                      Checklist: {formatNum((tk.checklistProgress ?? []).filter(Boolean).length, lang)} / {formatNum(tk.checklistSteps?.length ?? 0, lang)}
                    </div>
                  )}
                </td>
                <td>
                  <div>{tk.assigneeName ?? "—"}</div>
                  {tk.backupAssigneeName && <div style={{ fontSize: 11, color: "var(--muted)" }}>{t(lang, "backupAssigneeLabel")}: {tk.backupAssigneeName}</div>}
                </td>
                <td>{tk.sla ? <span className={`pill ${PILL[tk.sla.state]}`}>{fmtRemaining(tk.sla.remainingMs, lang)}</span> : "—"}</td>
                <td>
                  <select
                    value={tk.status}
                    disabled={tk.status === "closed"}
                    onChange={(e) => changeStatus(tk, e.target.value)}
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
                  <div style={{ display: "flex", gap: 4 }}>
                    <button type="button" className="sc-btn" onClick={() => openDetailDrawer(tk)}>
                      {t(lang, "editBtn")}
                    </button>
                    {canDeleteTicket && (
                      <button type="button" className="sc-btn danger" onClick={() => deleteTicket(tk)}>
                        {t(lang, "deleteBtn")}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {(data?.items ?? []).length === 0 && <tr><td colSpan={9} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
          </tbody>
        </table>
      </div>

      {/* Add Problem Type Modal (Part 8) */}
      {topicModalOpen && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(480px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "addProblemTypeBtn")}</h3>
              <button type="button" className="sc-btn" onClick={() => setTopicModalOpen(false)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={submitNewTopic}>
              <label>{t(lang, "nameCol")} *<input required value={newTopicName} onChange={(e) => setNewTopicName(e.target.value)} /></label>
              <div className="wiz-grid">
                <label>
                  Team
                  <select value={newTopicTeam} onChange={(e) => setNewTopicTeam(e.target.value as "support" | "billing" | "noc")}>
                    <option value="support">support</option>
                    <option value="billing">billing</option>
                    <option value="noc">noc</option>
                  </select>
                </label>
                <label>SLA ({t(lang, "hoursUnit")})<input type="number" min={1} value={newTopicSla} onChange={(e) => setNewTopicSla(e.target.value)} /></label>
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, flexDirection: "row" }}>
                <input type="checkbox" checked={newTopicIsConn} onChange={(e) => setNewTopicIsConn(e.target.checked)} style={{ width: "auto" }} />
                <span>New Connection Workflow</span>
              </label>
              <label>
                {t(lang, "checklistStepsLabel")}
                <textarea rows={4} value={newTopicSteps} onChange={(e) => setNewTopicSteps(e.target.value)} placeholder="Check fiber power&#10;Verify ONU&#10;Test speed" />
              </label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
                <button type="button" className="sc-btn" onClick={() => setTopicModalOpen(false)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Mandatory Resolution Note Modal (Part 8) */}
      {solveTarget && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(440px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{solveTarget.tk.ticketNo} — {t(lang, "solveTicketBtn")}</h3>
              <button type="button" className="sc-btn" onClick={() => setSolveTarget(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={submitSolveNote}>
              <label>
                {t(lang, "resolutionNoteLabel")}
                <textarea required minLength={2} rows={3} value={solveNote} onChange={(e) => setSolveNote(e.target.value)} />
              </label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
                <button type="button" className="sc-btn" onClick={() => setSolveTarget(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "solveTicketBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Ticket Detail & Checklist Modal (Part 8) */}
      {detailTk && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(580px, 96vw)", maxHeight: "90vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{detailTk.ticketNo} · {detailTk.topic}</h3>
              <button type="button" className="sc-btn" onClick={() => setDetailTk(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={saveDetailDrawer}>
              {(detailTk.openedByLabel || detailTk.updatedByName) && (
                <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 6 }}>
                  {detailTk.openedByLabel && <span>Opened By: {detailTk.openedByLabel} · </span>}
                  {detailTk.updatedByName && <span>Updated By: {detailTk.updatedByName}</span>}
                </div>
              )}
              <label>{t(lang, "subjectLabel")} *<input required value={detailSubject} onChange={(e) => setDetailSubject(e.target.value)} /></label>
              <div className="wiz-grid">
                <label>
                  {t(lang, "assignedToLabel")}
                  <select value={detailAssigneeId} onChange={(e) => setDetailAssigneeId(e.target.value)}>
                    <option value="">{t(lang, "unassignedOpt")}</option>
                    {(staff.data?.items ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
                <label>
                  {t(lang, "backupAssigneeLabel")}
                  <select value={detailBackupId} onChange={(e) => setDetailBackupId(e.target.value)}>
                    <option value="">{t(lang, "unassignedOpt")}</option>
                    {(staff.data?.items ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
              </div>
              <div>
                <span style={{ fontSize: 12, color: "var(--muted)" }}>{t(lang, "companionsLabel")}:</span>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
                  {(staff.data?.items ?? []).map((s) => (
                    <label key={s.id} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={detailCompanions.includes(s.id)}
                        onChange={(e) =>
                          setDetailCompanions((prev) => (e.target.checked ? [...prev, s.id] : prev.filter((x) => x !== s.id)))
                        }
                        style={{ width: "auto" }}
                      />
                      {s.name}
                    </label>
                  ))}
                </div>
              </div>

              {(detailTk.checklistSteps?.length ?? 0) > 0 && (
                <div style={{ border: "1px solid var(--line)", borderRadius: 8, padding: 10 }}>
                  <strong style={{ fontSize: 13 }}>Checklist</strong>
                  <div style={{ display: "grid", gap: 6, marginTop: 6 }}>
                    {detailTk.checklistSteps!.map((stepLabel, idx) => (
                      <label key={idx} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
                        <input
                          type="checkbox"
                          checked={Boolean(detailProgress[idx])}
                          onChange={(e) =>
                            setDetailProgress((prev) => prev.map((v, i) => (i === idx ? e.target.checked : v)))
                          }
                          style={{ width: "auto" }}
                        />
                        <span>{stepLabel}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {detailTk.isNewConnection ? (
                <div className="wiz-grid">
                  <label>
                    {t(lang, "fiberMetersLabel")}
                    <input type="number" min={0} value={detailFiber} onChange={(e) => setDetailFiber(e.target.value)} />
                  </label>
                  <label>
                    {t(lang, "installMapLinkLabel")}
                    <input value={detailMap} onChange={(e) => setDetailMap(e.target.value)} />
                  </label>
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

              <div style={{ display: "flex", gap: 8, justifyContent: "space-between", marginTop: 10 }}>
                {detailTk.status !== "resolved" && detailTk.status !== "closed" && (
                  <button
                    type="button"
                    className="sc-btn"
                    onClick={() => {
                      setSolveNote(detailTk.resolutionNote ?? "");
                      setSolveTarget({ tk: detailTk, nextStatus: "resolved" });
                    }}
                  >
                    {t(lang, "solveTicketBtn")}
                  </button>
                )}
                <div style={{ display: "flex", gap: 8, marginLeft: "auto" }}>
                  <button type="button" className="sc-btn" onClick={() => setDetailTk(null)}>{t(lang, "cancel")}</button>
                  <button type="submit" className="sc-btn primary" disabled={detailSaving}>
                    {detailSaving ? t(lang, "saving") : t(lang, "save")}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}

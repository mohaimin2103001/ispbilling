"use client";
import { useEffect, useState, type FormEvent } from "react";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Ticket {
  id: string;
  ticketNo: string;
  subject: string;
  status: string;
  ticketType: "client_problem" | "cable_team_work";
  areaLocation?: string | null;
  workDescription?: string | null;
  clientId?: string | null;
  clientName?: string | null;
  pppoeUsername?: string | null;
  clientOnline?: boolean | null;
  topic: string;
  assigneeId?: string | null;
  assigneeName?: string | null;
  slaDueAt: string;
  sla: { state: "ok" | "warning" | "breached"; remainingMs: number } | null;
}

interface Topic {
  id: string;
  name: string;
  slaHours: number;
}

const fmtRemaining = (ms: number) => {
  const m = Math.abs(Math.round(ms / 60000));
  const h = Math.floor(m / 60);
  return `${ms < 0 ? "-" : ""}${h}h ${m % 60}m`;
};
const PILL = { ok: "green", warning: "amber", breached: "red" } as const;

export default function TicketsPage() {
  const { lang } = useAppShell();
  const [status, setStatus] = useState("all");
  const [assigneeFilter, setAssigneeFilter] = useState("");
  const [ticketType, setTicketType] = useState<"client_problem" | "cable_team_work">("client_problem");

  const qs = new URLSearchParams();
  if (status !== "all") qs.set("status", status);
  if (assigneeFilter) qs.set("assigneeId", assigneeFilter);
  const query = qs.toString() ? `?${qs}` : "";

  const { data, error, reload } = useApi<{ items: Ticket[] }>(`/v1/merchant/tickets${query}`);
  const topics = useApi<{ items: Topic[] }>("/v1/merchant/tickets/topics");
  const staff = useApi<{ items: { id: string; name: string; role: string }[] }>("/v1/merchant/employees");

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
    const f = new FormData(e.currentTarget);
    try {
      const payload =
        ticketType === "client_problem"
          ? {
              ticketType: "client_problem",
              clientId: f.get("clientId"),
              topicId: f.get("topicId"),
              subject: f.get("subject"),
              body: f.get("body") || undefined,
              assigneeId: f.get("assigneeId") || undefined,
            }
          : {
              ticketType: "cable_team_work",
              areaLocation: f.get("areaLocation"),
              workDescription: f.get("workDescription"),
              topicId: f.get("topicId"),
              subject: f.get("subject"),
              assigneeId: f.get("assigneeId") || undefined,
            };
      const r = await api<{ ticketNo: string; recentTickets: unknown[] }>("/v1/merchant/tickets", {
        method: "POST",
        json: payload,
      });
      setMsg(`${r.ticketNo} ${t(lang, "ticketCreatedMsg")}${r.recentTickets.length ? ` · ${t(lang, "recentTicketsMsg")} ${r.recentTickets.length}` : ""}`);
      e.currentTarget.reset();
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
    }
  }

  async function changeStatus(tk: Ticket, nextStatus: string) {
    let comment: string | undefined;
    if (nextStatus === "closed") {
      comment = window.prompt(t(lang, "closeCommentPrompt")) ?? undefined;
      if (!comment?.trim()) return;
    }
    try {
      await api(`/v1/merchant/tickets/${tk.id}/status`, { method: "POST", json: { status: nextStatus, comment } });
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
    }
  }

  async function deleteTicket(tk: Ticket) {
    if (!window.confirm(`${tk.ticketNo}: ${t(lang, "confirmDeleteTicket")}`)) return;
    try {
      await api(`/v1/merchant/tickets/${tk.id}`, { method: "DELETE" });
      setMsg(`${tk.ticketNo} deleted.`);
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
    }
  }

  const clientOptions = found.data?.items?.length ? found.data.items : preClient ? [preClient] : [];

  return (
    <Shell>
      <form className="card form" onSubmit={create} style={{ marginBottom: 16, maxWidth: 680 }}>
        <h3>{t(lang, "newTicketTitle")}</h3>

        {/* Point 25: Client Problem vs Cable Team Work */}
        <div style={{ display: "flex", gap: 8 }}>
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
              <input name="areaLocation" required placeholder="e.g., Binodpur Bazar / Main Road DP Box 3" />
            </label>
            <label>
              {t(lang, "workDescLabel")} *
              <textarea name="workDescription" required rows={2} placeholder="Describe cable splicing, pole shift, or ODP repair work…" />
            </label>
          </>
        )}

        <div className="wiz-grid">
          <label>
            {t(lang, "topicLabel")} *
            <select name="topicId" required>
              {(topics.data?.items ?? []).map((tp) => (
                <option key={tp.id} value={tp.id}>{tp.name} · {tp.slaHours}h</option>
              ))}
            </select>
          </label>
          <label>
            {t(lang, "assignedToLabel")}
            <select name="assigneeId">
              <option value="">— Unassigned —</option>
              {(staff.data?.items ?? []).map((s) => (
                <option key={s.id} value={s.id}>{s.name} ({s.role})</option>
              ))}
            </select>
          </label>
        </div>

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
              <th>No.</th>
              <th>Type</th>
              <th>Client / Location</th>
              <th>{t(lang, "topicLabel")}</th>
              <th>{t(lang, "subjectLabel")}</th>
              <th>{t(lang, "assignedToLabel")}</th>
              <th>SLA</th>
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
                </td>
                <td>{tk.assigneeName ?? "—"}</td>
                <td>{tk.sla ? <span className={`pill ${PILL[tk.sla.state]}`}>{fmtRemaining(tk.sla.remainingMs)}</span> : "—"}</td>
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
                  <button type="button" className="sc-btn danger" onClick={() => deleteTicket(tk)}>
                    {t(lang, "deleteBtn")}
                  </button>
                </td>
              </tr>
            ))}
            {(data?.items ?? []).length === 0 && <tr><td colSpan={9} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}

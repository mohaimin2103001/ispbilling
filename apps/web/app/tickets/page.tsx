"use client";
import { useEffect, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Ticket {
  id: string; ticketNo: string; subject: string; status: string; topic: string; slaDueAt: string;
  sla: { state: "ok" | "warning" | "breached"; remainingMs: number } | null;
}
interface Topic { id: string; name: string; slaHours: number }

const fmtRemaining = (ms: number) => {
  const m = Math.abs(Math.round(ms / 60000));
  const h = Math.floor(m / 60);
  return `${ms < 0 ? "-" : ""}${h}h ${m % 60}m`;
};
const PILL = { ok: "green", warning: "amber", breached: "red" } as const;

export default function TicketsPage() {
  const { lang } = useAppShell();
  const [status, setStatus] = useState("open");
  const { data, error, reload } = useApi<{ items: Ticket[] }>(`/v1/merchant/tickets?status=${status}`);
  const topics = useApi<{ items: Topic[] }>("/v1/merchant/tickets/topics");
  const [q, setQ] = useState("");
  const [preClient, setPreClient] = useState<{ id: string; code: string; name: string } | null>(null);
  const found = useApi<{ items: { id: string; code: string; name: string }[] }>(q.length >= 3 ? `/v1/merchant/clients?q=${encodeURIComponent(q)}` : null);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const p = new URLSearchParams(window.location.search);
    const cid = p.get("clientId");
    const cname = p.get("clientName");
    const pppoe = p.get("pppoe");
    if (cid) {
      setPreClient({ id: cid, code: pppoe ?? "", name: cname ?? cid.slice(0, 8) });
    }
  }, []);

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      const r = await api<{ ticketNo: string; recentTickets: unknown[] }>("/v1/merchant/tickets", {
        method: "POST",
        json: { clientId: f.get("clientId"), topicId: f.get("topicId"), subject: f.get("subject"), body: f.get("body") || undefined },
      });
      setMsg(`${r.ticketNo} ${t(lang, "ticketCreatedMsg")}${r.recentTickets.length ? ` · ${t(lang, "recentTicketsMsg")} ${r.recentTickets.length}` : ""}`);
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
    }
  }

  async function close(tk: Ticket) {
    const comment = window.prompt(t(lang, "closeCommentPrompt"));
    if (!comment?.trim()) return;
    try {
      await api(`/v1/merchant/tickets/${tk.id}/status`, { method: "POST", json: { status: "closed", comment } });
      reload();
    } catch (ex) {
      setMsg(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
    }
  }

  const clientOptions = found.data?.items?.length ? found.data.items : preClient ? [preClient] : [];

  return (
    <Shell>
      <form className="card form" onSubmit={create} style={{ marginBottom: 16 }}>
        <h3>{t(lang, "newTicketTitle")}</h3>
        <label>{t(lang, "clientSearchPlaceholder")}<input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t(lang, "clientSearchPlaceholder")} /></label>
        <label>{t(lang, "selectClientLabel")}
          <select name="clientId" required defaultValue={preClient?.id ?? ""}>
            {clientOptions.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
          </select>
        </label>
        <label>{t(lang, "topicLabel")}
          <select name="topicId" required>{(topics.data?.items ?? []).map((tp) => <option key={tp.id} value={tp.id}>{tp.name} · {tp.slaHours}h</option>)}</select>
        </label>
        <label>{t(lang, "subjectLabel")}<input name="subject" minLength={3} required /></label>
        <label>{t(lang, "descriptionLabel")}<input name="body" /></label>
        <button className="sc-btn primary" type="submit">{t(lang, "createBtn")}</button>
      </form>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      <div className="toolbar">
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="open">{formatStatusLabel("open", lang)}</option>
          <option value="in_progress">{formatStatusLabel("in_progress", lang)}</option>
          <option value="resolved">{formatStatusLabel("resolved", lang)}</option>
          <option value="closed">{formatStatusLabel("closed", lang)}</option>
        </select>
      </div>
      {error && <div className="error">{error}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>No.</th><th>{t(lang, "topicLabel")}</th><th>{t(lang, "subjectLabel")}</th><th>SLA</th><th>{t(lang, "statusCol")}</th><th /></tr></thead>
          <tbody>
            {(data?.items ?? []).map((tk) => (
              <tr key={tk.id}>
                <td>{tk.ticketNo}</td><td>{tk.topic}</td><td>{tk.subject}</td>
                <td>{tk.sla ? <span className={`pill ${PILL[tk.sla.state]}`}>{fmtRemaining(tk.sla.remainingMs)}</span> : "—"}</td>
                <td>{formatStatusLabel(tk.status, lang)}</td>
                <td>{tk.status !== "closed" && <button className="sc-btn" onClick={() => close(tk)}>{t(lang, "closeBtn")}</button>}</td>
              </tr>
            ))}
            {data && data.items.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noTicketsMsg")}</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}

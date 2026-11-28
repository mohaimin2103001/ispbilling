"use client";
import { useState, type FormEvent } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";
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
  const [status, setStatus] = useState("open");
  const { data, error, reload } = useApi<{ items: Ticket[] }>(`/v1/merchant/tickets?status=${status}`);
  const topics = useApi<{ items: Topic[] }>("/v1/merchant/tickets/topics");
  const [q, setQ] = useState("");
  const found = useApi<{ items: { id: string; code: string; name: string }[] }>(q.length >= 3 ? `/v1/merchant/clients?q=${encodeURIComponent(q)}` : null);
  const [msg, setMsg] = useState<string | null>(null);

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      const r = await api<{ ticketNo: string; recentTickets: unknown[] }>("/v1/merchant/tickets", {
        method: "POST",
        json: { clientId: f.get("clientId"), topicId: f.get("topicId"), subject: f.get("subject"), body: f.get("body") || undefined },
      });
      setMsg(`${r.ticketNo} তৈরি হয়েছে${r.recentTickets.length ? ` · এই ক্লায়েন্টের গত ৩০ দিনে আরও ${r.recentTickets.length}টি টিকেট আছে` : ""}`);
      reload();
    } catch (ex) {
      setMsg(`ব্যর্থ: ${(ex as Error).message}`);
    }
  }

  async function close(t: Ticket) {
    const comment = window.prompt("Close comment (বাধ্যতামূলক)");
    if (!comment?.trim()) return;
    try {
      await api(`/v1/merchant/tickets/${t.id}/status`, { method: "POST", json: { status: "closed", comment } });
      reload();
    } catch (ex) {
      setMsg(`ব্যর্থ: ${(ex as Error).message}`);
    }
  }

  return (
    <Shell>
      <form className="card form" onSubmit={create} style={{ marginBottom: 16 }}>
        <h3>নতুন টিকেট</h3>
        <label>ক্লায়েন্ট খুঁজুন<input value={q} onChange={(e) => setQ(e.target.value)} placeholder="নাম / PPPoE / ফোন" /></label>
        <label>ক্লায়েন্ট
          <select name="clientId" required>{(found.data?.items ?? []).map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}</select>
        </label>
        <label>বিষয় (SLA অনুযায়ী)
          <select name="topicId" required>{(topics.data?.items ?? []).map((t) => <option key={t.id} value={t.id}>{t.name} · {t.slaHours}h</option>)}</select>
        </label>
        <label>শিরোনাম<input name="subject" minLength={3} required /></label>
        <label>বিবরণ<input name="body" /></label>
        <button className="sc-btn primary" type="submit">তৈরি করুন</button>
      </form>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      <div className="toolbar">
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="open">Open</option><option value="in_progress">In progress</option>
          <option value="resolved">Resolved</option><option value="closed">Closed</option>
        </select>
      </div>
      {error && <div className="error">{error}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>No.</th><th>বিষয়</th><th>শিরোনাম</th><th>SLA</th><th>স্ট্যাটাস</th><th /></tr></thead>
          <tbody>
            {(data?.items ?? []).map((t) => (
              <tr key={t.id}>
                <td>{t.ticketNo}</td><td>{t.topic}</td><td>{t.subject}</td>
                <td>{t.sla ? <span className={`pill ${PILL[t.sla.state]}`}>{fmtRemaining(t.sla.remainingMs)}</span> : "—"}</td>
                <td>{t.status}</td>
                <td>{t.status !== "closed" && <button className="sc-btn" onClick={() => close(t)}>Close</button>}</td>
              </tr>
            ))}
            {data && data.items.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>কোনো টিকেট নেই</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}

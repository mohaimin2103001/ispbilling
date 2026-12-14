"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDisplayDate, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

interface ScheduleRow {
  id: string;
  technicianId: string;
  technicianName: string;
  clientId: string | null;
  clientName: string | null;
  pppoeUsername: string | null;
  areaName: string | null;
  scheduledDate: string;
  slotStart: string;
  slotEnd: string;
  title: string;
  notes: string | null;
  status: string;
}

export default function FieldSchedulePage() {
  const { lang } = useAppShell();
  const today = new Date().toISOString().slice(0, 10);
  const [range, setRange] = useState<"today" | "tomorrow" | "week">("today");
  const [items, setItems] = useState<ScheduleRow[]>([]);
  const [employees, setEmployees] = useState<{ id: string; name: string }[]>([]);
  const [openAdd, setOpenAdd] = useState(false);
  const [techId, setTechId] = useState("");
  const [schedDate, setSchedDate] = useState(today);
  const [slotStart, setSlotStart] = useState("10:00");
  const [slotEnd, setSlotEnd] = useState("12:00");
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    const base = new Date();
    const d0 = new Date(base);
    if (range === "tomorrow") d0.setDate(d0.getDate() + 1);
    const from = d0.toISOString().slice(0, 10);
    const d1 = new Date(d0);
    if (range === "week") d1.setDate(d1.getDate() + 6);
    const to = d1.toISOString().slice(0, 10);
    api<{ items: ScheduleRow[] }>(`/v1/merchant/schedules?from=${from}&to=${to}`)
      .then((r) => setItems(r.items))
      .catch(() => {});
  }, [range]);

  useEffect(() => {
    load();
    api<{ items: { id: string; name: string }[] }>("/v1/merchant/employees")
      .then((r) => { setEmployees(r.items); if (r.items[0]) setTechId(r.items[0].id); })
      .catch(() => {});
  }, [load]);

  async function saveSlot(e: FormEvent) {
    e.preventDefault();
    const res = await api<{ doubleBookedWarning?: boolean }>("/v1/merchant/schedules", {
      method: "POST",
      json: { technicianId: techId, scheduledDate: schedDate, slotStart, slotEnd, title, notes: notes || undefined },
    });
    setNotice(res.doubleBookedWarning ? "⚠ Double-booking overlap detected — slot saved with warning" : "Slot scheduled ✓");
    setTitle("");
    setNotes("");
    setOpenAdd(false);
    load();
  }

  return (
    <Shell>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "fieldScheduleNav")}</h2>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className={`sc-btn ${range === "today" ? "primary" : ""}`} onClick={() => setRange("today")}>Today</button>
          <button type="button" className={`sc-btn ${range === "tomorrow" ? "primary" : ""}`} onClick={() => setRange("tomorrow")}>Tomorrow</button>
          <button type="button" className={`sc-btn ${range === "week" ? "primary" : ""}`} onClick={() => setRange("week")}>Week</button>
          <button type="button" className="sc-btn primary" onClick={() => setOpenAdd(true)}>{t(lang, "scheduleAddBtn")}</button>
        </div>
      </div>

      {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t(lang, "dateLabel")}</th>
              <th>Slot</th>
              <th>Technician</th>
              <th>Task</th>
              <th>{t(lang, "areaLabel")}</th>
              <th>{t(lang, "statusCol")}</th>
              <th>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((s) => (
              <tr key={s.id}>
                <td>{formatDisplayDate(s.scheduledDate, lang)}</td>
                <td>{formatNum(`${s.slotStart} - ${s.slotEnd}`, lang)}</td>
                <td><strong>{s.technicianName}</strong></td>
                <td>
                  <div>{s.title}</div>
                  {s.notes && <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{s.notes}</div>}
                </td>
                <td>{s.areaName ?? "—"}</td>
                <td><span className={`pill ${s.status === "completed" ? "green" : s.status === "cancelled" ? "red" : "amber"}`}>{formatStatusLabel(s.status, lang)}</span></td>
                <td>
                  {s.status === "scheduled" && (
                    <div style={{ display: "flex", gap: 6 }}>
                      <button type="button" className="sc-btn" onClick={() => api(`/v1/merchant/schedules/${s.id}/status`, { method: "PATCH", json: { status: "completed" } }).then(load)}>✓</button>
                      <button type="button" className="sc-btn danger" onClick={() => api(`/v1/merchant/schedules/${s.id}/status`, { method: "PATCH", json: { status: "cancelled" } }).then(load)}>×</button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
            {items.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
          </tbody>
        </table>
      </div>

      {openAdd && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "scheduleAddBtn")}</h3>
              <button type="button" className="sc-btn" onClick={() => setOpenAdd(false)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={saveSlot}>
              <label>Technician
                <select required value={techId} onChange={(e) => setTechId(e.target.value)}>
                  {employees.map((em) => <option key={em.id} value={em.id}>{em.name}</option>)}
                </select>
              </label>
              <label>{t(lang, "dateLabel")}<DateInput required value={schedDate} onChange={setSchedDate} /></label>
              <div className="wiz-grid">
                <label>Start<input type="time" required value={slotStart} onChange={(e) => setSlotStart(e.target.value)} /></label>
                <label>End<input type="time" required value={slotEnd} onChange={(e) => setSlotEnd(e.target.value)} /></label>
              </div>
              <label>Task<input required value={title} onChange={(e) => setTitle(e.target.value)} /></label>
              <label>Notes<input value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setOpenAdd(false)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}

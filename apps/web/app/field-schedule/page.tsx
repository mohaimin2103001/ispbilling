"use client";
import { floatMenu } from "../../lib/floatMenu";
import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatDisplayDate, formatNum, formatStatusLabel, formatTime } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";

interface ScheduleRow {
  id: string;
  technicianId: string;
  technicianName: string;
  clientId: string | null;
  clientName: string | null;
  pppoeUsername: string | null;
  address: string | null;
  phone: string | null;
  mapLink: string | null;
  areaId: string | null;
  areaName: string | null;
  ticketId: string | null;
  scheduledDate: string;
  slotStart: string;
  slotEnd: string;
  estDurationMin?: number;
  jobKind: string;
  fiberMetersTaken: number;
  fiberMetersReturned: number;
  photoName: string | null;
  photoDataUrl: string | null;
  onTheWayAt?: string | null;
  arrivedAt?: string | null;
  workerFinishedAt: string | null;
  completedAt: string | null;
  createdAt?: string | null;
  openedByName?: string | null;
  rescheduleReason: string | null;
  isOverdue?: boolean;
  title: string;
  notes: string | null;
  status: string;
}

function jobKindText(lang: Lang, k: string): string {
  if (k === "new_connection") return t(lang, "jobKindNewConn");
  if (k === "fiber_maintenance") return t(lang, "jobKindFiberMaint");
  if (k === "fiber_cut") return t(lang, "jobKindFiberCut");
  if (k === "shifting") return t(lang, "jobKindShifting");
  return t(lang, "jobKindOther");
}

export default function FieldSchedulePage() {
  const { lang, me } = useAppShell();
  const canViewField = !me || me.role === "merchant" || me.role === "branch_manager" || me.role === "manager" || me.permissions.includes("schedule.view");
  const isSupervisor = !me || me.role === "merchant" || me.role === "branch_manager" || me.role === "manager";
  const isMerchantOnly = !me || me.role === "merchant";

  const today = new Date().toISOString().slice(0, 10);
  const [range, setRange] = useState<"all" | "today" | "tomorrow" | "week">("today");
  const [items, setItems] = useState<ScheduleRow[]>([]);
  const [employees, setEmployees] = useState<{ id: string; name: string; role?: string }[]>([]);
  const [openAdd, setOpenAdd] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [openMenuUp, setOpenMenuUp] = useState(false);

  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el?.closest?.("[data-field-menu]")) setOpenMenuId(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [openMenuId]);

  const [techId, setTechId] = useState("");
  const [jobKind, setJobKind] = useState<"new_connection" | "fiber_maintenance" | "fiber_cut" | "shifting" | "other">("new_connection");
  const [schedDate, setSchedDate] = useState(today);
  const [slotStart, setSlotStart] = useState("10:00");
  const [estDurationMin, setEstDurationMin] = useState("60");
  const [title, setTitle] = useState("");
  const [address, setAddress] = useState("");
  const [phone, setPhone] = useState("");
  const [mapLink, setMapLink] = useState("");
  const [fiberTaken, setFiberTaken] = useState("0");
  const [notes, setNotes] = useState("");

  // Edit Field Job Modal
  const [editTarget, setEditTarget] = useState<ScheduleRow | null>(null);
  const [editTechId, setEditTechId] = useState("");
  const [editJobKind, setEditJobKind] = useState<"new_connection" | "fiber_maintenance" | "fiber_cut" | "shifting" | "other">("fiber_maintenance");
  const [editDate, setEditDate] = useState(today);
  const [editStart, setEditStart] = useState("10:00");
  const [editDur, setEditDur] = useState("60");
  const [editTitle, setEditTitle] = useState("");
  const [editAddress, setEditAddress] = useState("");
  const [editPhone, setEditPhone] = useState("");
  const [editMapLink, setEditMapLink] = useState("");
  const [editNotes, setEditNotes] = useState("");

  // Worker Finish modal (fiberMetersTaken + fiberMetersReturned + optional photo)
  const [finishTarget, setFinishTarget] = useState<ScheduleRow | null>(null);
  const [finishFiberTaken, setFinishFiberTaken] = useState("0");
  const [fiberReturned, setFiberReturned] = useState("0");
  const [photoName, setPhotoName] = useState<string | null>(null);
  const [photoDataUrl, setPhotoDataUrl] = useState<string | null>(null);

  // Reschedule / Not Home modal
  const [reschedTarget, setReschedTarget] = useState<ScheduleRow | null>(null);
  const [reschedReason, setReschedReason] = useState("");
  const [reschedDate, setReschedDate] = useState(today);
  const [reschedStart, setReschedStart] = useState("14:00");
  const [reschedDur, setReschedDur] = useState("60");

  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!canViewField) return;
    if (range === "all") {
      api<{ items: ScheduleRow[] }>(`/v1/merchant/schedules?all=1`)
        .then((r) => setItems(r.items))
        .catch((ex) => setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")));
      return;
    }
    const base = new Date();
    const d0 = new Date(base);
    if (range === "tomorrow") d0.setDate(d0.getDate() + 1);
    const from = d0.toISOString().slice(0, 10);
    const d1 = new Date(d0);
    if (range === "week") d1.setDate(d1.getDate() + 6);
    const to = d1.toISOString().slice(0, 10);
    api<{ items: ScheduleRow[] }>(`/v1/merchant/schedules?from=${from}&to=${to}`)
      .then((r) => setItems(r.items))
      .catch((ex) => setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")));
  }, [canViewField, range, lang]);

  useEffect(() => {
    if (!me || !canViewField) return;
    load();
    if (me.role === "merchant" || me.permissions.includes("employees.view")) {
      api<{ items: { id: string; name: string; role?: string }[] }>("/v1/merchant/employees")
        .then((r) => {
          setEmployees(r.items);
          if (r.items[0] && !techId) setTechId(r.items[0].id);
        })
        .catch(() => {});
    }
  }, [me, canViewField, load, techId]);

  if (!canViewField) {
    return (
      <Shell>
        <div className="banner danger" style={{ marginTop: 16 }}>{t(lang, "noFieldAccessBanner")}</div>
      </Shell>
    );
  }

  function handlePhotoUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) {
      setPhotoName(null);
      setPhotoDataUrl(null);
      return;
    }
    setPhotoName(file.name);
    const reader = new FileReader();
    reader.onload = () => setPhotoDataUrl(typeof reader.result === "string" ? reader.result : null);
    reader.readAsDataURL(file);
  }

  async function saveSlot(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    const effectiveTechId = techId || employees[0]?.id || "";
    if (!effectiveTechId) {
      setErr(`${t(lang, "invIssueTargetTech")} is required`);
      return;
    }
    try {
      const res = await api<{ doubleBookedWarning?: boolean }>("/v1/merchant/schedules", {
        method: "POST",
        json: {
          technicianId: effectiveTechId,
          jobKind,
          scheduledDate: schedDate,
          title: title.trim(),
          address: address.trim() || undefined,
          phone: phone.trim() || undefined,
          mapLink: mapLink.trim() || undefined,
          notes: notes.trim() || undefined,
        },
      });
      setNotice(res.doubleBookedWarning ? t(lang, "schedDoubleBookWarn") : t(lang, "schedSavedMsg"));
      setTitle("");
      setAddress("");
      setPhone("");
      setMapLink("");
      setFiberTaken("0");
      setNotes("");
      setOpenAdd(false);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  async function submitWorkerFinish(e: FormEvent) {
    e.preventDefault();
    if (!finishTarget) return;
    setErr(null);
    try {
      await api(`/v1/merchant/schedules/${finishTarget.id}/status`, {
        method: "PATCH",
        json: {
          status: "worker_finished",
          fiberMetersTaken: Math.max(0, Number(finishFiberTaken) || 0),
          fiberMetersReturned: Math.max(0, Number(fiberReturned) || 0),
          ...(photoName ? { photoName, photoDataUrl } : {}),
        },
      });
      setNotice(t(lang, "savedMsg"));
      setFinishTarget(null);
      setFinishFiberTaken("0");
      setFiberReturned("0");
      setPhotoName(null);
      setPhotoDataUrl(null);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  async function advanceStep(row: ScheduleRow, nextStatus: "on_the_way" | "arrived") {
    setErr(null);
    try {
      await api(`/v1/merchant/schedules/${row.id}/status`, {
        method: "PATCH",
        json: { status: nextStatus },
      });
      setNotice(`${row.title}: ${formatStatusLabel(nextStatus, lang)}`);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  function openEditModal(row: ScheduleRow) {
    setEditTarget(row);
    setEditTechId(row.technicianId);
    setEditJobKind((["new_connection", "fiber_maintenance", "fiber_cut", "shifting", "other"].includes(row.jobKind) ? row.jobKind : "other") as typeof editJobKind);
    setEditDate(row.scheduledDate);
    setEditStart(row.slotStart);
    setEditDur(String(row.estDurationMin ?? 60));
    setEditTitle(row.title);
    setEditAddress(row.address ?? "");
    setEditPhone(row.phone ?? "");
    setEditMapLink(row.mapLink ?? "");
    setEditNotes(row.notes ?? "");
  }

  async function saveEditSlot(e: FormEvent) {
    e.preventDefault();
    if (!editTarget) return;
    setErr(null);
    try {
      const res = await api<{ doubleBookedWarning?: boolean }>(`/v1/merchant/schedules/${editTarget.id}`, {
        method: "PATCH",
        json: {
          technicianId: editTechId,
          jobKind: editJobKind,
          scheduledDate: editDate,
          slotStart: editStart,
          estDurationMin: Number(editDur) || 60,
          title: editTitle.trim(),
          address: editAddress.trim() || null,
          phone: editPhone.trim() || null,
          mapLink: editMapLink.trim() || null,
          notes: editNotes.trim() || null,
        },
      });
      setNotice(res.doubleBookedWarning ? t(lang, "schedDoubleBookWarn") : t(lang, "savedMsg"));
      setEditTarget(null);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  async function approveComplete(row: ScheduleRow) {
    setErr(null);
    try {
      await api(`/v1/merchant/schedules/${row.id}/status`, {
        method: "PATCH",
        json: { status: "completed" },
      });
      setNotice(t(lang, "savedMsg"));
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  async function submitReschedule(e: FormEvent) {
    e.preventDefault();
    if (!reschedTarget || !reschedReason.trim()) return;
    setErr(null);
    try {
      await api(`/v1/merchant/schedules/${reschedTarget.id}/status`, {
        method: "PATCH",
        json: {
          status: "rescheduled",
          rescheduleReason: reschedReason.trim(),
          scheduledDate: reschedDate,
          slotStart: reschedStart,
          estDurationMin: Number(reschedDur) || 60,
        },
      });
      setNotice(t(lang, "savedMsg"));
      setReschedTarget(null);
      setReschedReason("");
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  async function deleteSchedule(row: ScheduleRow) {
    if (!window.confirm(`${row.title}: ${t(lang, "deleteBtn")}?`)) return;
    setErr(null);
    try {
      await api(`/v1/merchant/schedules/${row.id}`, { method: "DELETE" });
      setNotice(t(lang, "deletedMsg"));
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  return (
    <Shell>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "fieldScheduleNav")}</h2>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className={`sc-btn ${range === "all" ? "primary" : ""}`} onClick={() => setRange("all")}>{lang === "bn" ? "সব" : "All"}</button>
          <button type="button" className={`sc-btn ${range === "today" ? "primary" : ""}`} onClick={() => setRange("today")}>{t(lang, "rangeTodayBtn")}</button>
          <button type="button" className={`sc-btn ${range === "tomorrow" ? "primary" : ""}`} onClick={() => setRange("tomorrow")}>{t(lang, "rangeTomorrowBtn")}</button>
          <button type="button" className={`sc-btn ${range === "week" ? "primary" : ""}`} onClick={() => setRange("week")}>{t(lang, "rangeWeekBtn")}</button>
          <button type="button" className="sc-btn primary" onClick={() => setOpenAdd(true)}>{t(lang, "scheduleAddBtn")}</button>
        </div>
      </div>

      {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}
      {err && <div className="banner danger" style={{ marginBottom: 12 }}>{err}</div>}

      <div className="table-wrap" style={{ overflow: openMenuId ? "visible" : undefined }}>
        <table>
          <thead>
            <tr>
              <th>{t(lang, "dateLabel")} / {t(lang, "slotCol")}</th>
              <th>{t(lang, "invIssueTargetTech")}</th>
              <th>{t(lang, "jobKindLabel")} / {t(lang, "taskCol")}</th>
              <th>{t(lang, "fieldAddressCol")}</th>
              <th>{t(lang, "fiberMetersLabel")}</th>
              <th>{t(lang, "statusCol")}</th>
              <th>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((s) => (
              <tr key={s.id}>
                <td>
                  <div>{formatDisplayDate(s.scheduledDate, lang)}</div>
                  <div style={{ fontSize: 12, color: "var(--muted)" }}>
                    {lang === "bn" ? "শুরু" : "Start"}: {s.createdAt ? formatTime(s.createdAt, lang) : formatNum(s.slotStart, lang)}
                    {(s.workerFinishedAt || s.completedAt) && (
                      <> · {lang === "bn" ? "শেষ" : "End"}: {formatTime(s.workerFinishedAt || s.completedAt!, lang)}</>
                    )}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--muted)" }}>
                    {lang === "bn" ? "ওপেন করেছেন" : "Open By"}: <strong>{s.openedByName || "—"}</strong>
                  </div>
                  {s.isOverdue && (
                    <span className="pill red" style={{ marginTop: 4 }}>{t(lang, "overdueBadge")}</span>
                  )}
                </td>
                <td><strong>{s.technicianName}</strong></td>
                <td>
                  <div><span className="pill blue">{jobKindText(lang, s.jobKind)}</span> <strong>{s.title}</strong></div>
                  {s.notes && <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{s.notes}</div>}
                  {s.rescheduleReason && <div style={{ fontSize: 11.5, color: "var(--amber)" }}>{s.rescheduleReason}</div>}
                  {s.photoName && <div style={{ fontSize: 11, color: "var(--muted)" }}>{s.photoName}</div>}
                </td>
                <td style={{ fontSize: 12 }}>
                  <div>{s.address || s.areaName || "—"}</div>
                  {s.phone && <div>{formatNum(s.phone, lang)}</div>}
                  {s.mapLink && (
                    <a href={s.mapLink} target="_blank" rel="noreferrer" style={{ color: "var(--green-600)", fontSize: 11.5 }}>
                      Map ↗
                    </a>
                  )}
                </td>
                <td style={{ fontSize: 12 }}>
                  <div>↓ {formatNum(s.fiberMetersTaken ?? 0, lang)}m</div>
                  {s.fiberMetersReturned > 0 && <div style={{ color: "var(--green-600)" }}>↑ {formatNum(s.fiberMetersReturned, lang)}m</div>}
                </td>
                <td>
                  <span className={`pill ${s.status === "completed" ? "green" : s.status === "cancelled" || s.status === "rescheduled" ? "red" : s.status === "worker_finished" ? "blue" : "amber"}`}>
                    {formatStatusLabel(s.status, lang)}
                  </span>
                  <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 4, display: "grid", gap: 2 }}>
                    {s.onTheWayAt && <span>{formatTime(s.onTheWayAt, lang)}</span>}
                    {s.arrivedAt && <span>{formatTime(s.arrivedAt, lang)}</span>}
                    {s.workerFinishedAt && <span>{formatTime(s.workerFinishedAt, lang)}</span>}
                    {s.completedAt && <span>{formatDateTime(s.completedAt, lang)}</span>}
                  </div>
                </td>
                <td style={{ textAlign: "right" }}>
                  <div data-field-menu="true" style={{ position: "relative", display: "inline-block" }}>
                    <button
                      type="button"
                      className="sc-btn"
                      onClick={(e) => {
                        if (openMenuId === s.id) {
                          setOpenMenuId(null);
                        } else {
                          const rect = e.currentTarget.getBoundingClientRect();
                          setOpenMenuUp(rect.bottom > window.innerHeight - 280);
                          setOpenMenuId(s.id);
                        }
                      }}
                    >
                      ⋮ {t(lang, "actionsCol")}
                    </button>
                    {openMenuId === s.id && (
                      <div
                        ref={floatMenu()}
                          className={`action-menu-dropdown ${openMenuUp ? "open-up" : "open-down"}`}
                        style={{ display: "grid", gap: 4, padding: 8, minWidth: 190 }}
                      >
                        {(s.status === "scheduled" || s.status === "rescheduled") && (
                          <button type="button" className="sc-btn" onClick={() => { setOpenMenuId(null); void advanceStep(s, "on_the_way"); }}>
                            {t(lang, "onTheWayBtn")}
                          </button>
                        )}
                        {(s.status === "scheduled" || s.status === "on_the_way" || s.status === "rescheduled") && (
                          <button type="button" className="sc-btn" onClick={() => { setOpenMenuId(null); void advanceStep(s, "arrived"); }}>
                            {t(lang, "arrivedStartedBtn")}
                          </button>
                        )}
                        {(s.status === "scheduled" || s.status === "on_the_way" || s.status === "arrived" || s.status === "in_progress" || s.status === "rescheduled") && (
                          <>
                            <button type="button" className="sc-btn" onClick={() => { setOpenMenuId(null); setFinishTarget(s); setFinishFiberTaken(String(s.fiberMetersTaken ?? 0)); setFiberReturned("0"); }}>
                              {t(lang, "markWorkerFinishedBtn")}
                            </button>
                            <button type="button" className="sc-btn" onClick={() => { setOpenMenuId(null); setReschedTarget(s); setReschedReason(""); setReschedDate(s.scheduledDate); setReschedStart(s.slotStart); setReschedDur(String(s.estDurationMin ?? 60)); }}>
                              {t(lang, "rescheduleNotHomeBtn")}
                            </button>
                          </>
                        )}
                        {isSupervisor && s.status !== "completed" && s.status !== "cancelled" && (
                          <button type="button" className="sc-btn" onClick={() => { setOpenMenuId(null); openEditModal(s); }}>
                            {t(lang, "editBtn")}
                          </button>
                        )}
                        {isSupervisor && (s.status === "worker_finished" || s.status === "scheduled" || s.status === "on_the_way" || s.status === "arrived" || s.status === "in_progress") && (
                          <button type="button" className="sc-btn primary" onClick={() => { setOpenMenuId(null); void approveComplete(s); }}>
                            {t(lang, "completeJobBtn")}
                          </button>
                        )}
                        {isMerchantOnly && s.status === "completed" && (
                          <button type="button" className="sc-btn danger" onClick={() => { setOpenMenuId(null); void deleteSchedule(s); }}>
                            {t(lang, "deleteBtn")}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {items.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
          </tbody>
        </table>
      </div>

      {/* Add Field Job Modal */}
      {openAdd && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(520px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "scheduleAddBtn")}</h3>
              <button type="button" className="sc-btn" onClick={() => setOpenAdd(false)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={saveSlot}>
              {err && <div className="error">{err}</div>}
              <div className="wiz-grid">
                <label>{t(lang, "invIssueTargetTech")} *
                  <select required value={techId || employees[0]?.id || ""} onChange={(e) => setTechId(e.target.value)}>
                    <option value="">{t(lang, "selectShort")}</option>
                    {employees.map((em) => <option key={em.id} value={em.id}>{em.name}</option>)}
                  </select>
                </label>
                <label>{t(lang, "jobKindLabel")}
                  <select value={jobKind} onChange={(e) => setJobKind(e.target.value as typeof jobKind)}>
                    <option value="new_connection">{t(lang, "jobKindNewConn")}</option>
                    <option value="fiber_maintenance">{t(lang, "jobKindFiberMaint")}</option>
                    <option value="fiber_cut">{t(lang, "jobKindFiberCut")}</option>
                    <option value="shifting">{t(lang, "jobKindShifting")}</option>
                    <option value="other">{t(lang, "jobKindOther")}</option>
                  </select>
                </label>
              </div>
              <div className="wiz-grid">
                <label>{t(lang, "dateLabel")}<DateInput required value={schedDate} onChange={setSchedDate} /></label>
                <label>{lang === "bn" ? "ওপেন করেছেন (অটো)" : "Open By (Auto)"}
                  <input type="text" readOnly disabled value={me?.name ?? "—"} />
                </label>
              </div>
              <div style={{ fontSize: 12, color: "var(--muted)" }}>
                {lang === "bn" ? "শুরুর সময় অটো সেভ হবে; টেকনিশিয়ান কাজ শেষ করলে শেষের সময় ও ফাইবার মিটার অটো যুক্ত হবে।" : "Start time is recorded automatically; End time and Fiber meters are recorded when the worker marks Finished."}
              </div>
              <label>{t(lang, "taskCol")} *<input required value={title} onChange={(e) => setTitle(e.target.value)} /></label>
              <div className="wiz-grid">
                <label>{t(lang, "addressLabel")}<input value={address} onChange={(e) => setAddress(e.target.value)} /></label>
                <label>{t(lang, "phone")}<input value={phone} onChange={(e) => setPhone(e.target.value)} /></label>
              </div>
              <label>{t(lang, "installMapLinkLabel")}<input value={mapLink} onChange={(e) => setMapLink(e.target.value)} placeholder="https://maps.google.com/..." /></label>
              <label>{t(lang, "noteLabel")}<input value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setOpenAdd(false)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Worker Mark Finished Modal */}
      {finishTarget && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(440px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "markWorkerFinishedBtn")} — {finishTarget.title}</h3>
              <button type="button" className="sc-btn" onClick={() => setFinishTarget(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={submitWorkerFinish}>
              <label>{lang === "bn" ? "ব্যবহৃত ফাইবার (মিটার)" : "Fiber Meters Used (m)"}
                <input type="number" min={0} value={finishFiberTaken} onChange={(e) => setFinishFiberTaken(e.target.value)} />
              </label>
              <label>{t(lang, "fiberReturnedLabel")}
                <input type="number" min={0} value={fiberReturned} onChange={(e) => setFiberReturned(e.target.value)} />
              </label>
              <div style={{ fontSize: 12, color: "var(--muted)" }}>
                {lang === "bn" ? "সাবমিট করলে শেষের সময় অটো সেভ হবে।" : "End time is recorded automatically on submit."}
              </div>
              <label>{t(lang, "fiberPhotoLabel")}
                <input type="file" accept="image/*" onChange={handlePhotoUpload} />
              </label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setFinishTarget(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "markWorkerFinishedBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Reschedule / Client Not Home Modal */}
      {reschedTarget && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(440px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "rescheduleNotHomeBtn")} — {reschedTarget.title}</h3>
              <button type="button" className="sc-btn" onClick={() => setReschedTarget(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={submitReschedule}>
              <label>{t(lang, "rescheduleReasonLabel")} *
                <input required value={reschedReason} onChange={(e) => setReschedReason(e.target.value)} />
              </label>
              <label>{t(lang, "dateLabel")}<DateInput required value={reschedDate} onChange={setReschedDate} /></label>
              <div className="wiz-grid">
                <label>{t(lang, "goingTimeLabel")}<input type="time" required value={reschedStart} onChange={(e) => setReschedStart(e.target.value)} /></label>
                <label>{t(lang, "estDurationLabel")}
                  <select value={reschedDur} onChange={(e) => setReschedDur(e.target.value)}>
                    <option value="30">{formatNum(30, lang)}m</option>
                    <option value="60">{formatNum(60, lang)}m</option>
                    <option value="90">{formatNum(90, lang)}m</option>
                    <option value="120">{formatNum(120, lang)}m</option>
                    <option value="180">{formatNum(180, lang)}m</option>
                  </select>
                </label>
              </div>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setReschedTarget(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Field Job Modal (5.5) */}
      {editTarget && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(520px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "editBtn")} — {editTarget.title}</h3>
              <button type="button" className="sc-btn" onClick={() => setEditTarget(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={saveEditSlot}>
              <div className="wiz-grid">
                <label>{t(lang, "invIssueTargetTech")} *
                  <select required value={editTechId} onChange={(e) => setEditTechId(e.target.value)}>
                    {employees.map((em) => <option key={em.id} value={em.id}>{em.name}</option>)}
                  </select>
                </label>
                <label>{t(lang, "jobKindLabel")}
                  <select value={editJobKind} onChange={(e) => setEditJobKind(e.target.value as typeof editJobKind)}>
                    <option value="new_connection">{t(lang, "jobKindNewConn")}</option>
                    <option value="fiber_maintenance">{t(lang, "jobKindFiberMaint")}</option>
                    <option value="fiber_cut">{t(lang, "jobKindFiberCut")}</option>
                    <option value="shifting">{t(lang, "jobKindShifting")}</option>
                    <option value="other">{t(lang, "jobKindOther")}</option>
                  </select>
                </label>
              </div>
              <div className="wiz-grid">
                <label>{t(lang, "dateLabel")}<DateInput required value={editDate} onChange={setEditDate} /></label>
                <label>{t(lang, "goingTimeLabel")}<input type="time" required value={editStart} onChange={(e) => setEditStart(e.target.value)} /></label>
                <label>{t(lang, "estDurationLabel")}
                  <select value={editDur} onChange={(e) => setEditDur(e.target.value)}>
                    <option value="30">{formatNum(30, lang)}m</option>
                    <option value="60">{formatNum(60, lang)}m</option>
                    <option value="90">{formatNum(90, lang)}m</option>
                    <option value="120">{formatNum(120, lang)}m</option>
                    <option value="180">{formatNum(180, lang)}m</option>
                  </select>
                </label>
              </div>
              <label>{t(lang, "taskCol")} *<input required value={editTitle} onChange={(e) => setEditTitle(e.target.value)} /></label>
              <div className="wiz-grid">
                <label>{t(lang, "addressLabel")}<input value={editAddress} onChange={(e) => setEditAddress(e.target.value)} /></label>
                <label>{t(lang, "phone")}<input value={editPhone} onChange={(e) => setEditPhone(e.target.value)} /></label>
              </div>
              <label>{t(lang, "installMapLinkLabel")}<input value={editMapLink} onChange={(e) => setEditMapLink(e.target.value)} /></label>
              <label>{t(lang, "noteLabel")}<input value={editNotes} onChange={(e) => setEditNotes(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setEditTarget(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}

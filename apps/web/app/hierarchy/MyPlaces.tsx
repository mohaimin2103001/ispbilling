"use client";
import { useState, type FormEvent } from "react";
import { TableBox } from "../../components/TableBox";
import { Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatNum } from "../../lib/format";
import { t, tf, type Lang } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Spot {
  id: string;
  name: string;
  note: string | null;
  own: boolean;
  clientCount: number;
}
interface Mine {
  place: { popName: string; zoneId: string | null; zoneName: string | null };
  zones: Spot[];
  areas: (Spot & { zoneId: string })[];
}
interface Draft {
  kind: "zones" | "areas";
  id: string | null;
  name: string;
  note: string;
  zoneId: string;
}

/** Zones and areas of a reseller. The POP is fixed, and for a sub-reseller the zone too. */
export function MyPlaces({ lang, permissions }: { lang: Lang; permissions: string[] }) {
  const { data, error, reload } = useApi<Mine>("/v1/merchant/hierarchy/mine");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (error) return <div className="error">{error}</div>;
  if (!data) return null;

  const can = { zones: permissions.includes("zones.manage") && !data.place.zoneId, areas: permissions.includes("areas.manage") };
  const add = (kind: Draft["kind"]) => {
    setErr(null);
    setDraft({ kind, id: null, name: "", note: "", zoneId: data.zones[0]?.id ?? "" });
  };
  const run = async (fn: () => Promise<unknown>, done: string) => {
    setErr(null);
    setBusy(true);
    try {
      await fn();
      setMsg(done);
      setDraft(null);
      reload();
    } catch (e) {
      setErr(errText(lang, e));
    } finally {
      setBusy(false);
    }
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    const { kind, id, name, note, zoneId } = draft;
    void run(() => api(`/v1/merchant/hierarchy/${kind}${id ? `/${id}` : ""}`, {
      method: id ? "PATCH" : "POST",
      json: { name: name.trim(), note: note.trim() || null, ...(kind === "areas" ? { zoneId } : {}) },
    }), tf(lang, "rs_saved", { n: name.trim() }));
  };
  const remove = (kind: Draft["kind"], s: Spot) => {
    if (!window.confirm(`${s.name}: ${t(lang, kind === "zones" ? "hierConfirmDeleteZone" : "hierConfirmDeleteArea")}`)) return;
    void run(() => api(`/v1/merchant/hierarchy/${kind}/${s.id}`, { method: "DELETE" }), `${s.name} ✓`);
  };
  const buttons = (kind: Draft["kind"], s: Spot & { zoneId?: string }) => (s.own && can[kind] ? (
    <div style={{ display: "flex", gap: 6 }}>
      <button type="button" className="sc-btn" onClick={() => { setErr(null); setDraft({ kind, id: s.id, name: s.name, note: s.note ?? "", zoneId: s.zoneId ?? "" }); }}>{t(lang, "editBtn")}</button>
      <button type="button" className="sc-btn danger" onClick={() => remove(kind, s)}>{t(lang, "deleteBtn")}</button>
    </div>
  ) : s.own ? "—" : <span className="pill gray">{t(lang, "zn_shared")}</span>);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{t(lang, "zn_title")}</h1>
          <p>{tf(lang, data.place.zoneId ? "zn_leadSub" : "zn_leadReseller", { p: data.place.popName, z: data.place.zoneName ?? "" })}</p>
        </div>
      </div>
      {msg && <div className="success" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && !draft && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      <div className="toolbar">
        <h2 style={{ marginRight: "auto" }}>{t(lang, "hierTabZone")}</h2>
        {can.zones && <button type="button" className="sc-btn primary" onClick={() => add("zones")}>{t(lang, "zn_addZone")}</button>}
      </div>
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "hierNameCol")}</th><th>{t(lang, "hierAreasCol")}</th><th>{t(lang, "clientsCountCol")}</th><th>{t(lang, "actionsCol")}</th></tr></thead>
          <tbody>
            {data.zones.map((z) => (
              <tr key={z.id}>
                <td><strong>{z.name}</strong>{z.note && <div className="hint">{z.note}</div>}</td>
                <td>{formatNum(data.areas.filter((a) => a.zoneId === z.id).length, lang)}</td>
                <td>{formatNum(z.clientCount, lang)}</td>
                <td>{buttons("zones", z)}</td>
              </tr>
            ))}
            {!data.zones.length && <tr><td colSpan={4} style={{ color: "var(--muted)" }}>{t(lang, "zn_noZones")}</td></tr>}
          </tbody>
        </table>
      </TableBox>

      <div className="toolbar" style={{ marginTop: 26 }}>
        <h2 style={{ marginRight: "auto" }}>{t(lang, "hierTabArea")}</h2>
        {can.areas && <button type="button" className="sc-btn primary" disabled={!data.zones.length} onClick={() => add("areas")}>{t(lang, "zn_addArea")}</button>}
      </div>
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "hierNameCol")}</th><th>{t(lang, "hierUnderZoneCol")}</th><th>{t(lang, "clientsCountCol")}</th><th>{t(lang, "actionsCol")}</th></tr></thead>
          <tbody>
            {data.areas.map((a) => (
              <tr key={a.id}>
                <td><strong>{a.name}</strong>{a.note && <div className="hint">{a.note}</div>}</td>
                <td>{data.zones.find((z) => z.id === a.zoneId)?.name ?? "—"}</td>
                <td>{formatNum(a.clientCount, lang)}</td>
                <td>{buttons("areas", a)}</td>
              </tr>
            ))}
            {!data.areas.length && <tr><td colSpan={4} style={{ color: "var(--muted)" }}>{t(lang, "zn_noAreas")}</td></tr>}
          </tbody>
        </table>
      </TableBox>

      {draft && (
        <Modal lang={lang} onClose={() => setDraft(null)} title={t(lang, draft.kind === "zones" ? (draft.id ? "zn_editZone" : "zn_addZone") : draft.id ? "zn_editArea" : "zn_addArea")}>
          <form className="form" onSubmit={save}>
            <label>{t(lang, draft.kind === "zones" ? "hierZoneNameLabel" : "hierAreaNameLabel")} *
              <input required maxLength={80} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </label>
            {draft.kind === "areas" && (
              <label>{t(lang, "hierUnderZoneCol")} *
                <select required disabled={!!data.place.zoneId} value={draft.zoneId} onChange={(e) => setDraft({ ...draft, zoneId: e.target.value })}>
                  {data.zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                </select>
              </label>
            )}
            <label>{t(lang, "hierNoteLabel")}<input maxLength={300} value={draft.note} onChange={(e) => setDraft({ ...draft, note: e.target.value })} /></label>
            {err && <div className="error" role="alert">{err}</div>}
            <div className="modal-actions">
              <button type="button" className="sc-btn" onClick={() => setDraft(null)}>{t(lang, "cancel")}</button>
              <button type="submit" className="sc-btn primary" disabled={busy}>{busy ? t(lang, "saving") : t(lang, "save")}</button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}

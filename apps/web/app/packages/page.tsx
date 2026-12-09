"use client";
import { useEffect, useState, type FormEvent } from "react";
import { CopyIdField } from "../../components/CopyIdBadge";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatMoney, formatNum } from "../../lib/format";
import { t } from "../../lib/i18n";

interface PkgRow {
  id: string;
  name: string;
  pricePaisa: number;
  realSpeedMbps: number;
  displaySpeedMbps: number;
  bdixSpeedMbps: number | null;
  mikrotikProfile: string;
  quotaType: string;
}

export default function PackagesPage() {
  const { lang, me } = useAppShell();
  const [items, setItems] = useState<PkgRow[]>([]);
  const [editPkg, setEditPkg] = useState<PkgRow | null>(null);
  const [name, setName] = useState("");
  const [priceTaka, setPriceTaka] = useState("500");
  const [realSpeedMbps, setRealSpeedMbps] = useState("10");
  const [displaySpeedMbps, setDisplaySpeedMbps] = useState("15");
  const [mikrotikProfile, setMikrotikProfile] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const load = () => {
    api<{ items: PkgRow[] }>("/v1/merchant/packages").then((r) => setItems(r.items)).catch(() => {});
  };
  useEffect(() => { load(); }, []);

  const canManage = me?.role === "merchant" || me?.permissions.includes("packages.manage");

  const openEdit = (p: PkgRow) => {
    setEditPkg(p);
    setName(p.name);
    setPriceTaka(String(Math.round(Number(p.pricePaisa) / 100)));
    setRealSpeedMbps(String(p.realSpeedMbps));
    setDisplaySpeedMbps(String(p.displaySpeedMbps));
    setMikrotikProfile(p.mikrotikProfile);
  };

  const saveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editPkg) return;
    await api(`/v1/merchant/packages/${editPkg.id}`, {
      method: "PATCH",
      json: {
        name,
        priceTaka: Number(priceTaka),
        realSpeedMbps: Number(realSpeedMbps),
        displaySpeedMbps: Number(displaySpeedMbps),
        mikrotikProfile,
      },
    });
    setMsg(`${name} ✓`);
    setEditPkg(null);
    load();
  };

  return (
    <Shell>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      <div className="card">
        <h3>{t(lang, "packagesSyncedTitle")}</h3>
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table>
            <thead>
              <tr>
                <th>{t(lang, "packageIdCol")}</th>
                <th>{t(lang, "nameCol")}</th>
                <th>{t(lang, "priceTakaLabel")}</th>
                <th>{t(lang, "realSpeedCol")}</th>
                <th>{t(lang, "displaySpeedCol")}</th>
                <th>BDIX</th>
                <th>{t(lang, "profileNameLabel")}</th>
                <th>{t(lang, "quotaCol")}</th>
                {canManage && <th>{t(lang, "actionsCol")}</th>}
              </tr>
            </thead>
            <tbody>
              {items.map((p) => (
                <tr key={p.id}>
                  <td>
                    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      <code style={{ fontSize: 11 }}>{p.id}</code>
                      <button
                        type="button"
                        className="sc-btn"
                        style={{ minHeight: 24, padding: "2px 7px", fontSize: 11 }}
                        onClick={() => {
                          navigator.clipboard?.writeText(p.id).catch(() => {});
                          setCopiedId(p.id);
                          setTimeout(() => setCopiedId(null), 1500);
                        }}
                      >
                        {copiedId === p.id ? "✓" : "Copy"}
                      </button>
                    </div>
                  </td>
                  <td><strong>{p.name}</strong></td>
                  <td>{formatMoney(Number(p.pricePaisa), lang)}</td>
                  <td>{formatNum(p.realSpeedMbps, lang)} Mbps</td>
                  <td>{formatNum(p.displaySpeedMbps, lang)} Mbps</td>
                  <td>{p.bdixSpeedMbps ? `${formatNum(p.bdixSpeedMbps, lang)} Mbps` : "—"}</td>
                  <td><code>{p.mikrotikProfile}</code></td>
                  <td>{p.quotaType}</td>
                  {canManage && (
                    <td>
                      <button type="button" className="sc-btn" onClick={() => openEdit(p)}>{t(lang, "editBtn")}</button>
                    </td>
                  )}
                </tr>
              ))}
              {items.length === 0 && <tr><td colSpan={canManage ? 9 : 8} style={{ color: "var(--muted)" }}>{t(lang, "noPackagesYet")}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {editPkg && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "editBtn")}: {editPkg.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setEditPkg(null)}>×</button>
            </div>
            <CopyIdField idValue={editPkg.id} lang={lang} />
            <form className="form" onSubmit={saveEdit}>
              <label>{t(lang, "nameCol")} *<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
              <label>{t(lang, "priceTakaLabel")} *<input required type="number" min={0} value={priceTaka} onChange={(e) => setPriceTaka(e.target.value)} /></label>
              <label>{t(lang, "realSpeedCol")} *<input required type="number" min={1} value={realSpeedMbps} onChange={(e) => setRealSpeedMbps(e.target.value)} /></label>
              <label>{t(lang, "displaySpeedCol")} *<input required type="number" min={1} value={displaySpeedMbps} onChange={(e) => setDisplaySpeedMbps(e.target.value)} /></label>
              <label>{t(lang, "profileNameLabel")} *<input required value={mikrotikProfile} onChange={(e) => setMikrotikProfile(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setEditPkg(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}

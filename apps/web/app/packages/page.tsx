"use client";
import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { CopyIdField } from "../../components/CopyIdBadge";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatMoney, formatNum } from "../../lib/format";
import { t } from "../../lib/i18n";

interface PkgRow {
  id: string;
  name: string;
  pricePaisa: number;
  validityDays: number;
  realSpeedMbps: number;
  displaySpeedMbps: number;
  bdixSpeedMbps: number | null;
  mikrotikProfile: string;
  routerName?: string | null;
  quotaType: string;
  totalClients?: number;
}

interface RouterOption {
  id: string;
  name: string;
  host: string;
}

export default function PackagesPage() {
  const { lang, me } = useAppShell();
  const [items, setItems] = useState<PkgRow[]>([]);
  const [routers, setRouters] = useState<RouterOption[]>([]);
  const [routerFilter, setRouterFilter] = useState("");
  const [editPkg, setEditPkg] = useState<PkgRow | null>(null);
  const [name, setName] = useState("");
  const [priceTaka, setPriceTaka] = useState("500");
  const [realSpeedMbps, setRealSpeedMbps] = useState("10");
  const [displaySpeedMbps, setDisplaySpeedMbps] = useState("15");
  const [bdixSpeedMbps, setBdixSpeedMbps] = useState("10");
  const [validityDays, setValidityDays] = useState("30");
  const [mikrotikProfile, setMikrotikProfile] = useState("");
  const [applyToAllClients, setApplyToAllClients] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback((rid = routerFilter) => {
    const qs = rid ? `?routerId=${encodeURIComponent(rid)}` : "";
    api<{ items: PkgRow[] }>(`/v1/merchant/packages${qs}`)
      .then((r) => setItems(r.items))
      .catch((e: Error) => setErr(e.message));
  }, [routerFilter]);

  useEffect(() => {
    api<{ items: RouterOption[] }>("/v1/merchant/routers")
      .then((r) => setRouters(r.items ?? []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    load(routerFilter);
  }, [routerFilter, load]);

  const canManage = !me || me.role === "merchant" || me.permissions.includes("packages.manage");

  const openEdit = (p: PkgRow) => {
    setEditPkg(p);
    setName(p.name);
    setPriceTaka(String(Math.round(Number(p.pricePaisa) / 100)));
    setRealSpeedMbps(String(p.realSpeedMbps));
    setDisplaySpeedMbps(String(p.displaySpeedMbps));
    setBdixSpeedMbps(String(p.bdixSpeedMbps ?? p.realSpeedMbps));
    setValidityDays(String(p.validityDays ?? 30));
    setMikrotikProfile(p.mikrotikProfile);
    setApplyToAllClients(false);
    setErr(null);
  };

  const saveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editPkg) return;
    setSaving(true);
    setErr(null);
    try {
      const res = await api<{ appliedClients?: number }>(`/v1/merchant/packages/${editPkg.id}`, {
        method: "PATCH",
        json: {
          name: name.trim(),
          priceTaka: Number(priceTaka),
          realSpeedMbps: Number(realSpeedMbps),
          displaySpeedMbps: Number(displaySpeedMbps),
          bdixSpeedMbps: bdixSpeedMbps ? Number(bdixSpeedMbps) : null,
          validityDays: Math.max(1, Number(validityDays) || 30),
          mikrotikProfile: mikrotikProfile.trim(),
          applyToExistingClients: applyToAllClients,
        },
      });
      setMsg(
        applyToAllClients && (res.appliedClients ?? 0) > 0
          ? `${name} ✓ (${formatNum(res.appliedClients ?? 0, lang)} ${t(lang, "clients")})`
          : `${name} ✓`,
      );
      setEditPkg(null);
      load(routerFilter);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Shell>
      {/* Header Toolbar: Title + MikroTik Router Filter + Sync Packages */}
      <div className="toolbar" style={{ marginBottom: 16, flexWrap: "wrap", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <h2 style={{ margin: 0 }}>{t(lang, "packages")}</h2>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13.5, fontWeight: 600 }}>
            <span>MikroTik</span>
            <select value={routerFilter} onChange={(e) => setRouterFilter(e.target.value)}>
              <option value="">{t(lang, "allStatus")}</option>
              {routers.map((r) => (
                <option key={r.id} value={r.id}>{r.name}</option>
              ))}
            </select>
          </label>
        </div>

        <Link
          className="sc-btn primary"
          style={{ marginLeft: "auto" }}
          href="/mikrotik/"
        >
          {t(lang, "syncPackagesBtn")}
        </Link>
      </div>

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {/* Package Cards Grid (matching design: Name, Speed, Price/month · Validity, BDIX, Total Clients, Edit + Copy ID) */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))",
          gap: 14,
          marginBottom: 18,
        }}
      >
        {items.map((p) => (
          <div key={p.id} className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
              <strong style={{ fontSize: 15.5 }}>{p.name}</strong>
              <button
                type="button"
                className="sc-btn"
                style={{ minHeight: 24, padding: "2px 8px", fontSize: 11 }}
                title={p.id}
                onClick={() => {
                  navigator.clipboard?.writeText(p.id).catch(() => {});
                  setCopiedId(p.id);
                  setTimeout(() => setCopiedId(null), 1500);
                }}
              >
                {copiedId === p.id ? "✓" : "ID"}
              </button>
            </div>

            <div>
              <div style={{ fontSize: 24, fontWeight: 800, lineHeight: 1.1 }}>
                {formatNum(p.displaySpeedMbps, lang)} Mbps
              </div>
              <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                {t(lang, "realSpeedLabel")}: {formatNum(p.realSpeedMbps, lang)} Mbps · {p.routerName ?? t(lang, "noMikrotikBadge")}
              </div>
              <div style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 4 }}>
                {formatMoney(Number(p.pricePaisa), lang)} {t(lang, "perMonthLabel")} · {formatNum(p.validityDays ?? 30, lang)} {t(lang, "daysValiditySuffix")}
              </div>
            </div>

            <div style={{ borderTop: "1px dashed var(--line)", paddingTop: 8, display: "grid", gap: 6, fontSize: 13 }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <span style={{ color: "var(--muted)" }}>BDIX</span>
                <strong>{formatNum(p.bdixSpeedMbps ?? p.realSpeedMbps, lang)} Mbps</strong>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <span style={{ color: "var(--muted)" }}>{t(lang, "totalClientsCardLabel")}</span>
                <strong>{formatNum(p.totalClients ?? 0, lang)}</strong>
              </div>
            </div>

            {canManage && (
              <div style={{ marginTop: "auto", paddingTop: 6 }}>
                <button type="button" className="sc-btn" onClick={() => openEdit(p)}>
                  {t(lang, "editBtn")}
                </button>
              </div>
            )}
          </div>
        ))}
        {items.length === 0 && (
          <div className="card" style={{ gridColumn: "1 / -1", color: "var(--muted)" }}>
            {t(lang, "noPackagesYet")}
          </div>
        )}
      </div>

      {/* Edit Package Panel Modal (strictly no backdrop close) */}
      {editPkg && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(620px, 96vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "editPackageTitle")} — {editPkg.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setEditPkg(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <CopyIdField idValue={editPkg.id} lang={lang} />
            <form className="form" onSubmit={saveEdit}>
              <div className="wiz-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}>
                <label>{t(lang, "priceTakaLabel")} *<input required type="number" min={0} value={priceTaka} onChange={(e) => setPriceTaka(e.target.value)} /></label>
                <label>{t(lang, "displaySpeedCol")} *<input required type="number" min={1} value={displaySpeedMbps} onChange={(e) => setDisplaySpeedMbps(e.target.value)} /></label>
                <label>{t(lang, "bdixSpeedLabel")}<input type="number" min={1} value={bdixSpeedMbps} onChange={(e) => setBdixSpeedMbps(e.target.value)} /></label>
                <label>{t(lang, "validityDaysLabel")} *<input required type="number" min={1} max={366} value={validityDays} onChange={(e) => setValidityDays(e.target.value)} /></label>
                <label>{t(lang, "nameCol")} *<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
                <label>{t(lang, "realSpeedCol")} *<input required type="number" min={1} value={realSpeedMbps} onChange={(e) => setRealSpeedMbps(e.target.value)} /></label>
              </div>
              <label>{t(lang, "profileNameLabel")} *<input required value={mikrotikProfile} onChange={(e) => setMikrotikProfile(e.target.value)} /></label>
              <label style={{ display: "flex", alignItems: "center", gap: 8, flexDirection: "row", fontSize: 13.5 }}>
                <input
                  type="checkbox"
                  checked={applyToAllClients}
                  onChange={(e) => setApplyToAllClients(e.target.checked)}
                  style={{ width: 16, minHeight: 16, margin: 0 }}
                />
                <span>{t(lang, "applyRateAllClientsLabel")}</span>
              </label>
              {err && <div className="error">{err}</div>}
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
                <button type="button" className="sc-btn" onClick={() => setEditPkg(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary" disabled={saving}>{saving ? t(lang, "saving") : t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}

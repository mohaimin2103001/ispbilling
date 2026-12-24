"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { CopyIdField } from "../../components/CopyIdBadge";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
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
  routerId?: string | null;
  routerName?: string | null;
  quotaType: string;
  totalClients?: number;
}

interface RouterOption {
  id: string;
  name: string;
  host: string;
  apiPort?: number;
  status?: string;
}

interface PkgGroup {
  key: string;
  routerId: string | null;
  routerName: string;
  host: string | null;
  apiPort: number | null;
  status: string | null;
  packages: PkgRow[];
  totalClients: number;
}

export default function PackagesPage() {
  const { lang, me } = useAppShell();
  const [items, setItems] = useState<PkgRow[]>([]);
  const [routers, setRouters] = useState<RouterOption[]>([]);
  const [routerFilter, setRouterFilter] = useState("");
  const [searchQ, setSearchQ] = useState("");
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
  const [delPkg, setDelPkg] = useState<PkgRow | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback((rid = routerFilter) => {
    const qs = rid && rid !== "__unlinked__" ? `?routerId=${encodeURIComponent(rid)}` : "";
    api<{ items: PkgRow[] }>(`/v1/merchant/packages${qs}`)
      .then((r) => setItems(r.items))
      .catch((e: unknown) => setErr(errText(lang, e)));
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

  const openEdit = useCallback((p: PkgRow) => {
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
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || items.length === 0) return;
    const editId = new URLSearchParams(window.location.search).get("editId");
    if (!editId) return;
    const found = items.find((p) => p.id === editId);
    if (found) {
      openEdit(found);
      window.history.replaceState({}, "", "/packages/");
    }
  }, [items, openEdit]);

  const confirmDelete = async () => {
    if (!delPkg) return;
    setDeleting(true);
    setErr(null);
    setMsg(null);
    try {
      await api(`/v1/merchant/packages/${delPkg.id}`, { method: "DELETE" });
      setMsg(`${delPkg.name}: ${t(lang, "pkgDeletedMsg")}`);
      setDelPkg(null);
      load(routerFilter);
    } catch (ex) {
      setErr(errText(lang, ex));
      setDelPkg(null);
    } finally {
      setDeleting(false);
    }
  };

  const saveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editPkg) return;
    setSaving(true);
    setErr(null);
    try {
      const res = await api<{ appliedClients?: number; speedPriceWarning?: string }>(`/v1/merchant/packages/${editPkg.id}`, {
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
      const baseMsg =
        applyToAllClients && (res.appliedClients ?? 0) > 0
          ? `${name} ✓ (${formatNum(res.appliedClients ?? 0, lang)} ${t(lang, "clients")})`
          : `${name} ✓`;
      setMsg(res.speedPriceWarning ? `${baseMsg} — ${res.speedPriceWarning}` : baseMsg);
      setEditPkg(null);
      load(routerFilter);
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setSaving(false);
    }
  };

  const filteredItems = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    return items.filter((p) => {
      if (routerFilter === "__unlinked__" && p.routerId) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.mikrotikProfile.toLowerCase().includes(q) ||
        (p.routerName ?? "").toLowerCase().includes(q)
      );
    });
  }, [items, routerFilter, searchQ]);

  const routerMetaMap = useMemo(() => {
    const m = new Map<string, RouterOption>();
    for (const r of routers) m.set(r.id, r);
    return m;
  }, [routers]);

  const groups = useMemo<PkgGroup[]>(() => {
    const map = new Map<string, PkgGroup>();
    for (const p of filteredItems) {
      const key = p.routerId ? `router:${p.routerId}` : "unlinked";
      const existing = map.get(key);
      if (existing) {
        existing.packages.push(p);
        existing.totalClients += p.totalClients ?? 0;
      } else {
        const meta = p.routerId ? routerMetaMap.get(p.routerId) : undefined;
        map.set(key, {
          key,
          routerId: p.routerId ?? null,
          routerName: p.routerName ?? meta?.name ?? t(lang, "noMikrotikBadge"),
          host: meta?.host ?? null,
          apiPort: meta?.apiPort ?? null,
          status: meta?.status ?? null,
          packages: [p],
          totalClients: p.totalClients ?? 0,
        });
      }
    }
    const list = [...map.values()];
    list.sort((a, b) => {
      if (!a.routerId && b.routerId) return 1;
      if (a.routerId && !b.routerId) return -1;
      return a.routerName.localeCompare(b.routerName);
    });
    return list;
  }, [filteredItems, routerMetaMap, lang]);

  const totalAssignedClients = useMemo(
    () => filteredItems.reduce((sum, p) => sum + (p.totalClients ?? 0), 0),
    [filteredItems],
  );
  const linkedRouterCount = useMemo(
    () => new Set(filteredItems.filter((p) => p.routerId).map((p) => p.routerId)).size,
    [filteredItems],
  );
  const unlinkedCount = useMemo(
    () => filteredItems.filter((p) => !p.routerId).length,
    [filteredItems],
  );
  const hasAnyUnlinked = useMemo(() => items.some((p) => !p.routerId), [items]);

  const routerStatusPill = (status: string | null) => {
    if (status === "connected" || status === "online") return "green";
    if (status === "failed") return "red";
    return "amber";
  };

  return (
    <Shell>
      {/* Header Toolbar */}
      <div className="toolbar" style={{ marginBottom: 14, flexWrap: "wrap", gap: 10, alignItems: "center" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", flex: 1, minWidth: 260 }}>
          <h2 style={{ margin: 0 }}>{t(lang, "packages")}</h2>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13.5, fontWeight: 600 }}>
            <span>MikroTik</span>
            <select value={routerFilter} onChange={(e) => setRouterFilter(e.target.value)}>
              <option value="">{t(lang, "allStatus")}</option>
              {routers.map((r) => (
                <option key={r.id} value={r.id}>{r.name}</option>
              ))}
              {hasAnyUnlinked && <option value="__unlinked__">{t(lang, "noMikrotikBadge")}</option>}
            </select>
          </label>
          <input
            type="search"
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
            placeholder={t(lang, "searchPackagePlaceholder")}
            style={{ minWidth: 200, maxWidth: 300 }}
          />
        </div>

        <span style={{ marginLeft: "auto", display: "inline-flex", gap: 8 }}>
          {(me?.role === "merchant" || me?.permissions.includes("packages.manage")) && <SectionTrash section="packages" lang={lang} onRestored={() => load()} />}
          <Link className="sc-btn primary" href="/mikrotik/">{t(lang, "syncPackagesBtn")}</Link>
        </span>
      </div>

      {/* Compact Summary Strip */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
          gap: 10,
          marginBottom: 12,
        }}
      >
        <div className="stat" style={{ padding: "10px 14px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span className="label" style={{ fontSize: 12 }}>{t(lang, "totalPackagesCard")}</span>
          <span className="num" style={{ fontSize: 20, marginTop: 0 }}>{formatNum(filteredItems.length, lang)}</span>
        </div>
        <div className="stat" style={{ padding: "10px 14px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span className="label" style={{ fontSize: 12 }}>{t(lang, "linkedRoutersCard")}</span>
          <span className="num" style={{ fontSize: 20, marginTop: 0 }}>{formatNum(linkedRouterCount, lang)}</span>
        </div>
        <div className="stat" style={{ padding: "10px 14px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span className="label" style={{ fontSize: 12 }}>{t(lang, "totalClientsCardLabel")}</span>
          <span className="num" style={{ fontSize: 20, marginTop: 0, color: "var(--green-600)" }}>{formatNum(totalAssignedClients, lang)}</span>
        </div>
        <div className="stat" style={{ padding: "10px 14px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span className="label" style={{ fontSize: 12 }}>{t(lang, "unlinkedPackagesCard")}</span>
          <span className="num" style={{ fontSize: 20, marginTop: 0, color: unlinkedCount > 0 ? "var(--amber)" : "var(--muted)" }}>
            {formatNum(unlinkedCount, lang)}
          </span>
        </div>
      </div>

      {msg && <div className="success" style={{ marginBottom: 10, padding: "9px 14px", fontSize: 13.5 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 10, padding: "9px 14px", fontSize: 13.5 }}>{err}</div>}

      {/* Grouped Sections — compact layout, one clean section per MikroTik router */}
      {groups.length === 0 ? (
        <div className="card" style={{ color: "var(--muted)" }}>
          {items.length === 0 ? t(lang, "noPackagesYet") : t(lang, "noMatchingPackagesMsg")}
        </div>
      ) : (
        <div style={{ display: "grid", gap: 14 }}>
          {groups.map((g) => (
            <section key={g.key} style={{ display: "grid", gap: 8 }}>
              {/* Router Section Header */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: 8,
                  padding: "7px 12px",
                  background: "var(--surface)",
                  border: "1px solid var(--line)",
                  borderLeft: `4px solid ${g.routerId ? "var(--green-600)" : "var(--amber)"}`,
                  borderRadius: 10,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <h3 style={{ margin: 0, fontSize: 14.5 }}>{g.routerName}</h3>
                  {g.host && (
                    <code style={{ fontSize: 11.5, color: "var(--muted)", background: "var(--surface2)", padding: "1px 7px", borderRadius: 6 }}>
                      {g.host}{g.apiPort ? `:${g.apiPort}` : ""}
                    </code>
                  )}
                  {g.routerId && g.status && (
                    <span className={`pill ${routerStatusPill(g.status)}`} style={{ fontSize: 11, padding: "2px 8px" }}>
                      {formatStatusLabel(g.status === "online" ? "connected" : g.status, lang)}
                    </span>
                  )}
                  {!g.routerId && (
                    <span className="pill gray" style={{ fontSize: 11, padding: "2px 8px" }}>{t(lang, "noMikrotikBadge")}</span>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <span className="pill blue" style={{ fontSize: 11, padding: "2px 8px" }}>
                    {formatNum(g.packages.length, lang)} {lang === "en" && g.packages.length === 1 ? "package" : t(lang, "packagesCountSuffix")}
                  </span>
                  <span className="pill green" style={{ fontSize: 11, padding: "2px 8px" }}>
                    {t(lang, "totalClientsCardLabel")}: {formatNum(g.totalClients, lang)}
                  </span>
                </div>
              </div>

              {/* Compact Cards Grid for this Router */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))",
                  gap: 10,
                }}
              >
                {g.packages.map((p) => (
                  <div
                    key={p.id}
                    className="card"
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 7,
                      padding: "11px 12px",
                      borderRadius: 11,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <strong
                        style={{
                          fontSize: 13.5,
                          minWidth: 0,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={p.name}
                      >
                        {p.name}
                      </strong>
                      <button
                        type="button"
                        className="sc-btn"
                        style={{ minHeight: 20, padding: "1px 6px", fontSize: 10, flexShrink: 0, borderRadius: 6 }}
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

                    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 6 }}>
                      <span style={{ fontSize: 19, fontWeight: 800, lineHeight: 1.1 }}>
                        {formatNum(p.displaySpeedMbps, lang)} <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--muted)" }}>Mbps</span>
                      </span>
                      <span style={{ fontSize: 13, fontWeight: 700, color: "var(--green-600)", whiteSpace: "nowrap" }}>
                        {formatMoney(Number(p.pricePaisa), lang)}
                        <span style={{ fontSize: 11, fontWeight: 500, color: "var(--muted)" }}>/{lang === "bn" ? "মাস" : "mo"}</span>
                      </span>
                    </div>

                    <div style={{ fontSize: 11, color: "var(--muted)", lineHeight: 1.3 }}>
                      {t(lang, "realSpeedLabel")} {formatNum(p.realSpeedMbps, lang)} · BDIX {formatNum(p.bdixSpeedMbps ?? p.realSpeedMbps, lang)} · {formatNum(p.validityDays ?? 30, lang)}{lang === "bn" ? " দিন" : "d"}
                    </div>

                    <div
                      style={{
                        borderTop: "1px dashed var(--line)",
                        paddingTop: 6,
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: 6,
                        fontSize: 11.5,
                      }}
                    >
                      <span
                        style={{ color: "var(--muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}
                        title={`${t(lang, "profileLabelShort")}: ${p.mikrotikProfile}`}
                      >
                        {t(lang, "profileLabelShort")}: <code style={{ fontSize: 11, color: "var(--ink)" }}>{p.mikrotikProfile}</code>
                      </span>
                      <span style={{ whiteSpace: "nowrap", fontWeight: 700, flexShrink: 0 }} title={t(lang, "totalClientsCardLabel")}>
                        {formatNum(p.totalClients ?? 0, lang)} {lang === "bn" ? "জন" : "users"}
                      </span>
                    </div>

                    {canManage && (
                      <div style={{ marginTop: "auto", paddingTop: 2, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                        <button
                          type="button"
                          className="sc-btn"
                          style={{ minHeight: 28, padding: "2px 10px", fontSize: 12, borderRadius: 7 }}
                          onClick={() => openEdit(p)}
                        >
                          {t(lang, "editBtn")}
                        </button>
                        <button
                          type="button"
                          className="sc-btn danger"
                          style={{ minHeight: 28, padding: "2px 10px", fontSize: 12, borderRadius: 7 }}
                          disabled={(p.totalClients ?? 0) > 0}
                          title={(p.totalClients ?? 0) > 0 ? `${t(lang, "pkgDeleteBlockedHint")} (${formatNum(p.totalClients ?? 0, lang)})` : t(lang, "deleteBtn")}
                          onClick={() => setDelPkg(p)}
                        >
                          {t(lang, "deleteBtn")}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      {/* Edit Package Panel Modal (strictly no backdrop close) */}
      {editPkg && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(640px, 96vw)", maxHeight: "90vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, paddingBottom: 12, borderBottom: "1px solid var(--line)", marginBottom: 14 }}>
              <h3 style={{ margin: 0, fontSize: 18 }}>{t(lang, "editPackageTitle")} — {editPkg.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 10px", minHeight: 34 }} onClick={() => setEditPkg(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>

            <div
              style={{
                display: "grid",
                gap: 10,
                padding: 12,
                borderRadius: 12,
                background: "var(--surface2)",
                border: "1px solid var(--line)",
                marginBottom: 16,
              }}
            >
              <CopyIdField idValue={editPkg.id} lang={lang} />
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <span className={`pill ${editPkg.routerName ? "blue" : "gray"}`}>
                  MikroTik: {editPkg.routerName ?? t(lang, "noMikrotikBadge")}
                </span>
                <span className="pill green">
                  {t(lang, "totalClientsCardLabel")}: {formatNum(editPkg.totalClients ?? 0, lang)}
                </span>
              </div>
            </div>

            <form onSubmit={saveEdit} style={{ display: "grid", gap: 14, width: "100%" }}>
              <div className="wiz-grid">
                <label className="wiz-field">
                  <span>{t(lang, "nameCol")} <span className="wiz-star">*</span></span>
                  <input required value={name} onChange={(e) => setName(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "profileNameLabel")} <span className="wiz-star">*</span></span>
                  <input required value={mikrotikProfile} onChange={(e) => setMikrotikProfile(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "priceTakaLabel")} <span className="wiz-star">*</span></span>
                  <input required type="number" min={0} value={priceTaka} onChange={(e) => setPriceTaka(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "validityDaysLabel")} <span className="wiz-star">*</span></span>
                  <input required type="number" min={1} max={366} value={validityDays} onChange={(e) => setValidityDays(e.target.value)} />
                </label>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "12px 16px" }}>
                <label className="wiz-field">
                  <span>{t(lang, "displaySpeedCol")} <span className="wiz-star">*</span></span>
                  <input required type="number" min={1} value={displaySpeedMbps} onChange={(e) => setDisplaySpeedMbps(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "realSpeedCol")} <span className="wiz-star">*</span></span>
                  <input required type="number" min={1} value={realSpeedMbps} onChange={(e) => setRealSpeedMbps(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "bdixSpeedLabel")}</span>
                  <input type="number" min={1} value={bdixSpeedMbps} onChange={(e) => setBdixSpeedMbps(e.target.value)} />
                </label>
              </div>

              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "10px 12px",
                  borderRadius: 10,
                  border: "1px solid var(--line)",
                  background: "var(--surface2)",
                  fontSize: 13.5,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={applyToAllClients}
                  onChange={(e) => setApplyToAllClients(e.target.checked)}
                  style={{ width: 16, height: 16, minHeight: 16, margin: 0, flexShrink: 0 }}
                />
                <span>{t(lang, "applyRateAllClientsLabel")}</span>
              </label>

              {err && <div className="error">{err}</div>}

              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", paddingTop: 12, borderTop: "1px solid var(--line)" }}>
                <button type="button" className="sc-btn" onClick={() => setEditPkg(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary" disabled={saving}>{saving ? t(lang, "saving") : t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Package Confirmation Modal */}
      {delPkg && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(440px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "deletePkgTitle")} — {delPkg.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setDelPkg(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <div style={{ fontSize: 13.5, color: "var(--muted)", marginBottom: 12 }}>
              MikroTik: <strong style={{ color: "var(--ink)" }}>{delPkg.routerName ?? t(lang, "noMikrotikBadge")}</strong> · {t(lang, "totalClientsCardLabel")}: <strong style={{ color: "var(--ink)" }}>{formatNum(delPkg.totalClients ?? 0, lang)}</strong>
            </div>
            <p style={{ marginTop: 0, marginBottom: 14, fontSize: 13.5 }}>
              {t(lang, "deletePkgConfirmMsg")}
            </p>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button type="button" className="sc-btn" onClick={() => setDelPkg(null)}>{t(lang, "cancel")}</button>
              <button type="button" className="sc-btn danger" disabled={deleting} onClick={confirmDelete}>
                {deleting ? t(lang, "saving") : t(lang, "deleteBtn")}
              </button>
            </div>
          </div>
        </div>
      )}
    </Shell>
  );
}

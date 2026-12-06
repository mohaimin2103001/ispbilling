"use client";
import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatStatusLabel, toBanglaDigits } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";

interface OltRow {
  id: string;
  name: string;
  host: string;
  snmpPort: number;
  routerId: string | null;
  routerName: string | null;
  popId: string | null;
  popName: string | null;
  brand: string;
  ponType: string;
  sysObjectId: string | null;
  sysDescr: string | null;
  status: "online" | "offline" | "unknown" | "failed";
  lastSyncAt: string | null;
  lastSyncStatus: "never" | "done" | "failed";
  lastSyncError: string | null;
  ponPortsCount: number;
  onlineOnus: number;
  totalOnus: number;
}

interface OnuRow {
  id: string;
  ponPort: string;
  onuIndex: number;
  macAddress: string | null;
  serialNumber: string | null;
  status: string;
  rxPowerDbm: number | null;
  txPowerDbm: number | null;
  weakSignal: boolean;
  clientId: string | null;
  pppoeUsername: string | null;
  clientName: string | null;
}

function fmtNum(v: number, lang: Lang): string {
  return lang === "bn" ? toBanglaDigits(v) : String(v);
}

function fmtRxPower(rx: number | null, lang: Lang): string {
  if (rx === null || rx === 0 || rx <= -45 || rx >= 10) return "—";
  return lang === "bn" ? `${toBanglaDigits(rx)} dBm` : `${rx} dBm`;
}

export default function OltPage() {
  const { lang, me } = useAppShell();
  const [olts, setOlts] = useState<OltRow[]>([]);
  const [alerts, setAlerts] = useState<{ id: string; alertType: string; messageKey: string; createdAt: string }[]>([]);
  const [routers, setRouters] = useState<{ id: string; name: string }[]>([]);
  const [pops, setPops] = useState<{ id: string; name: string }[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Add / Edit OLT Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingOlt, setEditingOlt] = useState<OltRow | null>(null);
  const [fName, setFName] = useState("");
  const [fHost, setFHost] = useState("");
  const [fPort, setFPort] = useState("161");
  const [fCommunity, setFCommunity] = useState("public");
  const [fRouterId, setFRouterId] = useState("");
  const [fPopId, setFPopId] = useState("");
  const [testedStatus, setTestedStatus] = useState<"unknown" | "online" | "failed">("unknown");
  const [detectedObjId, setDetectedObjId] = useState<string | null>(null);
  const [detectedDescr, setDetectedDescr] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testBanner, setTestBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  // ONU View state
  const [selectedOlt, setSelectedOlt] = useState<OltRow | null>(null);
  const [onuTab, setOnuTab] = useState<"all" | "matched" | "unmatched">("all");
  const [onuQ, setOnuQ] = useState("");
  const [onus, setOnus] = useState<OnuRow[]>([]);

  // Manual Link Client modal
  const [linkOnu, setLinkOnu] = useState<OnuRow | null>(null);
  const [clientSearch, setClientSearch] = useState("");
  const [clientHits, setClientHits] = useState<{ id: string; code: string; name: string; pppoeUsername: string }[]>([]);

  const loadOlts = useCallback(() => {
    api<{ items: OltRow[] }>("/v1/merchant/olts").then((r) => setOlts(r.items)).catch(() => {});
    api<{ items: typeof alerts }>("/v1/merchant/olts/alerts").then((r) => setAlerts(r.items)).catch(() => {});
  }, []);

  useEffect(() => {
    loadOlts();
    api<{ items: typeof routers }>("/v1/merchant/routers").then((r) => setRouters(r.items)).catch(() => {});
    api<{ pops: typeof pops }>("/v1/merchant/hierarchy/options").then((r) => setPops(r.pops)).catch(() => {});
  }, [loadOlts]);

  const loadOnus = useCallback((oltId: string, tab: typeof onuTab, q: string) => {
    const params = new URLSearchParams();
    if (tab === "matched") params.set("matched", "true");
    else if (tab === "unmatched") params.set("matched", "false");
    if (q.trim()) params.set("q", q.trim());
    api<{ items: OnuRow[] }>(`/v1/merchant/olts/${oltId}/onus?${params}`).then((r) => setOnus(r.items)).catch(() => {});
  }, []);

  useEffect(() => {
    if (!selectedOlt) return;
    const timer = setTimeout(() => loadOnus(selectedOlt.id, onuTab, onuQ), 200);
    return () => clearTimeout(timer);
  }, [selectedOlt, onuTab, onuQ, loadOnus]);

  useEffect(() => {
    if (!linkOnu || clientSearch.trim().length < 2) {
      setClientHits([]);
      return;
    }
    const timer = setTimeout(() => {
      api<{ items: typeof clientHits }>(`/v1/merchant/clients?q=${encodeURIComponent(clientSearch.trim())}`)
        .then((r) => setClientHits(r.items))
        .catch(() => {});
    }, 200);
    return () => clearTimeout(timer);
  }, [linkOnu, clientSearch]);

  const openAddModal = () => {
    setEditingOlt(null);
    setFName("");
    setFHost("");
    setFPort("161");
    setFCommunity("public");
    setFRouterId(routers[0]?.id ?? "");
    setFPopId("");
    setTestedStatus("unknown");
    setDetectedObjId(null);
    setDetectedDescr(null);
    setTestBanner(null);
    setModalOpen(true);
  };

  const openEditModal = (o: OltRow) => {
    setEditingOlt(o);
    setFName(o.name);
    setFHost(o.host);
    setFPort(String(o.snmpPort));
    setFCommunity("");
    setFRouterId(o.routerId ?? "");
    setFPopId(o.popId ?? "");
    setTestedStatus(o.status === "online" ? "online" : o.status === "failed" ? "failed" : "unknown");
    setDetectedObjId(o.sysObjectId);
    setDetectedDescr(o.sysDescr);
    setTestBanner(null);
    setModalOpen(true);
  };

  const runTest = async () => {
    setTesting(true);
    setTestBanner(null);
    try {
      const res = await api<{
        ok: boolean;
        status: "online" | "failed";
        brand?: string;
        ponType?: string;
        sysDescr?: string | null;
        sysObjectId?: string | null;
        verified?: boolean;
        detail?: string;
      }>("/v1/merchant/olts/test", {
        method: "POST",
        json: { host: fHost.trim(), snmpPort: Number(fPort) || 161, community: fCommunity.trim() || "public" },
      });
      if (res.ok) {
        setTestedStatus("online");
        setDetectedObjId(res.sysObjectId ?? null);
        setDetectedDescr(res.sysDescr ?? null);
        const brandText = res.brand ? `${res.brand.toUpperCase()} (${res.ponType?.toUpperCase()})${res.verified ? "" : ` — ${t(lang, "unverifiedVendorBadge")}`}` : "";
        setTestBanner({ ok: true, text: `${t(lang, "snmpOnlineMsg")}${brandText ? ` · ${brandText}` : ""}` });
      } else {
        setTestedStatus("failed");
        setTestBanner({ ok: false, text: `${t(lang, "snmpOfflineMsg")}${res.detail ? ` (${res.detail})` : ""}` });
      }
    } catch (ex) {
      setTestedStatus("failed");
      setTestBanner({ ok: false, text: ex instanceof Error ? ex.message : t(lang, "snmpOfflineMsg") });
    } finally {
      setTesting(false);
    }
  };

  const saveOlt = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErr(null);
    try {
      if (editingOlt) {
        await api(`/v1/merchant/olts/${editingOlt.id}`, {
          method: "PATCH",
          json: {
            name: fName.trim(),
            host: fHost.trim(),
            snmpPort: Number(fPort) || 161,
            ...(fCommunity.trim() ? { community: fCommunity.trim() } : {}),
            routerId: fRouterId || null,
            popId: fPopId || null,
            status: testedStatus,
          },
        });
      } else {
        await api("/v1/merchant/olts", {
          method: "POST",
          json: {
            name: fName.trim(),
            host: fHost.trim(),
            snmpPort: Number(fPort) || 161,
            community: fCommunity.trim() || "public",
            routerId: fRouterId || null,
            popId: fPopId || null,
            status: testedStatus,
            sysObjectId: detectedObjId,
            sysDescr: detectedDescr,
          },
        });
      }
      setModalOpen(false);
      loadOlts();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    } finally {
      setSaving(false);
    }
  };

  const syncNow = async (o: OltRow) => {
    setMsg(null);
    setErr(null);
    try {
      const res = await api<{ ok: boolean; status: string; error?: string }>(`/v1/merchant/olts/${o.id}/sync-now`, { method: "POST" });
      setMsg(res.ok ? `${o.name}: ${t(lang, "snmpOnlineMsg")}` : `${o.name}: ${t(lang, "syncFailedLabel")}`);
      loadOlts();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const deleteOlt = async (o: OltRow) => {
    if (!window.confirm(`${o.name}: ${t(lang, "confirmDeleteOlt")}`)) return;
    await api(`/v1/merchant/olts/${o.id}`, { method: "DELETE" });
    if (selectedOlt?.id === o.id) setSelectedOlt(null);
    loadOlts();
  };

  const canManage = Boolean(me?.permissions.includes("olt.manage"));

  return (
    <Shell>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {!selectedOlt ? (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
            <h2>{t(lang, "oltTitle")}</h2>
            {canManage && (
              <button type="button" className="sc-btn primary" onClick={openAddModal}>
                {t(lang, "addOltBtn")}
              </button>
            )}
          </div>

          <div className="table-wrap" style={{ marginBottom: 16 }}>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "nameCol")}</th>
                  <th>{t(lang, "ipCol")}</th>
                  <th>{t(lang, "brandModelCol")}</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "ponPortsCol")}</th>
                  <th>{t(lang, "onusCountCol")}</th>
                  <th>{t(lang, "lastSyncCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {olts.map((o) => (
                  <tr key={o.id}>
                    <td>
                      <strong>{o.name}</strong>
                      {o.routerName && <div style={{ fontSize: 12, color: "var(--muted)" }}>{o.routerName}</div>}
                    </td>
                    <td>{o.host}:{fmtNum(o.snmpPort, lang)}</td>
                    <td>
                      {o.brand === "generic" ? (
                        <span>{t(lang, "unverifiedVendorBadge")}</span>
                      ) : (
                        <span>{o.brand.toUpperCase()} ({o.ponType.toUpperCase()})</span>
                      )}
                    </td>
                    <td>
                      <span className={`pill ${o.status === "online" ? "green" : o.status === "offline" || o.status === "failed" ? "red" : "gray"}`}>
                        {formatStatusLabel(o.status, lang)}
                      </span>
                    </td>
                    <td>{fmtNum(o.ponPortsCount, lang)}</td>
                    <td>{fmtNum(o.onlineOnus, lang)} / {fmtNum(o.totalOnus, lang)}</td>
                    <td>
                      {o.lastSyncAt ? new Date(o.lastSyncAt).toLocaleString(lang === "bn" ? "bn-BD" : "en-GB") : "—"}
                      {o.lastSyncStatus === "failed" && (
                        <div style={{ fontSize: 11.5, color: "var(--red)" }}>{t(lang, "syncFailedLabel")}</div>
                      )}
                    </td>
                    <td>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {canManage && <button type="button" className="sc-btn" onClick={() => syncNow(o)}>{t(lang, "syncNowBtn")}</button>}
                        <button type="button" className="sc-btn primary" onClick={() => { setSelectedOlt(o); setOnuTab("all"); setOnuQ(""); }}>{t(lang, "viewOnusBtn")}</button>
                        {canManage && <button type="button" className="sc-btn" onClick={() => openEditModal(o)}>{t(lang, "editBtn")}</button>}
                        {canManage && <button type="button" className="sc-btn" onClick={() => deleteOlt(o)}>{t(lang, "deleteBtn")}</button>}
                      </div>
                    </td>
                  </tr>
                ))}
                {olts.length === 0 && (
                  <tr>
                    <td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noOltAddedYet")}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="card">
            <h3>{t(lang, "oltAlertsTitle")}</h3>
            {alerts.length === 0 ? (
              <p style={{ color: "var(--muted)" }}>{t(lang, "noOltAlerts")}</p>
            ) : (
              <ul>
                {alerts.map((a) => {
                  const ak = `alert_${a.alertType}` as "alert_olt_down" | "alert_weak_signal" | "alert_power_drop_3db" | "alert_below_minus_25" | "alert_fiber_cut";
                  const label = t(lang, ak) === ak ? a.alertType : t(lang, ak);
                  return (
                    <li key={a.id}>
                      {label} ({new Date(a.createdAt).toLocaleString(lang === "bn" ? "bn-BD" : "en-GB")})
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      ) : (
        /* Part 3: ONU Table of selected OLT */
        <div>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 14 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <button type="button" className="sc-btn" onClick={() => setSelectedOlt(null)}>{t(lang, "backToOltsBtn")}</button>
              <h2>{selectedOlt.name} — {t(lang, "viewOnusBtn")}</h2>
            </div>
            {canManage && (
              <button type="button" className="sc-btn" onClick={() => syncNow(selectedOlt)}>{t(lang, "syncNowBtn")}</button>
            )}
          </div>

          <div className="toolbar" style={{ alignItems: "center" }}>
            <div style={{ display: "flex", gap: 6 }}>
              {(["all", "matched", "unmatched"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  className={`sc-btn ${onuTab === tab ? "primary" : ""}`}
                  onClick={() => setOnuTab(tab)}
                >
                  {tab === "all" ? t(lang, "allTab") : tab === "matched" ? t(lang, "matchedTab") : t(lang, "unmatchedTab")}
                </button>
              ))}
            </div>
            <input placeholder={t(lang, "onuSearchPlaceholder")} value={onuQ} onChange={(e) => setOnuQ(e.target.value)} />
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "ponCol")}</th>
                  <th>{t(lang, "onuIdCol")}</th>
                  <th>{t(lang, "onuMacSerialCol")}</th>
                  <th>{t(lang, "rxPowerCol")}</th>
                  <th>{t(lang, "runStateCol")}</th>
                  <th>PPPoE</th>
                  <th>{t(lang, "matchStateCol")}</th>
                </tr>
              </thead>
              <tbody>
                {onus.map((u) => {
                  const rxDisplay = fmtRxPower(u.rxPowerDbm, lang);
                  const isWeak = u.status === "online" && u.rxPowerDbm !== null && u.rxPowerDbm < -27 && rxDisplay !== "—";
                  return (
                    <tr key={u.id}>
                      <td>{u.ponPort}</td>
                      <td>{fmtNum(u.onuIndex, lang)}</td>
                      <td>{u.macAddress ?? u.serialNumber ?? "—"}</td>
                      <td>
                        {rxDisplay}
                        {isWeak && <span className="pill red" style={{ marginLeft: 6 }}>{t(lang, "weakLabel")}</span>}
                      </td>
                      <td>
                        <span className={`pill ${u.status === "online" ? "green" : "red"}`}>
                          {formatStatusLabel(u.status === "online" ? "online" : "offline", lang)}
                        </span>
                      </td>
                      <td>
                        {u.clientId && u.pppoeUsername ? (
                          <Link href={`/clients/profile/?id=${u.clientId}`} style={{ fontWeight: 700, color: "var(--green-600)" }}>
                            {u.pppoeUsername}
                          </Link>
                        ) : (
                          ""
                        )}
                      </td>
                      <td>
                        {u.clientId ? (
                          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                            <span className="pill green">{t(lang, "matchedLabel")}</span>
                            {canManage && (
                              <button type="button" className="sc-btn" onClick={async () => {
                                await api(`/v1/merchant/olts/onus/${u.id}/unlink`, { method: "POST" });
                                loadOnus(selectedOlt.id, onuTab, onuQ);
                              }}>{t(lang, "unlinkBtn")}</button>
                            )}
                          </div>
                        ) : (
                          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                            <span className="pill amber">{t(lang, "unmatchedLabel")}</span>
                            {canManage && (
                              <button type="button" className="sc-btn" onClick={() => { setLinkOnu(u); setClientSearch(""); setClientHits([]); }}>
                                {t(lang, "linkClientBtn")}
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {onus.length === 0 && (
                  <tr>
                    <td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Part 2: Add / Edit OLT Modal */}
      {modalOpen && (
        <div className="modal-backdrop" onClick={() => setModalOpen(false)}>
          <div className="modal-card" style={{ width: "min(520px, 96vw)" }} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginBottom: 12 }}>{editingOlt ? t(lang, "editOltTitle") : t(lang, "addOltBtn")}</h3>
            <form className="form" onSubmit={saveOlt}>
              <label>{t(lang, "nameCol")}<input required value={fName} onChange={(e) => setFName(e.target.value)} /></label>
              <label>{t(lang, "ipCol")}<input required value={fHost} onChange={(e) => { setFHost(e.target.value); setTestedStatus("unknown"); }} /></label>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <label>{t(lang, "snmpPortLabel")}<input type="number" required min={1} max={65535} value={fPort} onChange={(e) => { setFPort(e.target.value); setTestedStatus("unknown"); }} /></label>
                <label>{t(lang, "snmpCommunityLabel")}<input value={fCommunity} onChange={(e) => { setFCommunity(e.target.value); setTestedStatus("unknown"); }} placeholder="public" /></label>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <label>{t(lang, "mikrotikRouter")}
                  <select value={fRouterId} onChange={(e) => setFRouterId(e.target.value)}>
                    <option value="">—</option>
                    {routers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                  </select>
                </label>
                <label>{t(lang, "popLabel")}
                  <select value={fPopId} onChange={(e) => setFPopId(e.target.value)}>
                    <option value="">—</option>
                    {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </label>
              </div>

              {testBanner && (
                <div className={testBanner.ok ? "notice" : "error"} style={{ marginTop: 4 }}>
                  {testBanner.text}
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginTop: 8 }}>
                <button type="button" className="sc-btn" disabled={testing || !fHost.trim()} onClick={runTest}>
                  {testing ? t(lang, "testingSnmp") : t(lang, "testAndDetectBtn")}
                </button>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="sc-btn" onClick={() => setModalOpen(false)}>{t(lang, "cancel")}</button>
                  <button type="submit" className="sc-btn primary" disabled={saving || !fName.trim() || !fHost.trim()}>{saving ? t(lang, "saving") : t(lang, "save")}</button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Manual Link Client Modal */}
      {linkOnu && selectedOlt && (
        <div className="modal-backdrop" onClick={() => setLinkOnu(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginBottom: 10 }}>{t(lang, "linkClientBtn")}: {linkOnu.ponPort} #{linkOnu.onuIndex}</h3>
            <input placeholder={t(lang, "clientSearchPlaceholder")} value={clientSearch} onChange={(e) => setClientSearch(e.target.value)} style={{ width: "100%", marginBottom: 10 }} />
            <div style={{ display: "grid", gap: 6, maxHeight: 240, overflowY: "auto" }}>
              {clientHits.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className="sc-btn"
                  style={{ justifyContent: "flex-start" }}
                  onClick={async () => {
                    await api(`/v1/merchant/olts/onus/${linkOnu.id}/link`, { method: "POST", json: { clientId: c.id } });
                    setLinkOnu(null);
                    loadOnus(selectedOlt.id, onuTab, onuQ);
                  }}
                >
                  {c.code} · {c.name} ({c.pppoeUsername})
                </button>
              ))}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 10 }}>
              <button type="button" className="sc-btn" onClick={() => setLinkOnu(null)}>{t(lang, "cancel")}</button>
            </div>
          </div>
        </div>
      )}
    </Shell>
  );
}

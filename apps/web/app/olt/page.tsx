"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Fragment, Suspense, useCallback, useEffect, useState, type FormEvent } from "react";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { MacAddress } from "../../components/MacAddress";
import { OnuInfoModal } from "../../components/OnuInfoModal";
import { PasswordInput } from "../../components/PasswordInput";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime, formatNum, formatStatusLabel, formatTime, toBanglaDigits } from "../../lib/format";
import { t, tf, type Lang } from "../../lib/i18n";
import { downCauseText, offlineReasonText, rxGradeInfo, type OnuUser } from "../../lib/onu";
import { TableBox } from "../../components/TableBox";

interface OltSummary {
  totalOlts: number;
  totalOnus: number;
  onlineOnus: number;
  offlineOnus: number;
  unknownOnus: number;
  weakSignals: number;
  extraOnus?: number;
  staleOnus?: number;
}

const OLT_TYPES = [
  { key: "vsol_epon_type1", name: "VSOL EPON (Type 1)" },
  { key: "vsol_epon_type2", name: "VSOL EPON (Type 2)" },
  { key: "bdcom_epon", name: "BDCOM EPON" },
  { key: "corelink_epon", name: "Corelink EPON" },
  { key: "cdata_epon", name: "C-Data EPON" },
] as const;
type OltDriver = "auto" | (typeof OLT_TYPES)[number]["key"];
const oltTypeName = (key: string | null | undefined) => OLT_TYPES.find((x) => x.key === key)?.name ?? null;

interface OltRow {
  /** Set when the OLT belongs to a reseller. */
  resellerId?: string | null;
  resellerName?: string | null;
  id: string;
  name: string;
  host: string;
  snmpPort: number;
  connectionMethod: "auto" | "snmp" | "telnet";
  driver: OltDriver;
  detectedDriver: OltDriver | null;
  username: string | null;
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
  lastSuccessfulSyncAt?: string | null;
  isStale?: boolean;
  staleOnus?: number;
  extraOnus?: number;
  writeVerified?: boolean;
  lastSyncStatus: "never" | "done" | "failed";
  lastSyncError: string | null;
  ponPortsCount: number;
  onlineOnus: number;
  totalOnus: number;
  unknownOnus: number;
}

interface OnuRow {
  id: string;
  ponPort: string;
  onuIndex: number;
  macAddress: string | null;
  serialNumber: string | null;
  vendor: string;
  vlan: number | null;
  ipAddress: string | null;
  status: string;
  runState: "online" | "offline" | "unknown";
  rxPowerDbm: number | null;
  txPowerDbm: number | null;
  weakSignal: boolean;
  distanceMeters: number | null;
  voltageV?: number | null;
  temperatureC?: number | null;
  onuModel?: string | null;
  routerMac?: string | null;
  routerVendor?: string | null;
  matchSource?: string | null;
  offlineReason?: string | null;
  isExtraUser?: boolean;
  cpeMacs?: string[];
  disabledOnOlt?: boolean;
  downCause: string | null;
  clientId: string | null;
  users: OnuUser[];
}

interface OpticalPoint {
  granularity: "raw" | "hourly";
  rxPowerDbm: number | null;
  txPowerDbm: number | null;
  recordedAt: string;
}

interface ProbeStages {
  reachable: { ok: boolean; detail: string };
  auth: { ok: boolean; detail: string };
  detect: { ok: boolean; detail: string };
  onus: { ok: boolean; count: number; detail: string };
}

function fmtRxPower(rx: number | null, lang: Lang): string {
  if (rx === null || rx === 0 || rx <= -45 || rx >= 10) return "—";
  return lang === "bn" ? `${toBanglaDigits(rx)} dBm` : `${rx} dBm`;
}

function OltPageInner() {
  const { lang, me } = useAppShell();
  const searchParams = useSearchParams();
  const tabParam = searchParams.get("tab");
  const targetOltId = searchParams.get("oltId");
  const targetOnuId = searchParams.get("onuId");
  const [olts, setOlts] = useState<OltRow[]>([]);
  const [summary, setSummary] = useState<OltSummary>({
    totalOlts: 0,
    totalOnus: 0,
    onlineOnus: 0,
    offlineOnus: 0,
    unknownOnus: 0,
    weakSignals: 0,
  });
  const [alerts, setAlerts] = useState<{ id: string; oltName?: string; ponPort?: string; onuSerial?: string; alertType: string; messageKey: string; createdAt: string }[]>([]);
  const [routers, setRouters] = useState<{ id: string; name: string }[]>([]);
  const [pops, setPops] = useState<{ id: string; name: string }[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErrText] = useState<string | null>(null);
  /** The OLT whose saved SNMP community was refused; its error gets a button to the right field. */
  const [badCommunity, setBadCommunity] = useState<OltRow | null>(null);
  const setErr = (text: string | null, olt: OltRow | null = null) => {
    setErrText(text);
    setBadCommunity(olt);
  };

  // Add / Edit OLT Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingOlt, setEditingOlt] = useState<OltRow | null>(null);
  const [fName, setFName] = useState("");
  const [fRouterId, setFRouterId] = useState("");
  const [fHost, setFHost] = useState("");
  const [fPort, setFPort] = useState("161");
  const [fUsername, setFUsername] = useState("");
  const [fPassword, setFPassword] = useState("");
  const [fCommunity, setFCommunity] = useState("public");
  const [fMethod, setFMethod] = useState<"auto" | "snmp" | "telnet">("auto");
  const [fDriver, setFDriver] = useState<OltDriver>("auto");
  const [fPopId, setFPopId] = useState("");
  const [testedStatus, setTestedStatus] = useState<"unknown" | "online" | "failed">("unknown");
  const [detectedObjId, setDetectedObjId] = useState<string | null>(null);
  const [detectedDescr, setDetectedDescr] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [stages, setStages] = useState<ProbeStages | null>(null);
  const [testBanner, setTestBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  // ONU View state
  const [selectedOlt, setSelectedOlt] = useState<OltRow | null>(null);
  const [onuTab, setOnuTab] = useState<"all" | "matched" | "unmatched" | "extra">("all");
  const [onuQ, setOnuQ] = useState("");
  const [onus, setOnus] = useState<OnuRow[]>([]);
  const [onuMeta, setOnuMeta] = useState<{ extraCount: number; activeCount: number; isStale: boolean; lastSuccessfulSyncAt: string | null }>({
    extraCount: 0, activeCount: 0, isStale: false, lastSuccessfulSyncAt: null,
  });
  const [infoOnu, setInfoOnu] = useState<{ id: string; askReboot: boolean } | null>(null);
  const [expandedOnuId, setExpandedOnuId] = useState<string | null>(null);
  const [onuHistory, setOnuHistory] = useState<OpticalPoint[]>([]);

  // Manual Link Client modal
  const [linkOnu, setLinkOnu] = useState<OnuRow | null>(null);
  const [clientSearch, setClientSearch] = useState("");
  const [clientHits, setClientHits] = useState<{ id: string; code: string; name: string; pppoeUsername: string }[]>([]);

  const loadOlts = useCallback(() => {
    api<{ items: OltRow[]; summary?: OltSummary }>("/v1/merchant/olts")
      .then((r) => {
        setOlts(r.items);
        if (r.summary) setSummary(r.summary);
      })
      .catch(() => {});
    api<{ items: typeof alerts }>("/v1/merchant/olts/alerts").then((r) => setAlerts(r.items)).catch(() => {});
  }, []);

  useEffect(() => {
    if (olts.length === 0) return;
    if (targetOltId) {
      const found = olts.find((x) => x.id === targetOltId);
      if (found) setSelectedOlt(found);
    } else if (tabParam === "users" || tabParam === "extra") {
      setSelectedOlt((prev) => prev ?? olts[0]);
      setOnuTab(tabParam === "extra" ? "extra" : "all");
    } else {
      setSelectedOlt(null);
    }
    if (targetOnuId) setExpandedOnuId(targetOnuId);
  }, [tabParam, targetOltId, targetOnuId, olts]);

  useEffect(() => {
    loadOlts();
    api<{ items: typeof routers }>("/v1/merchant/routers").then((r) => setRouters(r.items)).catch(() => {});
    api<{ pops: typeof pops }>("/v1/merchant/hierarchy/options").then((r) => setPops(r.pops)).catch(() => {});
  }, [loadOlts]);

  const loadOnus = useCallback((oltId: string, tab: typeof onuTab, q: string) => {
    const params = new URLSearchParams();
    if (tab === "matched") params.set("matched", "true");
    else if (tab === "unmatched") params.set("matched", "false");
    else if (tab === "extra") params.set("extra", "true");
    if (q.trim()) params.set("q", q.trim());
    api<{
      items: OnuRow[];
      extraCount?: number;
      activeCount?: number;
      isStale?: boolean;
      lastSuccessfulSyncAt?: string | null;
      }>(`/v1/merchant/olts/${oltId}/onus?${params}`).then((r) => {
      setOnus(r.items);
      setOnuMeta({
        extraCount: r.extraCount ?? 0,
        activeCount: r.activeCount ?? 0,
        isStale: Boolean(r.isStale),
        lastSuccessfulSyncAt: r.lastSuccessfulSyncAt ?? null,
      });
    }).catch(() => {});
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
    setFRouterId(routers[0]?.id ?? "");
    setFHost("");
    setFPort("161");
    setFUsername("");
    setFPassword("");
    setFCommunity("public");
    setFMethod("auto");
    setFDriver("auto");
    setFPopId("");
    setTestedStatus("unknown");
    setDetectedObjId(null);
    setDetectedDescr(null);
    setStages(null);
    setTestBanner(null);
    setModalOpen(true);
  };

  const openEditModal = (o: OltRow) => {
    setEditingOlt(o);
    setFName(o.name);
    setFRouterId(o.routerId ?? routers[0]?.id ?? "");
    setFHost(o.host);
    setFPort(String(o.snmpPort));
    setFUsername(o.username ?? "");
    setFPassword("");
    setFCommunity("");
    setFMethod(o.connectionMethod ?? "auto");
    setFDriver(o.driver ?? "auto");
    setFPopId(o.popId ?? "");
    setTestedStatus(o.status === "online" ? "online" : o.status === "failed" ? "failed" : "unknown");
    setDetectedObjId(o.sysObjectId);
    setDetectedDescr(o.sysDescr);
    setStages(null);
    setTestBanner(null);
    setModalOpen(true);
  };

  const runTest = async () => {
    setTesting(true);
    setTestBanner(null);
    setStages(null);
    try {
      const res = await api<{
        ok: boolean;
        status: "online" | "failed";
        brand?: string;
        model?: string | null;
        ponType?: string;
        sysDescr?: string | null;
        sysObjectId?: string | null;
        verified?: boolean;
        detail?: string;
        reasonKey?: string;
        foundAt?: { host: string; port: number };
        stages?: ProbeStages;
      }>("/v1/merchant/olts/test", {
        method: "POST",
        json: {
          host: fHost.trim(),
          port: Number(fPort) || (fMethod === "telnet" ? 23 : 161),
          method: fMethod,
          driver: fDriver,
          username: fUsername.trim() || undefined,
          password: fPassword || undefined,
          community: fMethod !== "telnet" ? fCommunity.trim() || undefined : undefined,
          routerId: fRouterId || undefined,
          oltId: editingOlt?.id,
        },
      });
      if (res.stages) setStages(res.stages);
      if (res.ok) {
        setTestedStatus("online");
        setDetectedObjId(res.sysObjectId ?? null);
        setDetectedDescr(res.sysDescr ?? null);
        const brandText = res.brand ? `${res.brand}${res.ponType ? ` (${res.ponType.toUpperCase()})` : ""}${res.verified ? "" : ` — ${t(lang, "unverifiedVendorBadge")}`}` : "";
        const at = res.foundAt ? ` · ${tf(lang, "olt_foundAt", { addr: `${res.foundAt.host}:${res.foundAt.port}` })}` : "";
        if (res.foundAt) {
          setFHost(res.foundAt.host);
          setFPort(String(res.foundAt.port));
        }
        setTestBanner({ ok: true, text: `${t(lang, "snmpOnlineMsg")}${brandText ? ` · ${brandText}` : ""}${at}` });
      } else {
        setTestedStatus("failed");
        setTestBanner({ ok: false, text: syncErrorText(res.reasonKey, res.detail) });
      }
    } catch (ex) {
      setTestedStatus("failed");
      setTestBanner({ ok: false, text: errText(lang, ex) });
    } finally {
      setTesting(false);
    }
  };

  const saveOlt = async (e: FormEvent) => {
    e.preventDefault();
    if (!fRouterId) {
      setErr(t(lang, "mikrotikRouter"));
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      const portNum = Number(fPort) || (fMethod === "telnet" ? 23 : 161);
      if (editingOlt) {
        await api(`/v1/merchant/olts/${editingOlt.id}`, {
          method: "PATCH",
          json: {
            name: fName.trim(),
            host: fHost.trim(),
            port: portNum,
            connectionMethod: fMethod,
            driver: fDriver,
            username: fUsername.trim() || null,
            ...(fPassword ? { password: fPassword } : {}),
            ...(fMethod !== "telnet" && fCommunity.trim() ? { community: fCommunity.trim() } : {}),
            routerId: fRouterId,
            popId: fPopId || null,
            status: testedStatus,
          },
        });
        // Use the new details at once instead of leaving the old result on the list.
        void syncNow({ ...editingOlt, name: fName.trim() });
      } else {
        const res = await api<{ id: string; lastSyncStatus?: string; lastSyncError?: string | null; lastSyncReason?: string | null }>("/v1/merchant/olts", {
          method: "POST",
          json: {
            name: fName.trim(),
            host: fHost.trim(),
            port: portNum,
            connectionMethod: fMethod,
            driver: fDriver,
            username: fUsername.trim() || null,
            password: fPassword || null,
            community: fCommunity.trim() || "public",
            routerId: fRouterId,
            popId: fPopId || null,
            status: testedStatus,
            sysObjectId: detectedObjId,
            sysDescr: detectedDescr,
          },
        });
        if (res.lastSyncStatus === "failed") {
          setErr(`${fName.trim()}: ${t(lang, "syncFailedLabel")} — ${syncErrorText(res.lastSyncReason, res.lastSyncError ?? undefined)}`);
        }
      }
      setModalOpen(false);
      loadOlts();
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setSaving(false);
    }
  };

  const testSavedOlt = async (o: OltRow) => {
    setMsg(null);
    setErr(null);
    try {
      const res = await api<{ ok: boolean; brand?: string; detail?: string; reasonKey?: string }>(`/v1/merchant/olts/${o.id}/test`, { method: "POST" });
      if (res.ok) setMsg(`${o.name}: ${t(lang, "snmpOnlineMsg")} (${res.brand ?? ""})`);
      else setErr(`${o.name}: ${syncErrorText(res.reasonKey, res.detail)}`, res.reasonKey === "olt_no_snmp_answer" ? o : null);
      loadOlts();
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const syncNow = async (o: OltRow) => {
    setMsg(null);
    setErr(null);
    try {
      const res = await api<{ ok: boolean; found?: number; newCount?: number; goneCount?: number; syncedAt?: string; error?: string; reasonKey?: string | null }>(
        `/v1/merchant/olts/${o.id}/sync-now`,
        { method: "POST" },
      );
      if (res.ok) {
        const timeStr = res.syncedAt ? formatTime(res.syncedAt, lang) : "";
        setMsg(
          `${o.name}: ${t(lang, "syncedAtResult")} ${timeStr} · ${t(lang, "foundLabel")}: ${formatNum(res.found ?? 0, lang)} · ${t(lang, "newOnusLabel")}: ${formatNum(res.newCount ?? 0, lang)} · ${t(lang, "goneOnusLabel")}: ${formatNum(res.goneCount ?? 0, lang)}`,
        );
      } else {
        setErr(`${o.name}: ${t(lang, "syncFailedLabel")} — ${syncErrorText(res.reasonKey, res.error)}`, res.reasonKey === "olt_no_snmp_answer" ? o : null);
      }
      loadOlts();
      if (selectedOlt?.id === o.id) loadOnus(o.id, onuTab, onuQ);
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("alerts-updated"));
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const deleteOlt = async (o: OltRow) => {
    if (!window.confirm(`${o.name}: ${t(lang, "confirmDeleteOlt")}`)) return;
    await api(`/v1/merchant/olts/${o.id}`, { method: "DELETE" });
    if (selectedOlt?.id === o.id) setSelectedOlt(null);
    loadOlts();
  };

  const toggleOnuHistory = async (onuId: string) => {
    if (expandedOnuId === onuId) {
      setExpandedOnuId(null);
      setOnuHistory([]);
      return;
    }
    setExpandedOnuId(onuId);
    const res = await api<{ items: OpticalPoint[] }>(`/v1/merchant/olts/onus/${onuId}/history`).catch(() => ({ items: [] }));
    setOnuHistory(res.items);
  };

  const syncErrorText = (key: string | null | undefined, detail: string | undefined) => {
    if (key === "onu_table_empty") return t(lang, "oltErr_onu_table_empty");
    if (key === "onu_status_missing") return t(lang, "oltErr_onu_status_missing");
    if (key === "unsupported_model") return t(lang, "oltErr_unsupported_model");
    if (key === "needs_snmp") return t(lang, "oltErr_needs_snmp");
    if (key === "unreachable") return t(lang, "olt_checkAddress");
    if (key === "olt_no_snmp_answer") return t(lang, "olt_noSnmpAnswer");
    if (key === "olt_needs_forward") return t(lang, "olt_needsForward");
    if (key === "olt_router_no_ping") return t(lang, "olt_routerNoPing");
    return detail ?? t(lang, "snmpOfflineMsg");
  };

  const oltStatusClass = (s: string) => {
    if (s === "online") return "green";
    if (s === "offline" || s === "failed") return "red";
    return "amber"; // unknown = grey/yellow, never red
  };

  const canManage = !me || me.role === "merchant" || me.permissions.includes("olt.manage");
  const isReseller = ["reseller", "sub_reseller", "retailer"].includes(me?.role ?? "");
  const canOnuControl = !me || me.role === "merchant" || me.permissions.includes("olt.onu_control");

  return (
    <Shell>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && (
        <div className="error" style={{ marginBottom: 12, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <span style={{ flex: "1 1 300px" }}>{err}</span>
          {badCommunity && canManage && (
            <button
              type="button"
              className="sc-btn primary"
              onClick={() => {
                openEditModal(badCommunity);
                setTimeout(() => document.getElementById("olt-community")?.focus(), 50);
              }}
            >
              {t(lang, "olt_enterCommunity")}
            </button>
          )}
        </div>
      )}

      {!selectedOlt ? (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
            <h2 style={{ margin: 0 }}>{t(lang, "oltTitle")}</h2>
            {canManage && (
              <span style={{ display: "inline-flex", gap: 8 }}>
                <SectionTrash section="olt" lang={lang} onRestored={loadOlts} />
                <button type="button" className="sc-btn primary" onClick={openAddModal}>{t(lang, "addOltBtn")}</button>
              </span>
            )}
          </div>

          {/* Part 1: Summary Numbers */}
          <div className="stats" style={{ marginBottom: 16 }}>
            <div className="stat"><div className="k">{t(lang, "totalOltCard")}</div><div className="v">{formatNum(summary.totalOlts, lang)}</div></div>
            <div className="stat"><div className="k">{t(lang, "totalOnuCard")}</div><div className="v">{formatNum(summary.totalOnus, lang)}</div></div>
            <div className="stat"><div className="k">{t(lang, "onuOnlineCard")}</div><div className="v" style={{ color: "var(--green-600)" }}>{formatNum(summary.onlineOnus, lang)}</div></div>
            <div className="stat"><div className="k">{t(lang, "onuOfflineCard")}</div><div className="v" style={{ color: "var(--red)" }}>{formatNum(summary.offlineOnus, lang)}</div></div>
            <div className="stat"><div className="k">{t(lang, "unknownCard")}</div><div className="v" style={{ color: "var(--amber)" }}>{formatNum(summary.unknownOnus, lang)}</div></div>
            <div className="stat"><div className="k">{t(lang, "weakSignalCard")}</div><div className="v" style={{ color: "var(--red)" }}>{formatNum(summary.weakSignals, lang)}</div></div>
            <div className="stat"><div className="k">{t(lang, "extraUsersLabel")}</div><div className="v" style={{ color: "var(--amber)" }}>{formatNum(summary.extraOnus ?? 0, lang)}</div></div>
          </div>

          <TableBox style={{ marginBottom: 16 }}>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "nameCol")}</th>
                  <th>{t(lang, "underMikrotikCol")}</th>
                  <th>IP : {t(lang, "oltPortLabel")}</th>
                  <th>{t(lang, "brandModelCol")}</th>
                  <th>{t(lang, "oltTypeCol")}</th>
                  <th>{t(lang, "connMethodCol")}</th>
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
                    <td><strong>{o.name}</strong>{o.resellerName && !isReseller && <div className="hint">{o.resellerName}</div>}</td>
                    <td>{o.routerName ?? "—"}</td>
                    <td><code>{o.host}:{formatNum(o.snmpPort, lang)}</code></td>
                    <td>
                      {o.brand === "generic" ? (
                        <span>{t(lang, "unverifiedVendorBadge")}</span>
                      ) : (
                        <span>{oltTypeName(o.detectedDriver) ?? o.brand}</span>
                      )}
                    </td>
                    <td>{(o.ponType || "epon").toUpperCase()}</td>
                    <td>{(o.connectionMethod || "auto").toUpperCase()}</td>
                    <td>
                      <span className={`pill ${oltStatusClass(o.status)}`}>
                        {formatStatusLabel(o.status, lang)}
                      </span>
                      {o.isStale && (
                        <div style={{ marginTop: 4 }}>
                          <span className="pill amber">{t(lang, "staleWarningLabel")}</span>
                        </div>
                      )}
                    </td>
                    <td>{formatNum(o.ponPortsCount, lang)}</td>
                    <td>
                      {o.status !== "online" ? (
                        <span className="pill amber">{formatNum(o.unknownOnus, lang)} {t(lang, "unknownCard")}</span>
                      ) : (
                        <span>{formatNum(o.onlineOnus, lang)} / {formatNum(o.totalOnus, lang)}</span>
                      )}
                    </td>
                    <td>
                      {o.lastSyncAt ? formatDateTime(o.lastSyncAt, lang) : "—"}
                      {o.lastSyncStatus === "failed" && (
                        <div style={{ fontSize: 11.5, color: "var(--red)" }} title={o.lastSyncError ?? undefined}>
                          {t(lang, "syncFailedLabel")}
                          {canManage && (
                            <button type="button" className="sc-btn" style={{ marginLeft: 6, padding: "2px 6px", fontSize: 11 }} onClick={() => syncNow(o)}>
                              {t(lang, "retrySyncBtn")}
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                    <td>
                      <div style={{ display: "flex", gap: 6, flexWrap: "nowrap" }}>
                        {canManage && <button type="button" className="sc-btn" onClick={() => syncNow(o)}>{t(lang, "syncNowBtn")}</button>}
                        <button type="button" className="sc-btn" onClick={() => testSavedOlt(o)}>{t(lang, "oltTestBtn")}</button>
                        <button type="button" className="sc-btn primary" onClick={() => { setSelectedOlt(o); setOnuTab("all"); setOnuQ(""); setExpandedOnuId(null); }}>{t(lang, "viewOnusBtn")}</button>
                        {canManage && <button type="button" className="sc-btn" onClick={() => openEditModal(o)}>{t(lang, "editBtn")}</button>}
                        {canManage && <button type="button" className="sc-btn" style={{ color: "var(--red)" }} onClick={() => deleteOlt(o)}>{t(lang, "deleteBtn")}</button>}
                      </div>
                    </td>
                  </tr>
                ))}
                {olts.length === 0 && (
                  <tr>
                    <td colSpan={11} style={{ color: "var(--muted)" }}>{t(lang, "noOltAddedYet")}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </TableBox>

          <div className="card">
            <h3>{t(lang, "oltAlertsTitle")}</h3>
            {alerts.length === 0 ? (
              <p style={{ color: "var(--muted)" }}>{t(lang, "noOltAlerts")}</p>
            ) : (
              <ul>
                {alerts.map((a) => {
                  const ak = `alert_${a.alertType}` as "alert_olt_down" | "alert_weak_signal" | "alert_power_drop_3db" | "alert_below_minus_25" | "alert_fiber_cut" | "alert_login_failed";
                  const label = t(lang, ak) === ak ? a.alertType : t(lang, ak);
                  return (
                    <li key={a.id}>
                      <strong>{a.oltName ?? "OLT"}</strong> · {label}{a.ponPort ? ` (${a.ponPort})` : ""}{a.onuSerial ? ` [${a.onuSerial}]` : ""} —{" "}
                      {formatDateTime(a.createdAt, lang)}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      ) : (
        /* Part 4 & 5: ONU Table of selected OLT */
        <div>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 14 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <button type="button" className="sc-btn" onClick={() => setSelectedOlt(null)}>{t(lang, "backToOltsBtn")}</button>
              <h2>{selectedOlt.name} — {t(lang, "viewOnusBtn")}</h2>
              {onuMeta.isStale && (
                <span className="pill amber">
                  {t(lang, "staleWarningLabel")}: {onuMeta.lastSuccessfulSyncAt ? formatDateTime(onuMeta.lastSuccessfulSyncAt, lang) : "—"}
                </span>
              )}
            </div>
            {canManage && (
              <button type="button" className="sc-btn" onClick={() => syncNow(selectedOlt)}>{t(lang, "syncNowBtn")}</button>
            )}
          </div>

          <div className="toolbar" style={{ alignItems: "center" }}>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {(["all", "matched", "unmatched", "extra"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  className={`sc-btn ${onuTab === tab ? "primary" : ""}`}
                  onClick={() => setOnuTab(tab)}
                >
                  {tab === "all"
                    ? t(lang, "allClientsTab")
                    : tab === "matched"
                    ? t(lang, "matchedTab")
                    : tab === "unmatched"
                    ? t(lang, "unmatchedTab")
                    : `${t(lang, "oltExtraUsersTab")} (${formatNum(onuMeta.extraCount, lang)})`}
                </button>
              ))}
            </div>
            <input type="search" placeholder={t(lang, "onuSearchPlaceholder")} value={onuQ} onChange={(e) => setOnuQ(e.target.value)} />
          </div>

          <TableBox>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "ponCol")}</th>
                  <th>{t(lang, "onuIdCol")}</th>
                  <th>{t(lang, "onuMacSerialCol")}</th>
                  <th>{t(lang, "onuModelCol")}</th>
                  <th>{t(lang, "routerMacCol")}</th>
                  <th>{t(lang, "distanceCol")}</th>
                  <th>{t(lang, "rxPowerCol")}</th>
                  <th>{t(lang, "txPowerCol")}</th>
                  <th>{t(lang, "runStateCol")}</th>
                  <th>{t(lang, "pppoeCol")}</th>
                  <th>{t(lang, "offlineReasonCol")}</th>
                  <th>{t(lang, "matchStateCol")}</th>
                </tr>
              </thead>
              <tbody>
                {onus.map((u) => {
                  const rxDisplay = fmtRxPower(u.rxPowerDbm, lang);
                  const rxGrade = rxGradeInfo(u.rxPowerDbm, lang);
                  const isExp = expandedOnuId === u.id;
                  return (
                    <Fragment key={u.id}>
                      <tr>
                        <td>{u.ponPort}</td>
                        <td>{formatNum(u.onuIndex, lang)}</td>
                        <td>
                          {u.macAddress ? <MacAddress mac={u.macAddress} lang={lang} /> : (u.serialNumber ?? "—")}
                          <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{u.vendor} · VLAN {u.vlan ?? "—"}</div>
                        </td>
                        <td>{u.onuModel ?? "—"}</td>
                        <td>
                          <MacAddress mac={u.routerMac} lang={lang} />
                          {u.routerVendor && <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{u.routerVendor}</div>}
                          {(u.cpeMacs?.length ?? 0) > 1 && (
                            <div style={{ fontSize: 11.5, color: "var(--muted)" }} title={u.cpeMacs!.join("\n")}>
                              {t(lang, "cpeDevicesLabel")}: {formatNum(u.cpeMacs!.length, lang)}
                            </div>
                          )}
                        </td>
                        <td style={{ fontSize: 12 }}>
                          <div>{u.distanceMeters != null ? `${formatNum(u.distanceMeters, lang)} m` : "—"}</div>
                          {(u.voltageV != null || u.temperatureC != null) && (
                            <div style={{ color: "var(--muted)" }}>
                              {u.voltageV != null ? `${formatNum(u.voltageV, lang)}V` : ""}{u.temperatureC != null ? ` · ${formatNum(u.temperatureC, lang)}°C` : ""}
                            </div>
                          )}
                        </td>
                        <td>
                          {rxDisplay}
                          {rxGrade && <span className={`pill ${rxGrade.cls}`} style={{ marginLeft: 6 }}>{rxGrade.label}</span>}
                        </td>
                        <td>{fmtRxPower(u.txPowerDbm, lang)}</td>
                        <td>
                          <span className={`pill ${u.runState === "online" ? "green" : u.runState === "unknown" ? "amber" : "red"}`}>
                            {formatStatusLabel(u.runState, lang)}
                          </span>
                        </td>
                        <td>
                          {u.users.length === 0 && "—"}
                          {u.users.map((x, i) => (
                            <div key={x.pppoeUsername ?? i} style={{ marginTop: i ? 6 : 0 }}>
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 700 }}>
                                <ClientStatusDot online={x.online} lang={lang} />
                                {x.clientId ? <Link href={`/clients/profile/?id=${x.clientId}`} style={{ color: "var(--ink)" }}>{x.pppoeUsername}</Link> : x.pppoeUsername}
                              </span>
                              <div style={{ fontSize: 11.5, color: "var(--muted)" }}>
                                {x.clientId ? `${x.clientCode} · ${x.clientName}` : t(lang, "laser_notAdded")}{x.ipAddress ? ` · ${x.ipAddress}` : ""}
                              </div>
                            </div>
                          ))}
                          {u.isExtraUser && <span className="pill amber" style={{ marginLeft: 6 }}>{t(lang, "oltExtraUsersTab")}</span>}
                          {u.disabledOnOlt && <span className="pill red" style={{ marginLeft: 6 }}>{t(lang, "disabledOnOltBadge")}</span>}
                        </td>
                        <td>{u.runState === "online" ? "—" : u.runState === "unknown" ? downCauseText(u.downCause, lang) : offlineReasonText(u.offlineReason, u.downCause, lang)}</td>
                        <td>
                          <div className="row-actions">
                            {u.clientId ? (
                              <>
                                <span className="pill green">{t(lang, "matchedLabel")}</span>
                                {/* A link found from the router's address would come straight back. */}
                                {canManage && u.matchSource === "manual" && (
                                  <button type="button" className="sc-btn" onClick={async () => {
                                    await api(`/v1/merchant/olts/onus/${u.id}/unlink`, { method: "POST" });
                                    loadOnus(selectedOlt.id, onuTab, onuQ);
                                  }}>{t(lang, "unlinkBtn")}</button>
                                )}
                              </>
                            ) : (
                              <>
                                <span className="pill amber">{t(lang, "unmatchedLabel")}</span>
                                {canManage && (
                                  <button type="button" className="sc-btn" onClick={() => { setLinkOnu(u); setClientSearch(""); setClientHits([]); }}>
                                    {t(lang, "linkClientBtn")}
                                  </button>
                                )}
                              </>
                            )}
                            <button type="button" className="sc-btn" onClick={() => setInfoOnu({ id: u.id, askReboot: false })}>
                              {t(lang, "laser_title")}
                            </button>
                            {canOnuControl && u.runState === "online" && (
                              <button type="button" className="sc-btn" onClick={() => setInfoOnu({ id: u.id, askReboot: true })}>
                                {t(lang, "onuRebootBtn")}
                              </button>
                            )}
                            <button type="button" className="sc-btn" onClick={() => toggleOnuHistory(u.id)}>
                              {t(lang, "historyBtn")}
                            </button>
                          </div>
                        </td>
                      </tr>
                      {isExp && (
                        <tr key={`${u.id}-hist`}>
                          <td colSpan={12} style={{ background: "var(--surface2)" }}>
                            <strong style={{ fontSize: 13 }}>{t(lang, "opticalHistoryTitle")}</strong>
                            {onuHistory.length === 0 ? (
                              <span style={{ marginLeft: 10, color: "var(--muted)", fontSize: 12.5 }}>{t(lang, "noData")}</span>
                            ) : (
                              <div className="bars" style={{ marginTop: 8, height: 70 }}>
                                {onuHistory.slice(-24).map((pt, idx) => {
                                  const rx = pt.rxPowerDbm ?? -40;
                                  const h = Math.max(8, Math.min(64, Math.round((45 + rx) * 2)));
                                  return (
                                    <div key={idx} style={{ flex: 1 }} title={`${formatDateTime(pt.recordedAt, lang)} · Rx: ${formatNum(rx, lang)} dBm`}>
                                      <div className="bar" style={{ height: `${h}px`, background: rx < -27 ? "var(--red)" : undefined }} />
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
                {onus.length === 0 && (
                  <tr>
                    <td colSpan={12} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {/* Part 2: Add / Edit OLT Modal */}
      {modalOpen && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(560px, 96vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{editingOlt ? t(lang, "editOltTitle") : t(lang, "addOltBtn")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setModalOpen(false)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={saveOlt}>
              <label>{t(lang, "nameCol")} *<input required value={fName} onChange={(e) => setFName(e.target.value)} /></label>
              <label>{t(lang, "mikrotikRouter")} *
                <select required value={fRouterId} onChange={(e) => setFRouterId(e.target.value)}>
                  <option value="">{t(lang, "selectShort")}</option>
                  {routers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </select>
              </label>
              <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 10 }}>
                <label>{t(lang, "ipCol")} *<input required value={fHost} onChange={(e) => { setFHost(e.target.value); setTestedStatus("unknown"); }} /></label>
                <label>{t(lang, "oltPortLabel")} *<input type="number" required min={1} max={65535} value={fPort} onChange={(e) => { setFPort(e.target.value); setTestedStatus("unknown"); }} /></label>
              </div>
              {fMethod !== "telnet" && (
                <label>{t(lang, "snmpCommunityLabel")}
                  <input
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={128}
                    id="olt-community"
              value={fCommunity}
                    onChange={(e) => { setFCommunity(e.target.value); setTestedStatus("unknown"); }}
                    placeholder={editingOlt ? t(lang, "keepPassPlaceholder") : "public"}
                  />
                  <span style={{ color: "var(--muted)", fontSize: 12.5, fontWeight: 400 }}>{t(lang, "olt_communityHint")}</span>
                </label>
              )}
              {fMethod !== "snmp" && (
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <label>{t(lang, "routerUserLabel")}<input autoComplete="off" value={fUsername} onChange={(e) => setFUsername(e.target.value)} /></label>
                  <label>{t(lang, "routerPassLabel")}<PasswordInput value={fPassword} onChange={(e) => { setFPassword(e.target.value); setTestedStatus("unknown"); }} placeholder={editingOlt ? t(lang, "keepPassPlaceholder") : ""} /></label>
                </div>
              )}
              <label>{t(lang, "oltModelTypeLabel")}
                <select value={fDriver} onChange={(e) => { setFDriver(e.target.value as OltDriver); setTestedStatus("unknown"); }}>
                  <option value="auto">{t(lang, "oltModelAutoOpt")}</option>
                  {OLT_TYPES.map((x) => <option key={x.key} value={x.key}>{x.name}</option>)}
                </select>
              </label>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <label>{t(lang, "connMethodLabel")}
                  <select value={fMethod} onChange={(e) => {
                    const m = e.target.value as "auto" | "snmp" | "telnet";
                    setFMethod(m);
                    if (!editingOlt) setFPort(m === "telnet" ? "23" : "161");
                  }}>
                    <option value="auto">{t(lang, "connAutoOpt")}</option>
                    <option value="snmp">SNMP</option>
                    <option value="telnet">Telnet</option>
                  </select>
                </label>
                <label>{t(lang, "popLabel")}
                  <select value={pops.length === 1 && isReseller ? pops[0]!.id : fPopId} disabled={isReseller} onChange={(e) => setFPopId(e.target.value)}>
                    <option value="">—</option>
                    {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </label>
              </div>

              {stages && (
                <div style={{ fontSize: 12.5, padding: 10, border: "1px solid var(--line)", borderRadius: 8, display: "grid", gap: 4 }}>
                  <div>{stages.reachable.ok ? "✓" : "✕"} <strong>{t(lang, "stageReachable")}</strong>: {stages.reachable.detail}</div>
                  <div>{stages.auth.ok ? "✓" : "✕"} <strong>{t(lang, "stageLogin")}</strong>: {stages.auth.detail}</div>
                  <div>{stages.detect.ok ? "✓" : "✕"} <strong>{t(lang, "stageDetect")}</strong>: {stages.detect.detail}</div>
                  <div>{stages.onus.ok ? "✓" : "✕"} <strong>{t(lang, "stageOnus")}</strong>: {formatNum(stages.onus.count, lang)} — {stages.onus.detail}</div>
                </div>
              )}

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
                  <button type="submit" className="sc-btn primary" disabled={saving || !fName.trim() || !fHost.trim() || !fRouterId}>
                    {saving ? t(lang, "saving") : t(lang, "submitRouterBtn")}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Manual Link Client Modal */}
      {linkOnu && selectedOlt && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "linkClientBtn")}: {linkOnu.ponPort} #{formatNum(linkOnu.onuIndex, lang)}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setLinkOnu(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <input type="search" placeholder={t(lang, "clientSearchPlaceholder")} value={clientSearch} onChange={(e) => setClientSearch(e.target.value)} style={{ width: "100%", marginBottom: 10 }} />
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

      {infoOnu && (
        <OnuInfoModal
          key={infoOnu.id}
          onuId={infoOnu.id}
          askReboot={infoOnu.askReboot}
          mayControl={canOnuControl}
          lang={lang}
          onClose={() => setInfoOnu(null)}
        />
      )}
    </Shell>
  );
}

export default function OltPage() {
  return (
    <Suspense fallback={null}>
      <OltPageInner />
    </Suspense>
  );
}

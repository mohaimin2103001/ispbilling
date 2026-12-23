"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Fragment, Suspense, useCallback, useEffect, useState, type FormEvent } from "react";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { PasswordInput } from "../../components/PasswordInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatNum, formatStatusLabel, formatTime, toBanglaDigits } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";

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
  pppoeUsername: string | null;
  clientName: string | null;
}

function rxGradeInfo(rx: number | null, lang: Lang): { cls: string; label: string } | null {
  if (rx === null || rx === 0 || rx <= -45 || rx >= 10) return null;
  if (rx > -12) return { cls: "amber", label: t(lang, "rxTooStrongLabel") };
  if (rx >= -24) return { cls: "green", label: t(lang, "rxGoodLabel") };
  if (rx >= -27) return { cls: "amber", label: t(lang, "rxWeakLabel") };
  return { cls: "red", label: t(lang, "rxBadLabel") };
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
  const [err, setErr] = useState<string | null>(null);

  // Add / Edit OLT Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingOlt, setEditingOlt] = useState<OltRow | null>(null);
  const [fName, setFName] = useState("");
  const [fRouterId, setFRouterId] = useState("");
  const [fHost, setFHost] = useState("");
  const [fPort, setFPort] = useState("161");
  const [fUsername, setFUsername] = useState("");
  const [fPassword, setFPassword] = useState("public");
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
  const [onuMeta, setOnuMeta] = useState<{ extraCount: number; activeCount: number; isStale: boolean; lastSuccessfulSyncAt: string | null; writeVerified: boolean }>({
    extraCount: 0, activeCount: 0, isStale: false, lastSuccessfulSyncAt: null, writeVerified: false,
  });
  const [actingOnuId, setActingOnuId] = useState<string | null>(null);
  const [confirmOnu, setConfirmOnu] = useState<{ onu: OnuRow; action: "reboot" | "enable" | "disable" } | null>(null);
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
      writeVerified?: boolean;
    }>(`/v1/merchant/olts/${oltId}/onus?${params}`).then((r) => {
      setOnus(r.items);
      setOnuMeta({
        extraCount: r.extraCount ?? 0,
        activeCount: r.activeCount ?? 0,
        isStale: Boolean(r.isStale),
        lastSuccessfulSyncAt: r.lastSuccessfulSyncAt ?? null,
        writeVerified: Boolean(r.writeVerified),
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
    setFPassword("public");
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
          community: fMethod !== "telnet" ? (fPassword || "public") : undefined,
        },
      });
      if (res.stages) setStages(res.stages);
      if (res.ok) {
        setTestedStatus("online");
        setDetectedObjId(res.sysObjectId ?? null);
        setDetectedDescr(res.sysDescr ?? null);
        const brandText = res.brand ? `${res.brand}${res.ponType ? ` (${res.ponType.toUpperCase()})` : ""}${res.verified ? "" : ` — ${t(lang, "unverifiedVendorBadge")}`}` : "";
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
            ...(fPassword ? { password: fPassword, ...(fMethod !== "telnet" ? { community: fPassword } : {}) } : {}),
            routerId: fRouterId,
            popId: fPopId || null,
            status: testedStatus,
          },
        });
      } else {
        const res = await api<{ id: string; lastSyncStatus?: string; lastSyncError?: string | null }>("/v1/merchant/olts", {
          method: "POST",
          json: {
            name: fName.trim(),
            host: fHost.trim(),
            port: portNum,
            connectionMethod: fMethod,
            driver: fDriver,
            username: fUsername.trim() || null,
            password: fPassword || null,
            community: fMethod !== "telnet" ? (fPassword || "public") : "public",
            routerId: fRouterId,
            popId: fPopId || null,
            status: testedStatus,
            sysObjectId: detectedObjId,
            sysDescr: detectedDescr,
          },
        });
        if (res.lastSyncStatus === "failed") {
          setMsg(`${fName.trim()}: ${t(lang, "syncFailedLabel")}`);
        }
      }
      setModalOpen(false);
      loadOlts();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    } finally {
      setSaving(false);
    }
  };

  const testSavedOlt = async (o: OltRow) => {
    setMsg(null);
    setErr(null);
    try {
      const res = await api<{ ok: boolean; brand?: string; detail?: string }>(`/v1/merchant/olts/${o.id}/test`, { method: "POST" });
      setMsg(res.ok ? `${o.name}: ${t(lang, "snmpOnlineMsg")} (${res.brand ?? ""})` : `${o.name}: ${res.detail ?? t(lang, "snmpOfflineMsg")}`);
      loadOlts();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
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
        setErr(`${o.name}: ${t(lang, "syncFailedLabel")} — ${syncErrorText(res.reasonKey, res.error)}`);
      }
      loadOlts();
      if (selectedOlt?.id === o.id) loadOnus(o.id, onuTab, onuQ);
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("alerts-updated"));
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

  const causeText = (cause: string | null) => {
    if (!cause) return "—";
    if (cause === "power_off") return t(lang, "cause_power_off");
    if (cause === "fiber_cut" || cause === "fiber_cut_or_onu_fault") return t(lang, "cause_fiber_cut");
    if (cause === "olt_pop_down") return t(lang, "cause_olt_pop_down");
    return t(lang, "cause_unknown");
  };

  /** The reason saved with an ONU: one of our own keys, or the OLT's own wording. */
  const offlineReasonText = (reason: string | null | undefined, cause: string | null) => {
    if (!reason) return causeText(cause);
    if (reason === "not_on_olt") return t(lang, "cause_not_on_olt");
    if (reason === "unauthorised") return t(lang, "cause_unauthorised");
    if (["power_off", "fiber_cut", "fiber_cut_or_onu_fault", "olt_pop_down", "unknown"].includes(reason)) return causeText(reason);
    return reason;
  };

  const syncErrorText = (key: string | null | undefined, detail: string | undefined) => {
    if (key === "onu_table_empty") return t(lang, "oltErr_onu_table_empty");
    if (key === "onu_status_missing") return t(lang, "oltErr_onu_status_missing");
    if (key === "unsupported_model") return t(lang, "oltErr_unsupported_model");
    if (key === "needs_snmp") return t(lang, "oltErr_needs_snmp");
    if (key === "unreachable") return t(lang, "snmpOfflineMsg");
    return detail ?? t(lang, "snmpOfflineMsg");
  };

  const oltStatusClass = (s: string) => {
    if (s === "online") return "green";
    if (s === "offline" || s === "failed") return "red";
    return "amber"; // unknown = grey/yellow, never red
  };

  const canManage = !me || me.role === "merchant" || me.permissions.includes("olt.manage");
  const canOnuControl = !me || me.role === "merchant" || me.permissions.includes("olt.onu_control");

  const controlOnu = async (onuId: string, action: "reboot" | "enable" | "disable") => {
    setActingOnuId(onuId);
    setErr(null);
    try {
      await api(`/v1/merchant/olts/onus/${onuId}/control`, { method: "POST", json: { action } });
      setMsg(`ONU ${action} ✓`);
      if (selectedOlt) loadOnus(selectedOlt.id, onuTab, onuQ);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    } finally {
      setActingOnuId(null);
    }
  };

  return (
    <Shell>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {!selectedOlt ? (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
            <h2 style={{ margin: 0 }}>{t(lang, "oltTitle")}</h2>
            {canManage && (
              <button type="button" className="sc-btn primary" onClick={openAddModal}>
                {t(lang, "addOltBtn")}
              </button>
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

          <div className="table-wrap" style={{ marginBottom: 16 }}>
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
                    <td><strong>{o.name}</strong></td>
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
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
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
          </div>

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
              {!onuMeta.writeVerified && (
                <span className="pill gray" title={t(lang, "unverifiedHwLabel")}>
                  ONU Control: {t(lang, "unverifiedHwLabel")}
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
            <input placeholder={t(lang, "onuSearchPlaceholder")} value={onuQ} onChange={(e) => setOnuQ(e.target.value)} />
          </div>

          <div className="table-wrap">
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
                  <th>PPPoE</th>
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
                          <code>{u.macAddress ?? u.serialNumber ?? "—"}</code>
                          <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{u.vendor} · VLAN {u.vlan ?? "—"}</div>
                        </td>
                        <td>{u.onuModel ?? "—"}</td>
                        <td>
                          <code>{u.routerMac ?? "—"}</code>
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
                          {u.clientId && u.pppoeUsername ? (
                            <Link href={`/clients/profile/?id=${u.clientId}`} style={{ fontWeight: 700, color: "var(--ink)", display: "inline-flex", alignItems: "center", gap: 6 }}>
                              <ClientStatusDot online={u.runState === "online"} lang={lang} />
                              {u.pppoeUsername}
                            </Link>
                          ) : (
                            "—"
                          )}
                          {u.isExtraUser && <span className="pill amber" style={{ marginLeft: 6 }}>{t(lang, "oltExtraUsersTab")}</span>}
                          {u.disabledOnOlt && <span className="pill red" style={{ marginLeft: 6 }}>{t(lang, "disabledOnOltBadge")}</span>}
                        </td>
                        <td>{u.runState === "online" ? "—" : u.runState === "unknown" ? causeText(u.downCause) : offlineReasonText(u.offlineReason, u.downCause)}</td>
                        <td>
                          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                            {u.clientId ? (
                              <>
                                <span className="pill green">{u.matchSource ?? t(lang, "matchedLabel")}</span>
                                {canManage && (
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
                            {canOnuControl && (
                              <>
                                <button
                                  type="button"
                                  className="sc-btn"
                                  disabled={!onuMeta.writeVerified || actingOnuId === u.id}
                                  title={!onuMeta.writeVerified ? t(lang, "unverifiedHwLabel") : ""}
                                  onClick={() => setConfirmOnu({ onu: u, action: "reboot" })}
                                >
                                  {t(lang, "onuRebootBtn")}
                                </button>
                                <button
                                  type="button"
                                  className="sc-btn"
                                  disabled={!onuMeta.writeVerified || actingOnuId === u.id}
                                  title={!onuMeta.writeVerified ? t(lang, "unverifiedHwLabel") : ""}
                                  onClick={() => setConfirmOnu({ onu: u, action: u.disabledOnOlt ? "enable" : "disable" })}
                                >
                                  {u.disabledOnOlt ? t(lang, "onuEnableBtn") : t(lang, "onuDisableBtn")}
                                </button>
                              </>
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
          </div>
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
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <label>{t(lang, "routerUserLabel")}<input autoComplete="off" value={fUsername} onChange={(e) => setFUsername(e.target.value)} /></label>
                <label>{t(lang, "routerPassLabel")}<PasswordInput value={fPassword} onChange={(e) => { setFPassword(e.target.value); setTestedStatus("unknown"); }} placeholder={editingOlt ? t(lang, "keepPassPlaceholder") : "public"} /></label>
              </div>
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
                  <select value={fPopId} onChange={(e) => setFPopId(e.target.value)}>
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

      {/* Confirm ONU Reboot / Enable / Disable Modal */}
      {confirmOnu && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(440px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "onuConfirmActionTitle")}</h3>
              <button type="button" className="sc-btn" onClick={() => setConfirmOnu(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <p style={{ marginTop: 4 }}>
              {t(lang, "onuConfirmActionBody")}{" "}
              <strong>{confirmOnu.onu.ponPort} #{formatNum(confirmOnu.onu.onuIndex, lang)}</strong>{" "}
              ({confirmOnu.onu.serialNumber || confirmOnu.onu.macAddress}) —{" "}
              <span className="pill amber">
                {confirmOnu.action === "reboot"
                  ? t(lang, "onuRebootBtn")
                  : confirmOnu.action === "enable"
                  ? t(lang, "onuEnableBtn")
                  : t(lang, "onuDisableBtn")}
              </span>
            </p>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
              <button type="button" className="sc-btn" onClick={() => setConfirmOnu(null)}>{t(lang, "cancel")}</button>
              <button
                type="button"
                className="sc-btn primary"
                disabled={actingOnuId === confirmOnu.onu.id}
                onClick={async () => {
                  const target = confirmOnu;
                  setConfirmOnu(null);
                  await controlOnu(target.onu.id, target.action);
                }}
              >
                {t(lang, "onuConfirmBtn")}
              </button>
            </div>
          </div>
        </div>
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

"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

interface RouterRow {
  id: string;
  name: string;
  host: string;
  apiPort: number;
  useTls?: boolean;
  natPublicIp?: string | null;
  username: string;
  boardModel: string | null;
  routerosVersion: string | null;
  syncIntervalMinutes: 1 | 5 | 10 | 30;
  autoHeal: boolean;
  status: string;
  pollReachable: boolean | null;
  lastSyncAt: string | null;
  lastSyncStatus: string;
  totalUsers: number;
  onlineUsers: number;
  offlineUsers: number;
  unknownUsers: number;
  syncedPackageCount: number;
}

interface RouterSummary {
  totalRouters: number;
  totalUsers: number;
  onlineUsers: number;
  offlineUsers: number;
  unknownUsers: number;
}

interface ProfileItem {
  name: string;
  rateLimit: string | null;
}

interface MismatchPkg {
  packageId: string;
  packageName: string;
  profileName: string;
}

interface RouterAlertRow {
  id: string;
  routerName: string;
  alertType: string;
  message: string;
  createdAt: string;
}

interface BulkPushReport {
  routerName: string;
  created: number;
  updated: number;
  pushed: number;
  skipped: number;
  failed: number;
  blockedPackages: string[];
  skippedRows: { pppoeUsername: string; profile: string; reason: string }[];
  failedRows: { pppoeUsername: string; reason: string }[];
}

interface UserImportReport {
  routerName: string;
  totalUsers: number;
  onlineUsers: number;
  offlineUsers: number;
  importedCount: number;
  restoredCount: number;
  removedTrashedCount: number;
  skippedUnmatched: { pppoeUsername: string; profile: string }[];
}

function parseMbpsFromRate(rateLimit: string | null): number {
  if (!rateLimit) return 10;
  const m = rateLimit.match(/(\d+)\s*[Mm]/);
  return m ? Math.max(1, Number(m[1])) : 10;
}

export default function MikrotikPage() {
  const { lang, me } = useAppShell();
  const [routers, setRouters] = useState<RouterRow[]>([]);
  const [summary, setSummary] = useState<RouterSummary>({
    totalRouters: 0,
    totalUsers: 0,
    onlineUsers: 0,
    offlineUsers: 0,
    unknownUsers: 0,
  });
  const [alerts, setAlerts] = useState<RouterAlertRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  // Add / Edit Router Modal
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [apiPort, setApiPort] = useState("8728");
  const [useTls, setUseTls] = useState(false);
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [syncInterval, setSyncInterval] = useState<1 | 5 | 10 | 30>(5);
  const [natPublicIp, setNatPublicIp] = useState("");
  const [testingForm, setTestingForm] = useState(false);
  const [testedStatus, setTestedStatus] = useState<"unknown" | "connected" | "failed">("unknown");
  const [testedModel, setTestedModel] = useState<string | null>(null);
  const [testedVersion, setTestedVersion] = useState<string | null>(null);
  const [formTestResult, setFormTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [savingForm, setSavingForm] = useState(false);

  // Part 3: Package Sync (router first -> checkboxes + price + speed + match report)
  const [syncRouterId, setSyncRouterId] = useState("");
  const [loadingProfiles, setLoadingProfiles] = useState(false);
  const [profiles, setProfiles] = useState<ProfileItem[]>([]);
  const [checkedProfiles, setCheckedProfiles] = useState<Set<string>>(new Set());
  const [profilePrices, setProfilePrices] = useState<Record<string, string>>({});
  const [profileSpeeds, setProfileSpeeds] = useState<Record<string, string>>({});
  const [mismatchReport, setMismatchReport] = useState<{
    matched: MismatchPkg[];
    missingOnRouter: MismatchPkg[];
    missingInSoftware: string[];
  } | null>(null);
  const [mapChoice, setMapChoice] = useState<Record<string, string>>({});
  const [allPackages, setAllPackages] = useState<{ id: string; name: string; pricePaisa: number }[]>([]);

  // Part 4 & Part 5 Reports
  const [importReport, setImportReport] = useState<UserImportReport | null>(null);
  const [bulkReport, setBulkReport] = useState<BulkPushReport | null>(null);
  const [pushingRouterName, setPushingRouterName] = useState<string | null>(null);

  const canManage = !me || me.role === "merchant" || me.permissions.includes("mikrotik.manage");
  const canSync = !me || me.role === "merchant" || me.permissions.includes("mikrotik.sync");

  const load = useCallback(() => {
    api<{ items: RouterRow[]; summary?: RouterSummary }>("/v1/merchant/routers")
      .then((r) => {
        setRouters(r.items);
        if (r.summary) setSummary(r.summary);
      })
      .catch((e: Error) => setErr(e.message));
    api<{ items: RouterAlertRow[] }>("/v1/merchant/routers/alerts")
      .then((r) => setAlerts(r.items))
      .catch(() => {});
    api<{ items: typeof allPackages }>("/v1/merchant/packages")
      .then((r) => setAllPackages(r.items))
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
    if (typeof window !== "undefined") {
      const qs = new URLSearchParams(window.location.search);
      const rid = qs.get("routerId");
      if (rid) setSyncRouterId(rid);
    }
  }, [load]);

  const reasonText = (reasonKey?: string) => {
    if (reasonKey === "bad_credentials") return t(lang, "reasonBadCreds");
    if (reasonKey === "api_disabled") return t(lang, "reasonApiDisabled");
    if (reasonKey === "wrong_port") return t(lang, "reasonWrongPort");
    if (reasonKey === "connection_timeout") return t(lang, "alertReason_connection_timeout");
    return t(lang, "reasonUnreachable");
  };

  const openAddForm = () => {
    setEditingId(null);
    setName("");
    setHost("");
    setApiPort("8728");
    setUseTls(false);
    setUsername("admin");
    setPassword("");
    setSyncInterval(5);
    setNatPublicIp("");
    setTestedStatus("unknown");
    setTestedModel(null);
    setTestedVersion(null);
    setFormTestResult(null);
    setFormOpen(true);
  };

  const openEditForm = (r: RouterRow) => {
    setEditingId(r.id);
    setName(r.name);
    setHost(r.host);
    setApiPort(String(r.apiPort));
    setUseTls(Boolean(r.useTls ?? r.apiPort === 8729));
    setUsername(r.username);
    setPassword("");
    setSyncInterval(r.syncIntervalMinutes ?? 5);
    setNatPublicIp(r.natPublicIp ?? "");
    setTestedStatus(r.status === "connected" ? "connected" : r.status === "failed" ? "failed" : "unknown");
    setTestedModel(r.boardModel ?? null);
    setTestedVersion(r.routerosVersion ?? null);
    setFormTestResult(null);
    setFormOpen(true);
  };

  const testFormConnection = async () => {
    if (!host.trim() || !username.trim()) return;
    setTestingForm(true);
    setFormTestResult(null);
    try {
      const res = await api<{ ok: boolean; model?: string | null; version?: string | null; reasonKey?: string; detail?: string }>(
        "/v1/merchant/routers/test-connection",
        {
          method: "POST",
          json: {
            ...(editingId ? { routerId: editingId, useSavedPassword: !password } : {}),
            host: host.trim(),
            apiPort: Number(apiPort) || 8728,
            username: username.trim(),
            password,
            useTls,
          },
        },
      );
      if (res.ok) {
        setTestedStatus("connected");
        setTestedModel(res.model ?? null);
        setTestedVersion(res.version ?? null);
        setFormTestResult({
          ok: true,
          text: `${t(lang, "connSuccessModel")}: ${res.model ?? "—"}, RouterOS: ${res.version ?? "—"}`,
        });
      } else {
        setTestedStatus("failed");
        setTestedModel(null);
        setTestedVersion(null);
        setFormTestResult({
          ok: false,
          text: `${t(lang, "connFailed")}: ${res.detail || reasonText(res.reasonKey)}`,
        });
      }
    } catch (ex) {
      setTestedStatus("failed");
      setFormTestResult({
        ok: false,
        text: `${t(lang, "connFailed")}: ${ex instanceof Error ? ex.message : t(lang, "reasonUnreachable")}`,
      });
    } finally {
      setTestingForm(false);
    }
  };

  const submitRouterForm = async (e: FormEvent) => {
    e.preventDefault();
    setSavingForm(true);
    setErr(null);
    setMsg(null);
    try {
      if (editingId) {
        await api(`/v1/merchant/routers/${editingId}`, {
          method: "PATCH",
          json: {
            name: name.trim(),
            host: host.trim(),
            apiPort: Number(apiPort) || 8728,
            useTls,
            username: username.trim(),
            ...(password ? { password } : {}),
            syncIntervalMinutes: syncInterval,
            natPublicIp: natPublicIp.trim() || null,
            status: testedStatus,
            ...(testedModel ? { boardModel: testedModel } : {}),
            ...(testedVersion ? { routerosVersion: testedVersion } : {}),
          },
        });
      } else {
        await api("/v1/merchant/routers", {
          method: "POST",
          json: {
            name: name.trim(),
            host: host.trim(),
            apiPort: Number(apiPort) || 8728,
            useTls,
            username: username.trim(),
            password,
            syncIntervalMinutes: syncInterval,
            natPublicIp: natPublicIp.trim() || null,
            autoHeal: true,
            status: testedStatus,
            boardModel: testedModel,
            routerosVersion: testedVersion,
          },
        });
      }
      setFormOpen(false);
      setMsg(t(lang, "routerSavedMsg"));
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    } finally {
      setSavingForm(false);
    }
  };

  const testSavedRouter = async (id: string) => {
    setErr(null);
    setMsg(null);
    try {
      const res = await api<{ ok: boolean; model?: string; version?: string; reasonKey?: string }>(
        `/v1/merchant/routers/${id}/test-live`,
        { method: "POST" },
      );
      if (res.ok) {
        setMsg(`${t(lang, "connSuccessModel")}: ${res.model ?? "—"}, RouterOS: ${res.version ?? "—"}`);
      } else {
        setErr(`${t(lang, "connFailed")}: ${reasonText(res.reasonKey)}`);
      }
      load();
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("alerts-updated"));
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const loadProfilesForRouter = async (id: string) => {
    setSyncRouterId(id);
    if (!id) {
      setProfiles([]);
      setMismatchReport(null);
      return;
    }
    setErr(null);
    setLoadingProfiles(true);
    try {
      const res = await api<{
        profiles: ProfileItem[];
        mismatchReport: { matched: MismatchPkg[]; missingOnRouter: MismatchPkg[]; missingInSoftware: string[] };
      }>(`/v1/merchant/routers/${id}/profiles-live`);
      setProfiles(res.profiles);
      setMismatchReport(res.mismatchReport);
      setCheckedProfiles(new Set());
      const prices: Record<string, string> = {};
      const speeds: Record<string, string> = {};
      for (const p of res.profiles) {
        prices[p.name] = "500";
        speeds[p.name] = String(parseMbpsFromRate(p.rateLimit));
      }
      setProfilePrices(prices);
      setProfileSpeeds(speeds);
    } catch (ex) {
      setProfiles([]);
      setMismatchReport(null);
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    } finally {
      setLoadingProfiles(false);
    }
  };

  const importCheckedProfiles = async () => {
    if (!syncRouterId || checkedProfiles.size === 0) return;
    setErr(null);
    try {
      const res = await api<{ imported: { profileName: string; packageId: string }[] }>(
        `/v1/merchant/routers/${syncRouterId}/sync-packages-live`,
        {
          method: "POST",
          json: {
            profiles: [...checkedProfiles].map((profileName) => ({
              profileName,
              priceTaka: Number(profilePrices[profileName] ?? 500),
              realSpeedMbps: Math.max(1, Number(profileSpeeds[profileName] ?? 10)),
            })),
          },
        },
      );
      setMsg(`${t(lang, "importCheckedBtn")}: ${formatNum(res.imported.length, lang)} ✓`);
      load();
      loadProfilesForRouter(syncRouterId);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const syncUsers = async (r: RouterRow) => {
    if (r.syncedPackageCount === 0) {
      setErr(t(lang, "syncPackagesFirstMsg"));
      return;
    }
    setErr(null);
    setMsg(null);
    try {
      const res = await api<UserImportReport>(`/v1/merchant/routers/${r.id}/sync-users-live`, { method: "POST" });
      setImportReport({ ...res, routerName: r.name });
      load();
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("alerts-updated"));
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
      load();
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("alerts-updated"));
    }
  };

  const runBulkPush = async (r: RouterRow) => {
    setErr(null);
    setMsg(null);
    setPushingRouterName(r.name);
    setBulkReport(null);
    try {
      const res = await api<Omit<BulkPushReport, "routerName">>(`/v1/merchant/routers/${r.id}/bulk-push`, { method: "POST" });
      setBulkReport({ routerName: r.name, ...res });
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    } finally {
      setPushingRouterName(null);
    }
  };

  const syncLabel = (mins: number) => {
    if (mins === 1) return t(lang, "every1Min");
    if (mins === 10) return t(lang, "every10Min");
    if (mins === 30) return t(lang, "every30Min");
    return t(lang, "every5Min");
  };

  const statusPillClass = (s: string) => {
    if (s === "connected" || s === "online") return "green";
    if (s === "failed") return "red";
    return "amber"; // unknown = grey/yellow — never red
  };

  return (
    <Shell>
      {/* Top Header + Add MikroTik button */}
      <div className="toolbar" style={{ marginBottom: 14 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "mikrotik")}</h2>
        {canManage && (
          <button type="button" className="sc-btn primary" style={{ marginLeft: "auto" }} onClick={openAddForm}>
            {t(lang, "addMikrotikBtn")}
          </button>
        )}
      </div>

      {/* Part 1: Summary Numbers */}
      <div className="stats" style={{ marginBottom: 16 }}>
        <div className="stat">
          <div className="k">{t(lang, "totalMikrotikCard")}</div>
          <div className="v">{formatNum(summary.totalRouters, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "totalUsersCard")}</div>
          <div className="v">{formatNum(summary.totalUsers, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{formatStatusLabel("online", lang)}</div>
          <div className="v" style={{ color: "var(--green-600)" }}>{formatNum(summary.onlineUsers, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{formatStatusLabel("offline", lang)}</div>
          <div className="v" style={{ color: "var(--red)" }}>{formatNum(summary.offlineUsers, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "unknownCard")}</div>
          <div className="v" style={{ color: "var(--amber, #d97706)" }}>{formatNum(summary.unknownUsers, lang)}</div>
        </div>
      </div>

      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {pushingRouterName && <div className="banner" style={{ marginBottom: 12 }}>{t(lang, "pushingProgressMsg")} ({pushingRouterName})</div>}

      {/* Part 1: Router List Table */}
      <div className="table-wrap" style={{ marginBottom: 18 }}>
        <table>
          <thead>
            <tr>
              <th>{t(lang, "routerNameLabel")}</th>
              <th>{t(lang, "routerIpLabel")} : {t(lang, "apiPortLabel")}</th>
              <th>{t(lang, "modelVersionCol")}</th>
              <th>{t(lang, "statusCol")}</th>
              <th>{t(lang, "usersCol")}</th>
              <th>{t(lang, "onlineOfflineCol")}</th>
              <th>{t(lang, "syncTimeLabel")}</th>
              <th>{t(lang, "autoHealCol")}</th>
              <th>{t(lang, "routerLastSyncCol")}</th>
              <th>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {routers.map((r) => (
              <tr key={r.id}>
                <td><strong>{r.name}</strong></td>
                <td><code>{r.host}:{r.apiPort}</code></td>
                <td>
                  <div>{r.boardModel ?? "—"}</div>
                  <div style={{ fontSize: 12, color: "var(--muted)" }}>{r.routerosVersion ? `RouterOS ${r.routerosVersion}` : "—"}</div>
                </td>
                <td>
                  <span className={`pill ${statusPillClass(r.status)}`}>{formatStatusLabel(r.status === "online" ? "connected" : r.status, lang)}</span>
                </td>
                <td>{formatNum(r.totalUsers, lang)}</td>
                <td>
                  {r.pollReachable === false ? (
                    <span className="pill amber">{formatNum(r.unknownUsers, lang)} {t(lang, "unknownCard")}</span>
                  ) : (
                    <span>{formatNum(r.onlineUsers, lang)} / {formatNum(r.offlineUsers, lang)}</span>
                  )}
                </td>
                <td>{syncLabel(r.syncIntervalMinutes ?? 5)}</td>
                <td>
                  <button
                    type="button"
                    className={`sc-btn ${r.autoHeal ? "primary" : ""}`}
                    onClick={async () => {
                      await api(`/v1/merchant/routers/${r.id}/auto-heal`, { method: "PATCH", json: { autoHeal: !r.autoHeal } });
                      load();
                    }}
                  >
                    {r.autoHeal ? "ON" : "OFF"}
                  </button>
                </td>
                <td style={{ fontSize: 12 }}>
                  {r.lastSyncAt ? new Date(r.lastSyncAt).toLocaleString(lang === "bn" ? "bn-BD" : "en-GB") : t(lang, "neverSyncedLabel")}
                </td>
                <td>
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
                    <button type="button" className="sc-btn" onClick={() => testSavedRouter(r.id)}>{t(lang, "testBtn")}</button>
                    <button type="button" className="sc-btn" onClick={() => loadProfilesForRouter(r.id)}>{t(lang, "profilesBtn")}</button>
                    {canSync && (
                      <div style={{ display: "inline-grid", gap: 2 }}>
                        <button
                          type="button"
                          className="sc-btn primary"
                          disabled={r.syncedPackageCount === 0}
                          onClick={() => syncUsers(r)}
                        >
                          {t(lang, "userSyncBtn")}
                        </button>
                        {r.syncedPackageCount === 0 && (
                          <span style={{ fontSize: 10.5, color: "var(--amber, #d97706)" }}>{t(lang, "syncPackagesFirstMsg")}</span>
                        )}
                      </div>
                    )}
                    {canSync && (
                      <button type="button" className="sc-btn" onClick={() => runBulkPush(r)}>{t(lang, "bulkPushBtn")}</button>
                    )}
                    {canManage && (
                      <>
                        <button type="button" className="sc-btn" onClick={() => openEditForm(r)}>{t(lang, "editBtn")}</button>
                        <button
                          type="button"
                          className="sc-btn"
                          style={{ color: "var(--red)" }}
                          onClick={async () => {
                            if (!window.confirm(t(lang, "confirmDeleteRouter"))) return;
                            await api(`/v1/merchant/routers/${r.id}`, { method: "DELETE" });
                            load();
                          }}
                        >
                          {t(lang, "deleteBtn")}
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {routers.length === 0 && (
              <tr><td colSpan={10} style={{ color: "var(--muted)" }}>{t(lang, "noRouter")}</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Part 3: Package Sync (Select MikroTik First -> Checkboxes + Price + Speed + Match) */}
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="toolbar" style={{ marginBottom: 10 }}>
          <h3 style={{ margin: 0 }}>{t(lang, "packageSyncTitle")}</h3>
          <select value={syncRouterId} onChange={(e) => loadProfilesForRouter(e.target.value)}>
            <option value="">{t(lang, "selectRouterOpt")}</option>
            {routers.map((r) => <option key={r.id} value={r.id}>{r.name} ({r.host})</option>)}
          </select>
        </div>

        {loadingProfiles && <p style={{ color: "var(--muted)" }}>{t(lang, "testingConnection")}</p>}

        {syncRouterId && !loadingProfiles && profiles.length > 0 && (
          <>
            <div className="table-wrap" style={{ marginTop: 10 }}>
              <table>
                <thead>
                  <tr>
                    <th />
                    <th>{t(lang, "profileNameLabel")}</th>
                    <th>{t(lang, "priceTakaLabel")}</th>
                    <th>{t(lang, "profileSpeedMbpsLabel")}</th>
                  </tr>
                </thead>
                <tbody>
                  {profiles.map((p) => {
                    const checked = checkedProfiles.has(p.name);
                    return (
                      <tr key={p.name}>
                        <td>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              const next = new Set(checkedProfiles);
                              if (e.target.checked) next.add(p.name);
                              else next.delete(p.name);
                              setCheckedProfiles(next);
                            }}
                          />
                        </td>
                        <td><strong>{p.name}</strong> {p.rateLimit ? <span style={{ color: "var(--muted)", fontSize: 12 }}>({p.rateLimit})</span> : ""}</td>
                        <td>
                          <input
                            type="number"
                            min="0"
                            style={{ width: 100 }}
                            value={profilePrices[p.name] ?? "500"}
                            onChange={(e) => setProfilePrices((prev) => ({ ...prev, [p.name]: e.target.value }))}
                          />
                        </td>
                        <td>
                          <input
                            type="number"
                            min="1"
                            style={{ width: 90 }}
                            value={profileSpeeds[p.name] ?? "10"}
                            onChange={(e) => setProfileSpeeds((prev) => ({ ...prev, [p.name]: e.target.value }))}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div style={{ marginTop: 10 }}>
              <button type="button" className="sc-btn primary" disabled={checkedProfiles.size === 0} onClick={importCheckedProfiles}>
                {t(lang, "importCheckedBtn")} ({formatNum(checkedProfiles.size, lang)})
              </button>
            </div>
          </>
        )}

        {/* Package Matching Report with (a) Create on Router & (b) Map to Existing Profile */}
        {syncRouterId && mismatchReport && (
          <div style={{ marginTop: 16 }}>
            <h4 style={{ marginBottom: 8 }}>{t(lang, "pkgMatchTitle")}</h4>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t(lang, "packageIdCol")}</th>
                    <th>{t(lang, "nameCol")}</th>
                    <th>{t(lang, "profileNameLabel")}</th>
                    <th>{t(lang, "statusCol")}</th>
                    <th>{t(lang, "actionsCol")}</th>
                  </tr>
                </thead>
                <tbody>
                  {mismatchReport.matched.map((m) => (
                    <tr key={m.packageId}>
                      <td><code style={{ fontSize: 11 }}>{m.packageId}</code></td>
                      <td>{m.packageName}</td>
                      <td><code>{m.profileName}</code></td>
                      <td><span className="pill green">{t(lang, "matchedPill")}</span></td>
                      <td>—</td>
                    </tr>
                  ))}
                  {mismatchReport.missingOnRouter.map((m) => (
                    <tr key={m.packageId}>
                      <td><code style={{ fontSize: 11 }}>{m.packageId}</code></td>
                      <td>{m.packageName}</td>
                      <td><code>{m.profileName}</code></td>
                      <td><span className="pill amber">{t(lang, "notMatchedPill")}</span></td>
                      <td style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                        <button
                          type="button"
                          className="sc-btn"
                          onClick={async () => {
                            await api(`/v1/merchant/routers/${syncRouterId}/create-profile`, { method: "POST", json: { packageId: m.packageId } });
                            loadProfilesForRouter(syncRouterId);
                          }}
                        >
                          {t(lang, "createOnRouterBtn")}
                        </button>
                        <select value={mapChoice[m.packageId] ?? ""} onChange={(e) => setMapChoice((prev) => ({ ...prev, [m.packageId]: e.target.value }))}>
                          <option value="">{t(lang, "selectShort")}</option>
                          {profiles.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
                        </select>
                        <button
                          type="button"
                          className="sc-btn"
                          disabled={!mapChoice[m.packageId]}
                          onClick={async () => {
                            await api(`/v1/merchant/routers/${syncRouterId}/map-package`, {
                              method: "POST",
                              json: { packageId: m.packageId, routerProfileName: mapChoice[m.packageId] },
                            });
                            loadProfilesForRouter(syncRouterId);
                          }}
                        >
                          {t(lang, "mapToProfileBtn")}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Synced Packages DB ID Reference Table */}
      {allPackages.length > 0 && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3>{t(lang, "packagesSyncedTitle")}</h3>
          <div className="table-wrap" style={{ marginTop: 8 }}>
            <table>
              <thead>
                <tr><th>{t(lang, "packageIdCol")}</th><th>{t(lang, "nameCol")}</th><th>{t(lang, "priceTakaLabel")}</th></tr>
              </thead>
              <tbody>
                {allPackages.map((p) => (
                  <tr key={p.id}>
                    <td><code style={{ fontSize: 11.5 }}>{p.id}</code></td>
                    <td><strong>{p.name}</strong></td>
                    <td>{formatMoney(p.pricePaisa, lang)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* User Import Report */}
      {importReport && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3>{t(lang, "userImportReportTitle")}: {importReport.routerName}</h3>
          <p style={{ marginTop: 6 }}>
            {t(lang, "importedPendingLabel")}: <strong>{formatNum(importReport.importedCount, lang)}</strong> ·{" "}
            {t(lang, "autoHealedLabel")}: <strong>{formatNum(importReport.restoredCount, lang)}</strong> ·{" "}
            {t(lang, "trashedRemovedLabel")}: <strong>{formatNum(importReport.removedTrashedCount, lang)}</strong>
          </p>
          {importReport.skippedUnmatched.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <strong>{t(lang, "unmatchedSecretsTitle")} ({formatNum(importReport.skippedUnmatched.length, lang)}):</strong>
              <ul style={{ marginTop: 4, fontSize: 13 }}>
                {importReport.skippedUnmatched.map((u, idx) => (
                  <li key={idx}><code>{u.pppoeUsername}</code> — {u.profile}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Bulk Push Report */}
      {bulkReport && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3>{t(lang, "bulkPushReportTitle")}: {bulkReport.routerName}</h3>
          <p style={{ marginTop: 6 }}>
            {t(lang, "createdCountLabel")}: <strong>{formatNum(bulkReport.created, lang)}</strong> ·{" "}
            {t(lang, "updatedCountLabel")}: <strong>{formatNum(bulkReport.updated, lang)}</strong> ·{" "}
            {t(lang, "skippedCountLabel")}: <strong>{formatNum(bulkReport.skipped, lang)}</strong> ·{" "}
            {t(lang, "failedCountLabel")}: <strong>{formatNum(bulkReport.failed, lang)}</strong>
          </p>
          {bulkReport.skippedRows.length > 0 && (
            <div style={{ marginTop: 8, fontSize: 13 }}>
              {bulkReport.skippedRows.map((s, idx) => (
                <div key={idx} style={{ color: "var(--amber, #d97706)" }}>
                  <code>{s.pppoeUsername}</code> ({s.profile}): {s.reason}
                </div>
              ))}
            </div>
          )}
          {bulkReport.failedRows.length > 0 && (
            <div style={{ marginTop: 8, fontSize: 13 }}>
              {bulkReport.failedRows.map((f, idx) => (
                <div key={idx} style={{ color: "var(--red)" }}>
                  <code>{f.pppoeUsername}</code>: {f.reason}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Auto-Heal Alerts */}
      {alerts.length > 0 && (
        <div className="card">
          <h3>{t(lang, "autoHealAlertsTitle")}</h3>
          <div className="table-wrap" style={{ marginTop: 8 }}>
            <table>
              <thead>
                <tr><th>MikroTik</th><th>{t(lang, "typeCol")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "dateCol")}</th></tr>
              </thead>
              <tbody>
                {alerts.map((a) => (
                  <tr key={a.id}>
                    <td>{a.routerName}</td>
                    <td><code>{a.alertType}</code></td>
                    <td>{a.message}</td>
                    <td>{new Date(a.createdAt).toLocaleString(lang === "bn" ? "bn-BD" : "en-GB")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Part 2: Add / Edit MikroTik Modal (exact field order: Name, IP, API Port, Username, Password, Sync Time) */}
      {formOpen && (
        <div className="modal-backdrop" onClick={() => setFormOpen(false)}>
          <div className="modal-card" style={{ width: "min(520px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginBottom: 12 }}>{editingId ? t(lang, "editMikrotikTitle") : t(lang, "addMikrotikBtn")}</h3>
            <form className="form" onSubmit={submitRouterForm}>
              <label>{t(lang, "routerNameLabel")} *<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
              <label>{t(lang, "routerIpLabel")} *<input required value={host} onChange={(e) => { setHost(e.target.value); setTestedStatus("unknown"); }} /></label>
              <label>{t(lang, "apiPortLabel")} *<input required type="number" min={1} max={65535} value={apiPort} onChange={(e) => { const v = e.target.value; setApiPort(v); if (Number(v) === 8729) setUseTls(true); else if (Number(v) === 8728) setUseTls(false); setTestedStatus("unknown"); }} /></label>
              <label style={{ display: "flex", alignItems: "center", gap: 8, flexDirection: "row" }}>
                <input type="checkbox" checked={useTls} onChange={(e) => { setUseTls(e.target.checked); setTestedStatus("unknown"); }} style={{ width: "auto" }} />
                <span>{t(lang, "useTlsLabel")}</span>
              </label>
              <label>{t(lang, "routerUserLabel")} *<input required value={username} onChange={(e) => { setUsername(e.target.value); setTestedStatus("unknown"); }} /></label>
              <label>
                {t(lang, "routerPassLabel")}
                <input
                  type="password"
                  placeholder={editingId ? t(lang, "keepPassPlaceholder") : "••••••"}
                  value={password}
                  onChange={(e) => { setPassword(e.target.value); setTestedStatus("unknown"); }}
                />
              </label>
              <label>
                {t(lang, "syncTimeLabel")}
                <select value={syncInterval} onChange={(e) => setSyncInterval(Number(e.target.value) as 1 | 5 | 10 | 30)}>
                  <option value={1}>{t(lang, "every1Min")}</option>
                  <option value={5}>{t(lang, "every5Min")}</option>
                  <option value={10}>{t(lang, "every10Min")}</option>
                  <option value={30}>{t(lang, "every30Min")}</option>
                </select>
              </label>
              <label>
                {t(lang, "mikrotikNatIpLabel")}
                <input value={natPublicIp} onChange={(e) => setNatPublicIp(e.target.value)} placeholder="103.x.x.x" />
              </label>

              {formTestResult && (
                <div className={formTestResult.ok ? "notice" : "error"}>{formTestResult.text}</div>
              )}

              <div style={{ display: "flex", gap: 8, justifyContent: "space-between", marginTop: 8 }}>
                <button
                  type="button"
                  className="sc-btn"
                  disabled={testingForm || !host.trim() || !username.trim()}
                  onClick={testFormConnection}
                >
                  {testingForm ? t(lang, "testingConnection") : t(lang, "testConnectionBtn")}
                </button>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="sc-btn" onClick={() => setFormOpen(false)}>{t(lang, "cancel")}</button>
                  <button type="submit" className="sc-btn primary" disabled={savingForm}>
                    {savingForm ? t(lang, "saving") : t(lang, "submitRouterBtn")}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}

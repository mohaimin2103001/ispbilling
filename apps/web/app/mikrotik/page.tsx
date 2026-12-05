"use client";
import { useEffect, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { t } from "../../lib/i18n";

interface RouterRow {
  id: string;
  name: string;
  host: string;
  apiPort: number;
  username: string;
  autoHeal: boolean;
  status: string;
  lastSyncAt: string | null;
  lastSyncStatus: string;
  totalUsers: number;
  onlineUsers: number;
  offlineUsers: number;
}

interface ProfileItem {
  name: string;
  rateLimit: string | null;
}

export default function MikrotikPage() {
  const { lang } = useAppShell();
  const [routers, setRouters] = useState<RouterRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  // Add router form
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [apiPort, setApiPort] = useState("8728");
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [autoHeal, setAutoHeal] = useState(true);
  const [testingForm, setTestingForm] = useState(false);
  const [testedStatus, setTestedStatus] = useState<"unknown" | "connected" | "failed">("unknown");
  const [formTestResult, setFormTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  // Live profile selection for a router
  const [activeRouterId, setActiveRouterId] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<ProfileItem[]>([]);
  const [selectedProfiles, setSelectedProfiles] = useState<Set<string>>(new Set());

  const load = () => {
    api<{ items: RouterRow[] }>("/v1/merchant/routers")
      .then((r) => setRouters(r.items))
      .catch((e: Error) => setErr(e.message));
  };

  useEffect(() => {
    load();
  }, []);

  const reasonText = (reasonKey?: string) => {
    if (reasonKey === "bad_credentials") return t(lang, "reasonBadCreds");
    if (reasonKey === "api_disabled") return t(lang, "reasonApiDisabled");
    if (reasonKey === "wrong_port") return t(lang, "reasonWrongPort");
    return t(lang, "reasonUnreachable");
  };

  const testFormConnection = async () => {
    if (!host.trim() || !username.trim() || !password) return;
    setTestingForm(true);
    setFormTestResult(null);
    try {
      const res = await api<{ ok: boolean; model?: string | null; version?: string | null; reasonKey?: string }>(
        "/v1/merchant/routers/test-connection",
        {
          method: "POST",
          json: { host: host.trim(), apiPort: Number(apiPort) || 8728, username: username.trim(), password },
        },
      );
      if (res.ok) {
        setTestedStatus("connected");
        const extra = [res.model, res.version ? `RouterOS ${res.version}` : null].filter(Boolean).join(", ");
        setFormTestResult({
          ok: true,
          text: extra ? `${t(lang, "connSuccess")} (${extra})` : t(lang, "connSuccess"),
        });
      } else {
        setTestedStatus("failed");
        setFormTestResult({
          ok: false,
          text: `${t(lang, "connFailed")}: ${reasonText(res.reasonKey)}`,
        });
      }
    } catch {
      setTestedStatus("failed");
      setFormTestResult({ ok: false, text: `${t(lang, "connFailed")}: ${t(lang, "reasonUnreachable")}` });
    } finally {
      setTestingForm(false);
    }
  };

  const addRouter = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    setMsg(null);
    try {
      await api("/v1/merchant/routers", {
        method: "POST",
        json: { name, host, apiPort: Number(apiPort), username, password, autoHeal, status: testedStatus },
      });
      setName("");
      setHost("");
      setPassword("");
      setTestedStatus("unknown");
      setFormTestResult(null);
      setMsg("Router added with encrypted credentials.");
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Failed to add router");
    }
  };

  const testConn = async (id: string) => {
    setErr(null);
    setMsg(null);
    try {
      const res = await api<{ ok: boolean; identity?: string; model?: string; version?: string; uptime?: string; reasonKey?: string; detail?: string }>(
        `/v1/merchant/routers/${id}/test-live`,
        { method: "POST" },
      );
      if (res.ok) {
        setMsg(`Connected: ${res.identity ?? "MikroTik"} (${res.model ?? "unknown"}, RouterOS ${res.version ?? "?"}, uptime ${res.uptime ?? "?"})`);
      } else {
        setErr(`Connection failed (${res.reasonKey}): ${res.detail ?? ""}`);
      }
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Connection test error");
    }
  };

  const fetchProfiles = async (id: string) => {
    setErr(null);
    setMsg(null);
    try {
      const res = await api<{ profiles: ProfileItem[]; mismatchReport: { missingOnRouter: { profileName: string }[]; missingInSoftware: string[] } }>(
        `/v1/merchant/routers/${id}/profiles-live`,
      );
      setActiveRouterId(id);
      setProfiles(res.profiles);
      setSelectedProfiles(new Set());
      setMsg(`Fetched ${res.profiles.length} PPP profiles. Missing in software: ${res.mismatchReport.missingInSoftware.length}.`);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Failed to fetch profiles");
    }
  };

  const syncSelectedPackages = async () => {
    if (!activeRouterId || selectedProfiles.size === 0) return;
    setErr(null);
    try {
      const res = await api<{ imported: { profileName: string }[] }>(
        `/v1/merchant/routers/${activeRouterId}/sync-packages-live`,
        {
          method: "POST",
          json: {
            profiles: [...selectedProfiles].map((profileName) => ({
              profileName,
              priceTaka: 500,
              realSpeedMbps: 10,
            })),
          },
        },
      );
      setMsg(`Imported ${res.imported.length} selected packages.`);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Failed to sync packages");
    }
  };

  const syncUsers = async (id: string) => {
    setErr(null);
    setMsg(null);
    try {
      const res = await api<{ totalUsers: number; onlineUsers: number; offlineUsers: number; importedCount: number; restoredCount: number; removedTrashedCount: number }>(
        `/v1/merchant/routers/${id}/sync-users-live`,
        { method: "POST" },
      );
      setMsg(
        `User Sync done — Total: ${res.totalUsers}, Online: ${res.onlineUsers}, Offline: ${res.offlineUsers} (Imported: ${res.importedCount}, Auto-Healed: ${res.restoredCount}, Trashed Removed: ${res.removedTrashedCount})`,
      );
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "User sync failed");
    }
  };

  const bulkPush = async (id: string) => {
    setErr(null);
    setMsg(null);
    try {
      const res = await api<{ pushed: number; blocked: number; blockedPackages: string[] }>(
        `/v1/merchant/routers/${id}/bulk-push`,
        { method: "POST" },
      );
      setMsg(`Bulk Push — Pushed: ${res.pushed}, Blocked: ${res.blocked}${res.blockedPackages.length ? ` (Missing profiles: ${res.blockedPackages.join(", ")})` : ""}`);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Bulk push failed");
    }
  };

  const toggleAutoHeal = async (r: RouterRow) => {
    await api(`/v1/merchant/routers/${r.id}/auto-heal`, { method: "PATCH", json: { autoHeal: !r.autoHeal } });
    load();
  };

  return (
    <Shell>
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      {msg && <div className="notice" style={{ marginBottom: 12, background: "var(--green-50)", color: "var(--green-700)" }}>{msg}</div>}

      <div className="card" style={{ marginBottom: 16 }}>
        <h3>Add Live MikroTik Router</h3>
        <form onSubmit={addRouter} style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end", marginTop: 10 }}>
          <input required placeholder="Router Name" value={name} onChange={(e) => setName(e.target.value)} style={{ padding: "8px 12px", borderRadius: 9, border: "1px solid var(--line)", background: "var(--surface2)", color: "var(--ink)" }} />
          <input required placeholder="IP / Host" value={host} onChange={(e) => { setHost(e.target.value); setTestedStatus("unknown"); }} style={{ padding: "8px 12px", borderRadius: 9, border: "1px solid var(--line)", background: "var(--surface2)", color: "var(--ink)" }} />
          <input required type="number" placeholder="API Port" value={apiPort} onChange={(e) => { setApiPort(e.target.value); setTestedStatus("unknown"); }} style={{ width: 100, padding: "8px 12px", borderRadius: 9, border: "1px solid var(--line)", background: "var(--surface2)", color: "var(--ink)" }} />
          <input required placeholder="Username" value={username} onChange={(e) => { setUsername(e.target.value); setTestedStatus("unknown"); }} style={{ padding: "8px 12px", borderRadius: 9, border: "1px solid var(--line)", background: "var(--surface2)", color: "var(--ink)" }} />
          <input required type="password" placeholder="Password" value={password} onChange={(e) => { setPassword(e.target.value); setTestedStatus("unknown"); }} style={{ padding: "8px 12px", borderRadius: 9, border: "1px solid var(--line)", background: "var(--surface2)", color: "var(--ink)" }} />
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13.5 }}>
            <input type="checkbox" checked={autoHeal} onChange={(e) => setAutoHeal(e.target.checked)} /> Auto-Heal
          </label>
          <button type="button" className="sc-btn" disabled={testingForm || !host.trim() || !username.trim() || !password} onClick={testFormConnection}>
            {testingForm ? t(lang, "testingConnection") : t(lang, "testConnectionBtn")}
          </button>
          <button type="submit" className="sc-btn primary">Add Router</button>
        </form>
        {formTestResult && (
          <div className={formTestResult.ok ? "notice" : "error"} style={{ marginTop: 10, ...(formTestResult.ok ? { background: "var(--green-50)", color: "var(--green-700)" } : {}) }}>
            {formTestResult.text}
          </div>
        )}
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Host : Port</th>
              <th>Status</th>
              <th>Auto-Heal</th>
              <th>Last Sync (Total / On / Off)</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {routers.map((r) => (
              <tr key={r.id}>
                <td>{r.name}</td>
                <td>{r.host}:{r.apiPort}</td>
                <td><span className={`pill ${r.status === "online" ? "green" : "gray"}`}>{r.status}</span></td>
                <td>
                  <button type="button" className="sc-btn" onClick={() => toggleAutoHeal(r)}>
                    {r.autoHeal ? "ON" : "OFF"}
                  </button>
                </td>
                <td>{r.lastSyncAt ? `${new Date(r.lastSyncAt).toLocaleString()} (${r.totalUsers} / ${r.onlineUsers} / ${r.offlineUsers})` : "Never synced"}</td>
                <td style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button type="button" className="sc-btn" onClick={() => testConn(r.id)}>Test</button>
                  <button type="button" className="sc-btn" onClick={() => fetchProfiles(r.id)}>Profiles</button>
                  <button type="button" className="sc-btn primary" onClick={() => syncUsers(r.id)}>User Sync</button>
                  <button type="button" className="sc-btn" onClick={() => bulkPush(r.id)}>Bulk Push</button>
                </td>
              </tr>
            ))}
            {routers.length === 0 && (
              <tr><td colSpan={6} style={{ color: "var(--muted)" }}>No routers configured.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {activeRouterId && profiles.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <h3>Selective Package Sync</h3>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", margin: "10px 0" }}>
            {profiles.map((p) => (
              <label key={p.name} style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "6px 10px", border: "1px solid var(--line)", borderRadius: 9 }}>
                <input
                  type="checkbox"
                  checked={selectedProfiles.has(p.name)}
                  onChange={(e) => {
                    const next = new Set(selectedProfiles);
                    if (e.target.checked) next.add(p.name);
                    else next.delete(p.name);
                    setSelectedProfiles(next);
                  }}
                />
                <span>{p.name} {p.rateLimit ? `(${p.rateLimit})` : ""}</span>
              </label>
            ))}
          </div>
          <button type="button" className="sc-btn primary" disabled={selectedProfiles.size === 0} onClick={syncSelectedPackages}>
            Import Selected Packages ({selectedProfiles.size})
          </button>
        </div>
      )}
    </Shell>
  );
}

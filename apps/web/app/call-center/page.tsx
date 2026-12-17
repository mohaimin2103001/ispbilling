"use client";
import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { PasswordInput } from "../../components/PasswordInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatMoney, formatNum } from "../../lib/format";
import { t } from "../../lib/i18n";

type TabKey = "live" | "missed" | "history" | "extensions" | "pbx";

interface MatchedClient {
  id: string;
  code: string;
  name: string;
  phone: string;
  status: string;
  clientType: string;
  duePaisa: number;
  advancePaisa: number;
  monthlyBillPaisa: number;
  paymentStatus: string;
  expiresOn: string | null;
  connectionType: string;
  zoneName: string;
  packageName: string;
  recentTickets: { id: string; ticketNo: string; subject: string; status: string; createdAt: string }[];
}

interface CallRow {
  id: string;
  callId: string;
  direction: string;
  callerNumber: string;
  receiverNumber: string;
  clientId: string | null;
  clientName: string | null;
  clientCode: string | null;
  agentUserId: string | null;
  agentName: string | null;
  extensionNumber: string | null;
  status: string;
  startedAt: string;
  durationSeconds: number;
  recordingUrl: string | null;
  followUpStatus: string;
  followUpNote: string | null;
  callNotes: string | null;
}

export default function CallCenterPage() {
  const { lang, me } = useAppShell();
  const [tab, setTab] = useState<TabKey>("live");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Live Screen Pop + Lookup
  const [activeCall, setActiveCall] = useState<CallRow | null>(null);
  const [matches, setMatches] = useState<MatchedClient[]>([]);
  const [selectedMatchIdx, setSelectedMatchIdx] = useState(0);
  const [pendingFollowUps, setPendingFollowUps] = useState(0);
  const [simPhone, setSimPhone] = useState("01711000002");
  const [simExt, setSimExt] = useState("101");

  // Calls & Reports
  const [calls, setCalls] = useState<CallRow[]>([]);
  const [missed, setMissed] = useState<CallRow[]>([]);
  const [report, setReport] = useState<{
    summary: {
      totalIncoming: number;
      totalOutgoing: number;
      answered: number;
      missed: number;
      avgDurationSeconds: number;
      pendingFollowUps: number;
    };
    byAgent: { agentName: string; total: number; answered: number; missed: number; avgDurationSeconds: number }[];
  } | null>(null);
  const [followUpEdits, setFollowUpEdits] = useState<Record<string, { status: string; note: string }>>({});

  // Extensions
  const [extensions, setExtensions] = useState<{ id: string; userId: string; userName: string; role: string; extensionNumber: string; status: string }[]>([]);
  const [staff, setStaff] = useState<{ id: string; name: string; role: string }[]>([]);
  const [newExtUser, setNewExtUser] = useState("");
  const [newExtNo, setNewExtNo] = useState("101");

  // PBX Settings
  const [pbxProvider, setPbxProvider] = useState<"asterisk_ami" | "asterisk_ari" | "freepbx" | "generic">("asterisk_ami");
  const [pbxHost, setPbxHost] = useState("");
  const [pbxPort, setPbxPort] = useState("5038");
  const [pbxUser, setPbxUser] = useState("");
  const [pbxSecret, setPbxSecret] = useState("");
  const [pbxTrunk, setPbxTrunk] = useState("SIP/trunk");
  const [pbxEnabled, setPbxEnabled] = useState(true);
  const [pbxStatus, setPbxStatus] = useState("disconnected");

  const loadAll = useCallback(() => {
    api<{ activeCall: CallRow | null; matches: MatchedClient[]; pendingFollowUps: number }>("/v1/merchant/cti/screen-pop/active")
      .then((r) => {
        setActiveCall(r.activeCall);
        setMatches(r.matches ?? []);
        setPendingFollowUps(r.pendingFollowUps ?? 0);
        setSelectedMatchIdx(0);
      })
      .catch(() => {});
    api<{ items: CallRow[] }>("/v1/merchant/cti/calls?filter=all").then((r) => setCalls(r.items)).catch(() => {});
    api<{ items: CallRow[] }>("/v1/merchant/cti/calls?filter=missed").then((r) => setMissed(r.items)).catch(() => {});
    api<typeof report>("/v1/merchant/cti/reports").then((r) => setReport(r)).catch(() => {});
    api<{ items: typeof extensions }>("/v1/merchant/cti/extensions").then((r) => setExtensions(r.items)).catch(() => {});
    api<{ items: typeof staff }>("/v1/merchant/employees").then((r) => {
      setStaff(r.items);
      if (!newExtUser && r.items[0]) setNewExtUser(r.items[0].id);
    }).catch(() => {});
    api<{ provider: typeof pbxProvider; host: string; port: number; username: string; defaultTrunk: string; enabled: boolean; status: string }>("/v1/merchant/cti/settings")
      .then((s) => {
        setPbxProvider(s.provider);
        setPbxHost(s.host);
        setPbxPort(String(s.port));
        setPbxUser(s.username);
        setPbxTrunk(s.defaultTrunk);
        setPbxEnabled(s.enabled);
        setPbxStatus(s.status);
      })
      .catch(() => {});
  }, [newExtUser]);

  useEffect(() => {
    loadAll();
    const timer = setInterval(loadAll, 6000);
    return () => clearInterval(timer);
  }, [loadAll]);

  const simulateIncoming = async () => {
    setErr(null);
    setMsg(null);
    try {
      const callId = `in-${Date.now()}`;
      await api("/v1/merchant/cti/events", {
        method: "POST",
        json: {
          callId,
          direction: "inbound",
          callerNumber: simPhone.trim(),
          extensionNumber: simExt.trim(),
          status: "ringing",
        },
      });
      setMsg(t(lang, "screenPopActiveMsg"));
      loadAll();
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("cti-updated"));
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const updateActiveCallStatus = async (status: "answered" | "missed" | "completed") => {
    if (!activeCall) return;
    await api(`/v1/merchant/cti/calls/${activeCall.id}`, {
      method: "PATCH",
      json: { status, durationSeconds: status === "completed" ? 45 : 0 },
    });
    loadAll();
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("cti-updated"));
  };

  const saveExtension = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    await api("/v1/merchant/cti/extensions", {
      method: "POST",
      json: { userId: newExtUser, extensionNumber: newExtNo.trim(), status: "online" },
    });
    setMsg(t(lang, "save") + " ✓");
    loadAll();
  };

  const savePbx = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    await api("/v1/merchant/cti/settings", {
      method: "PUT",
      json: {
        provider: pbxProvider,
        host: pbxHost,
        port: Number(pbxPort) || 5038,
        username: pbxUser,
        ...(pbxSecret ? { secret: pbxSecret } : {}),
        defaultTrunk: pbxTrunk,
        enabled: pbxEnabled,
      },
    });
    setPbxSecret("");
    setMsg(t(lang, "save") + " ✓");
    loadAll();
  };

  const testPbx = async () => {
    setErr(null);
    const res = await api<{ ok: boolean; message?: string }>("/v1/merchant/cti/settings/test", { method: "POST" });
    if (res.ok) setMsg(res.message ?? "PBX Connected ✓");
    else setErr(res.message ?? "PBX unreachable (billing unaffected)");
    loadAll();
  };

  const matchedCustomer = matches[selectedMatchIdx] ?? null;

  return (
    <Shell>
      <div className="toolbar" style={{ alignItems: "center" }}>
        <h2 style={{ marginRight: "auto" }}>{t(lang, "callCenterNav")}</h2>
        <button type="button" className={`sc-btn ${tab === "live" ? "primary" : ""}`} onClick={() => setTab("live")}>
          {t(lang, "ctiLiveTab")}
        </button>
        <button type="button" className={`sc-btn ${tab === "missed" ? "primary" : ""}`} onClick={() => setTab("missed")}>
          {t(lang, "ctiMissedTab")} ({formatNum(pendingFollowUps, lang)})
        </button>
        <button type="button" className={`sc-btn ${tab === "history" ? "primary" : ""}`} onClick={() => setTab("history")}>
          {t(lang, "ctiHistoryTab")}
        </button>
        <button type="button" className={`sc-btn ${tab === "extensions" ? "primary" : ""}`} onClick={() => setTab("extensions")}>
          {t(lang, "ctiExtensionsTab")}
        </button>
        {me?.role === "merchant" && (
          <button type="button" className={`sc-btn ${tab === "pbx" ? "primary" : ""}`} onClick={() => setTab("pbx")}>
            {t(lang, "ctiPbxTab")}
          </button>
        )}
      </div>

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {report && (
        <div className="stats" style={{ marginBottom: 16 }}>
          <div className="stat"><div className="label">{t(lang, "ctiIncomingLabel")}</div><div className="num">{formatNum(report.summary.totalIncoming, lang)}</div></div>
          <div className="stat"><div className="label">{t(lang, "ctiOutgoingLabel")}</div><div className="num">{formatNum(report.summary.totalOutgoing, lang)}</div></div>
          <div className="stat"><div className="label">{t(lang, "ctiAnsweredLabel")}</div><div className="num" style={{ color: "var(--green-600)" }}>{formatNum(report.summary.answered, lang)}</div></div>
          <div className="stat"><div className="label">{t(lang, "ctiMissedTab")}</div><div className="num" style={{ color: "var(--red)" }}>{formatNum(report.summary.missed, lang)}</div></div>
          <div className="stat"><div className="label">{t(lang, "ctiAvgDurLabel")}</div><div className="num">{formatNum(report.summary.avgDurationSeconds, lang)}s</div></div>
        </div>
      )}

      {tab === "live" && (
        <div style={{ display: "grid", gap: 16 }}>
          <div className="card">
            <h3>{t(lang, "ctiScreenPopTitle")}</h3>
            <p style={{ fontSize: 13, color: "var(--muted)", marginBottom: 10 }}>
              {t(lang, "ctiScreenPopHint")}
            </p>
            <div className="toolbar">
              <input value={simPhone} onChange={(e) => setSimPhone(e.target.value)} placeholder={t(lang, "phone")} />
              <input value={simExt} onChange={(e) => setSimExt(e.target.value)} placeholder={t(lang, "ctiExtNumberLabel")} style={{ maxWidth: 120 }} />
              <button type="button" className="sc-btn primary" onClick={simulateIncoming}>
                📞 {t(lang, "ctiSimulateRingBtn")}
              </button>
            </div>

            {activeCall ? (
              <div className="card" style={{ marginTop: 12, border: "2px solid var(--green-600)", background: "var(--green-50)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                  <div>
                    <span className="pill green">{activeCall.status.toUpperCase()}</span>{" "}
                    <strong>{formatNum(activeCall.callerNumber, lang)}</strong> · {t(lang, "ctiCallIdLabel")}: <code>{activeCall.callId}</code>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button type="button" className="sc-btn primary" onClick={() => updateActiveCallStatus("answered")}>{t(lang, "ctiMarkAnsweredBtn")}</button>
                    <button type="button" className="sc-btn danger" onClick={() => updateActiveCallStatus("missed")}>{t(lang, "ctiMarkMissedBtn")}</button>
                    <button type="button" className="sc-btn" onClick={() => updateActiveCallStatus("completed")}>{t(lang, "ctiCompleteCallBtn")}</button>
                  </div>
                </div>

                {matches.length > 1 && (
                  <div style={{ marginTop: 10 }}>
                    <label style={{ fontSize: 12.5, fontWeight: 700 }}>{t(lang, "ctiMultiMatchLabel")}:
                      <select value={selectedMatchIdx} onChange={(e) => setSelectedMatchIdx(Number(e.target.value))}>
                        {matches.map((m, idx) => (
                          <option key={m.id} value={idx}>{m.name} ({m.code}) · {m.packageName}</option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}

                {matchedCustomer ? (
                  <div style={{ marginTop: 12, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10, fontSize: 13 }}>
                    <div><strong>{matchedCustomer.name}</strong> ({matchedCustomer.code})</div>
                    <div>{t(lang, "phone")}: <strong>{formatNum(matchedCustomer.phone, lang)}</strong></div>
                    <div>{t(lang, "statusCol")}: <span className="pill gray">{matchedCustomer.status}</span></div>
                    <div>{t(lang, "packageLabel")}: <strong>{matchedCustomer.packageName}</strong></div>
                    <div>{t(lang, "monthlyBillLabel")}: <strong>{formatMoney(matchedCustomer.monthlyBillPaisa, lang)}</strong></div>
                    <div>{t(lang, "dueCard")}: <strong style={{ color: matchedCustomer.duePaisa > 0 ? "var(--red)" : "var(--green-600)" }}>{formatMoney(matchedCustomer.duePaisa, lang)}</strong></div>
                    <div>{t(lang, "expireDate")}: <strong>{matchedCustomer.expiresOn ?? "—"} (11:59 AM)</strong></div>
                    <div>{t(lang, "zoneLabel")}: <strong>{matchedCustomer.zoneName}</strong> ({matchedCustomer.connectionType})</div>
                    <div style={{ gridColumn: "1 / -1", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                      <Link className="sc-btn primary" href={`/clients/profile/?id=${matchedCustomer.id}`}>{t(lang, "viewProfileBtn")}</Link>
                      {matchedCustomer.recentTickets.length > 0 && (
                        <span style={{ fontSize: 12, color: "var(--muted)" }}>
                          {t(lang, "recentTicketsMsg")}: {matchedCustomer.recentTickets.map((tk) => `${tk.ticketNo} (${tk.status})`).join(", ")}
                        </span>
                      )}
                    </div>
                  </div>
                ) : (
                  <div style={{ marginTop: 12, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                    <span className="pill amber">{t(lang, "ctiUnknownCallerBadge")}</span>
                    <strong>{formatNum(activeCall.callerNumber, lang)}</strong>
                    <Link className="sc-btn primary" href="/clients/?add=1">{t(lang, "addCustomerBtn")}</Link>
                  </div>
                )}
              </div>
            ) : (
              <div style={{ color: "var(--muted)", fontSize: 13.5, marginTop: 10 }}>{t(lang, "ctiNoActiveCallMsg")}</div>
            )}
          </div>
        </div>
      )}

      {tab === "missed" && (
        <div className="card">
          <h3>{t(lang, "ctiMissedTab")}</h3>
          <div className="table-wrap" style={{ marginTop: 10 }}>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "dateCol")}</th>
                  <th>{t(lang, "phone")}</th>
                  <th>{t(lang, "clientNameCol")}</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "noteLabel")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {missed.map((m) => {
                  const ed = followUpEdits[m.id] ?? { status: m.followUpStatus, note: m.followUpNote ?? "" };
                  return (
                    <tr key={m.id}>
                      <td>{formatDateTime(m.startedAt, lang)}</td>
                      <td>{formatNum(m.callerNumber, lang)}</td>
                      <td>
                        {m.clientId ? (
                          <Link href={`/clients/profile/?id=${m.clientId}`}>{m.clientName || m.clientCode}</Link>
                        ) : (
                          <span className="pill amber">{t(lang, "ctiUnknownCallerBadge")}</span>
                        )}
                      </td>
                      <td>
                        <select value={ed.status} onChange={(e) => setFollowUpEdits({ ...followUpEdits, [m.id]: { ...ed, status: e.target.value } })}>
                          <option value="pending">{t(lang, "pendingStatus")}</option>
                          <option value="done">{t(lang, "doneStatus")}</option>
                        </select>
                      </td>
                      <td>
                        <input
                          value={ed.note}
                          onChange={(e) => setFollowUpEdits({ ...followUpEdits, [m.id]: { ...ed, note: e.target.value } })}
                          placeholder={t(lang, "noteLabel")}
                        />
                      </td>
                      <td>
                        <button
                          type="button"
                          className="sc-btn primary"
                          onClick={async () => {
                            await api(`/v1/merchant/cti/calls/${m.id}`, {
                              method: "PATCH",
                              json: { followUpStatus: ed.status, followUpNote: ed.note },
                            });
                            setMsg(t(lang, "save") + " ✓");
                            loadAll();
                          }}
                        >
                          {t(lang, "save")}
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {missed.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "history" && (
        <div style={{ display: "grid", gap: 16 }}>
          {report && report.byAgent.length > 0 && (
            <div className="card">
              <h3>{t(lang, "ctiAgentReportTitle")}</h3>
              <div className="table-wrap" style={{ marginTop: 10 }}>
                <table>
                  <thead>
                    <tr>
                      <th>{t(lang, "employeeCol")}</th>
                      <th>{t(lang, "totalLabel")}</th>
                      <th>{t(lang, "ctiAnsweredLabel")}</th>
                      <th>{t(lang, "ctiMissedTab")}</th>
                      <th>{t(lang, "ctiAvgDurLabel")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.byAgent.map((a, idx) => (
                      <tr key={idx}>
                        <td><strong>{a.agentName}</strong></td>
                        <td>{formatNum(a.total, lang)}</td>
                        <td>{formatNum(a.answered, lang)}</td>
                        <td>{formatNum(a.missed, lang)}</td>
                        <td>{formatNum(a.avgDurationSeconds, lang)}s</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="card">
            <h3>{t(lang, "ctiHistoryTab")}</h3>
            <div className="table-wrap" style={{ marginTop: 10 }}>
              <table>
                <thead>
                  <tr>
                    <th>{t(lang, "ctiCallIdLabel")}</th>
                    <th>{t(lang, "dateCol")}</th>
                    <th>{t(lang, "typeCol")}</th>
                    <th>{t(lang, "phone")}</th>
                    <th>{t(lang, "clientNameCol")}</th>
                    <th>{t(lang, "assignedToLabel")}</th>
                    <th>{t(lang, "statusCol")}</th>
                    <th>{t(lang, "ctiDurLabel")}</th>
                  </tr>
                </thead>
                <tbody>
                  {calls.map((c) => (
                    <tr key={c.id}>
                      <td><code>{c.callId}</code></td>
                      <td>{formatDateTime(c.startedAt, lang)}</td>
                      <td>{c.direction}</td>
                      <td>{formatNum(c.direction === "inbound" ? c.callerNumber : c.receiverNumber, lang)}</td>
                      <td>{c.clientId ? <Link href={`/clients/profile/?id=${c.clientId}`}>{c.clientName ?? c.clientCode}</Link> : "—"}</td>
                      <td>{c.agentName ? `${c.agentName} (${c.extensionNumber ?? "—"})` : "—"}</td>
                      <td><span className="pill gray">{c.status}</span></td>
                      <td>{formatNum(c.durationSeconds, lang)}s</td>
                    </tr>
                  ))}
                  {calls.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {tab === "extensions" && (
        <div className="grid-2">
          <form className="card form" onSubmit={saveExtension}>
            <h3>{t(lang, "ctiAssignExtTitle")}</h3>
            <label>{t(lang, "employeeCol")} *
              <select required value={newExtUser} onChange={(e) => setNewExtUser(e.target.value)}>
                {staff.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.role})</option>)}
              </select>
            </label>
            <label>{t(lang, "ctiExtNumberLabel")} *
              <input required value={newExtNo} onChange={(e) => setNewExtNo(e.target.value)} />
            </label>
            <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
          </form>

          <div className="card">
            <h3>{t(lang, "ctiExtensionsTab")}</h3>
            <div className="table-wrap" style={{ marginTop: 10 }}>
              <table>
                <thead><tr><th>{t(lang, "employeeCol")}</th><th>{t(lang, "ctiExtNumberLabel")}</th><th>{t(lang, "statusCol")}</th><th /></tr></thead>
                <tbody>
                  {extensions.map((ex) => (
                    <tr key={ex.id}>
                      <td><strong>{ex.userName}</strong></td>
                      <td><code>{ex.extensionNumber}</code></td>
                      <td>
                        <button
                          type="button"
                          className={`sc-btn ${ex.status === "online" ? "primary" : ""}`}
                          onClick={async () => {
                            await api(`/v1/merchant/cti/extensions/${ex.id}`, {
                              method: "PATCH",
                              json: { status: ex.status === "online" ? "offline" : "online" },
                            });
                            loadAll();
                          }}
                        >
                          {ex.status === "online" ? t(lang, "onlineStatus") : t(lang, "offlineStatus")}
                        </button>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="sc-btn danger"
                          onClick={async () => {
                            await api(`/v1/merchant/cti/extensions/${ex.id}`, { method: "DELETE" });
                            loadAll();
                          }}
                        >
                          {t(lang, "deleteBtn")}
                        </button>
                      </td>
                    </tr>
                  ))}
                  {extensions.length === 0 && <tr><td colSpan={4} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {tab === "pbx" && me?.role === "merchant" && (
        <form className="card form" onSubmit={savePbx}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h3>{t(lang, "ctiPbxTab")}</h3>
            <span className={`pill ${pbxStatus === "connected" ? "green" : "gray"}`}>{pbxStatus}</span>
          </div>
          <label>{t(lang, "providerCol")}
            <select value={pbxProvider} onChange={(e) => setPbxProvider(e.target.value as any)}>
              <option value="asterisk_ami">Asterisk AMI</option>
              <option value="asterisk_ari">Asterisk ARI</option>
              <option value="freepbx">FreePBX</option>
              <option value="generic">Generic SIP/CTI</option>
            </select>
          </label>
          <label>Host / IP *<input required value={pbxHost} onChange={(e) => setPbxHost(e.target.value)} placeholder="192.168.10.50" /></label>
          <label>Port *<input required type="number" value={pbxPort} onChange={(e) => setPbxPort(e.target.value)} /></label>
          <label>AMI / ARI Username *<input required value={pbxUser} onChange={(e) => setPbxUser(e.target.value)} /></label>
          <label>Secret / Password<PasswordInput value={pbxSecret} onChange={(e) => setPbxSecret(e.target.value)} placeholder="••••" /></label>
          <label>Default Trunk<input value={pbxTrunk} onChange={(e) => setPbxTrunk(e.target.value)} /></label>
          <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={pbxEnabled} onChange={(e) => setPbxEnabled(e.target.checked)} />
            <span>{t(lang, "activeBadge")}</span>
          </label>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
            <button type="button" className="sc-btn" onClick={testPbx}>{t(lang, "testBtn")}</button>
          </div>
        </form>
      )}
    </Shell>
  );
}

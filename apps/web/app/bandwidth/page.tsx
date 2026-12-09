"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatDisplayDate, formatNum } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";

interface DayRow {
  day: string;
  uploadBytes: number;
  downloadBytes: number;
  totalBytes: number;
}

interface TopUserRow {
  rank: number;
  id: string;
  code: string;
  name: string;
  pppoeUsername: string;
  packageName: string;
  totalBytes: number;
  sharePercent: number;
}

interface ClientUsageRow {
  id: string;
  code: string;
  name: string;
  pppoeUsername: string;
  packageName: string;
  uploadBytes: number;
  downloadBytes: number;
  totalBytes: number;
  sessions: number;
  hasMonthData: boolean;
  hasLiveSession: boolean;
  lastLoggedOutAt: string | null;
  lifetimeUploadBytes: number;
  lifetimeDownloadBytes: number;
  lifetimeBytes: number;
}

interface MonthlyPayload {
  month: string;
  availableMonths: string[];
  summary: {
    totalUploadBytes: number;
    totalDownloadBytes: number;
    totalUsageBytes: number;
    activeUsers: number;
    topUser: TopUserRow | null;
  };
  days: DayRow[];
  topUsers: TopUserRow[];
  clients: ClientUsageRow[];
}

interface ClientLivePayload {
  client: { id: string; name: string; pppoeUsername: string };
  hasLiveData: boolean;
  sessions: {
    routerName: string | null;
    assignedIp: string;
    uploadBytes: number;
    downloadBytes: number;
    rxBps: number | null;
    txBps: number | null;
  }[];
}

function fmtBytes(b: number, lang: Lang): string {
  if (!b || b <= 0) return `${formatNum(0, lang)} B`;
  const u = ["B", "KB", "MB", "GB", "TB"];
  let v = b;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  const num = v >= 10 || i === 0 ? Math.round(v) : Number(v.toFixed(1));
  return `${formatNum(num, lang)} ${u[i]}`;
}

function fmtBps(bps: number | null, lang: Lang): string {
  if (bps === null || bps < 0) return "—";
  if (bps >= 1_000_000) return `${formatNum(Number((bps / 1_000_000).toFixed(2)), lang)} Mbps`;
  if (bps >= 1_000) return `${formatNum(Math.round(bps / 1_000), lang)} Kbps`;
  return `${formatNum(bps, lang)} bps`;
}

export default function BandwidthPage() {
  const { lang } = useAppShell();
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<"desc" | "asc">("desc");
  const [data, setData] = useState<MonthlyPayload | null>(null);
  const [liveClient, setLiveClient] = useState<ClientLivePayload | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback((m: string, search: string, sortOrder: "desc" | "asc") => {
    const params = new URLSearchParams({ month: m, sort: sortOrder });
    if (search.trim()) params.set("q", search.trim());
    api<MonthlyPayload>(`/v1/merchant/bandwidth/monthly?${params}`)
      .then((r) => {
        setData(r);
        setErr(null);
      })
      .catch((e: Error) => setErr(e.message));
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => load(month, q, sort), 180);
    return () => clearTimeout(timer);
  }, [month, q, sort, load]);

  const pickClientLive = (clientId: string) => {
    api<ClientLivePayload>(`/v1/merchant/bandwidth/client/${clientId}/live`)
      .then((r) => setLiveClient(r))
      .catch((e: Error) => setErr(e.message));
  };

  const days = data?.days ?? [];
  const daysByDate = new Map(days.map((d) => [d.day, d]));
  const [yr, mo] = month.split("-").map(Number);
  const daysInMonth = yr && mo ? new Date(yr, mo, 0).getDate() : 30;
  const calendarDays = Array.from({ length: daysInMonth }, (_, i) => {
    const dStr = `${month}-${String(i + 1).padStart(2, "0")}`;
    return { dNum: i + 1, date: dStr, row: daysByDate.get(dStr) ?? null };
  });
  const maxSeries = Math.max(1, ...days.map((d) => Math.max(d.uploadBytes, d.downloadBytes)));

  return (
    <Shell>
      {/* Part 1: Title & Month Selector */}
      <div className="toolbar" style={{ marginBottom: 8 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "bandwidthTitle")}</h2>
        <label style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
          <span>{t(lang, "monthLabel")}:</span>
          <select value={month} onChange={(e) => setMonth(e.target.value)}>
            {(data?.availableMonths ?? [month]).map((m) => (
              <option key={m} value={m}>{formatNum(m, lang)}</option>
            ))}
          </select>
        </label>
      </div>

      <p style={{ fontSize: 12.5, color: "var(--muted)", marginBottom: 14 }}>{t(lang, "bwRolloverNote")}</p>

      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {/* Part 1: Summary Cards */}
      <div className="stats" style={{ marginBottom: 16 }}>
        <div className="stat">
          <div className="k">{t(lang, "bwTotalDownload")}</div>
          <div className="v" style={{ color: "var(--green-600)" }}>{fmtBytes(data?.summary.totalDownloadBytes ?? 0, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "bwTotalUpload")}</div>
          <div className="v" style={{ color: "#3b82f6" }}>{fmtBytes(data?.summary.totalUploadBytes ?? 0, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "bwTotalUsage")}</div>
          <div className="v">{fmtBytes(data?.summary.totalUsageBytes ?? 0, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "bwActiveUsers")}</div>
          <div className="v">{formatNum(data?.summary.activeUsers ?? 0, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "bwTopUser")}</div>
          <div className="v" style={{ fontSize: 16 }}>
            {data?.summary.topUser ? (
              <>
                <Link href={`/clients/profile/?id=${data.summary.topUser.id}`} style={{ color: "var(--green-600)" }}>
                  {data.summary.topUser.name}
                </Link>{" "}
                ({fmtBytes(data.summary.topUser.totalBytes, lang)})
              </>
            ) : (
              t(lang, "bwNoLiveData")
            )}
          </div>
        </div>
      </div>

      {/* Part 2: Day-wise Two-Series Graph (Upload + Download) + Day Table */}
      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <h3 style={{ margin: 0 }}>{t(lang, "dailyTrafficTitle")}</h3>
          <div style={{ display: "flex", gap: 14, fontSize: 12.5 }}>
            <span style={{ color: "var(--green-600)", fontWeight: 600 }}>■ Download</span>
            <span style={{ color: "#3b82f6", fontWeight: 600 }}>■ Upload</span>
          </div>
        </div>

        {days.length === 0 ? (
          <p style={{ color: "var(--muted)", marginTop: 12 }}>{t(lang, "bwNoLiveData")}</p>
        ) : (
          <div className="bars" style={{ marginTop: 14, height: 120, alignItems: "flex-end", gap: 3 }}>
            {calendarDays.map(({ dNum, date, row }) => (
              <div
                key={date}
                style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "flex-end", height: "100%" }}
                title={row ? `${date}: Download ${fmtBytes(row.downloadBytes, lang)} · Upload ${fmtBytes(row.uploadBytes, lang)}` : `${date}: ${t(lang, "bwNoLiveData")}`}
              >
                {row ? (
                  <div style={{ display: "flex", gap: 2, alignItems: "flex-end", width: "100%", justifyContent: "center" }}>
                    <div style={{ width: "45%", maxWidth: 10, height: `${Math.max(4, Math.round((row.downloadBytes / maxSeries) * 90))}px`, background: "var(--green-600)", borderRadius: 2 }} />
                    <div style={{ width: "45%", maxWidth: 10, height: `${Math.max(4, Math.round((row.uploadBytes / maxSeries) * 90))}px`, background: "#3b82f6", borderRadius: 2 }} />
                  </div>
                ) : (
                  <div style={{ height: 4 }} />
                )}
                <div className="bar-label" style={{ fontSize: 10 }}>{formatNum(dNum, lang)}</div>
              </div>
            ))}
          </div>
        )}

        <h4 style={{ marginTop: 16, marginBottom: 8 }}>{t(lang, "bwDayListTitle")}</h4>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t(lang, "dateCol")}</th>
                <th>{t(lang, "downloadLabel")}</th>
                <th>{t(lang, "uploadLabel")}</th>
                <th>{t(lang, "totalLabel")}</th>
              </tr>
            </thead>
            <tbody>
              {days.map((d) => (
                <tr key={d.day}>
                  <td>{formatDisplayDate(d.day, lang)}</td>
                  <td style={{ color: "var(--green-600)" }}>{fmtBytes(d.downloadBytes, lang)}</td>
                  <td style={{ color: "#3b82f6" }}>{fmtBytes(d.uploadBytes, lang)}</td>
                  <td><strong>{fmtBytes(d.totalBytes, lang)}</strong></td>
                </tr>
              ))}
              {days.length === 0 && <tr><td colSpan={4} style={{ color: "var(--muted)" }}>{t(lang, "bwNoLiveData")}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {/* Part 3: Top 10 Users */}
      <div className="card" style={{ marginBottom: 16 }}>
        <h3>{t(lang, "bwTopUsersTitle")}</h3>
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table>
            <thead>
              <tr>
                <th>{t(lang, "bwRankCol")}</th>
                <th>PPPoE</th>
                <th>{t(lang, "clientPkgCol")}</th>
                <th>{t(lang, "totalLabel")}</th>
                <th>{t(lang, "bwShareCol")}</th>
              </tr>
            </thead>
            <tbody>
              {(data?.topUsers ?? []).map((u) => (
                <tr key={u.id}>
                  <td><strong>#{formatNum(u.rank, lang)}</strong></td>
                  <td>
                    <Link href={`/clients/profile/?id=${u.id}`} style={{ fontWeight: 700, color: "var(--green-600)" }}>
                      {u.pppoeUsername}
                    </Link>
                  </td>
                  <td>{u.packageName}</td>
                  <td><strong>{fmtBytes(u.totalBytes, lang)}</strong></td>
                  <td style={{ minWidth: 160 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <div style={{ flex: 1, height: 8, background: "var(--surface2)", borderRadius: 99, overflow: "hidden" }}>
                        <div style={{ width: `${Math.min(100, u.sharePercent)}%`, height: "100%", background: "var(--green-600)" }} />
                      </div>
                      <span style={{ fontSize: 12, width: 44 }}>{formatNum(u.sharePercent, lang)}%</span>
                    </div>
                  </td>
                </tr>
              ))}
              {(data?.topUsers ?? []).length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "bwNoLiveData")}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {/* Part 5: Picked Client Live Traffic Panel */}
      {liveClient && (
        <div className="card" style={{ marginBottom: 16, borderColor: "var(--green-600)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h3>{t(lang, "bwLiveTrafficTitle")}: {liveClient.client.name} (<code>{liveClient.client.pppoeUsername}</code>)</h3>
            <button type="button" className="sc-btn" onClick={() => setLiveClient(null)}>{t(lang, "closeBtn")}</button>
          </div>
          {!liveClient.hasLiveData ? (
            <p style={{ color: "var(--muted)", marginTop: 8 }}>{t(lang, "bwNoLiveData")}</p>
          ) : (
            <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
              {liveClient.sessions.map((s, idx) => (
                <div key={idx} style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 13.5 }}>
                  <span>{t(lang, "mikrotikRouter")}: <strong>{s.routerName ?? "—"}</strong></span>
                  <span>IP: <code>{s.assignedIp}</code></span>
                  <span style={{ color: "var(--green-600)" }}>{t(lang, "downloadLabel")}: <strong>{s.rxBps !== null ? fmtBps(s.rxBps, lang) : fmtBytes(s.downloadBytes, lang)}</strong></span>
                  <span style={{ color: "#3b82f6" }}>{t(lang, "uploadLabel")}: <strong>{s.txBps !== null ? fmtBps(s.txBps, lang) : fmtBytes(s.uploadBytes, lang)}</strong></span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Part 4: Client-wise Usage Table */}
      <div className="card">
        <div className="toolbar" style={{ marginBottom: 10 }}>
          <h3 style={{ margin: 0 }}>{t(lang, "bwClientUsageTitle")}</h3>
          <input
            placeholder={t(lang, "bwSearchPlaceholder")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            style={{ marginLeft: "auto" }}
          />
          <button type="button" className="sc-btn" onClick={() => setSort((s) => (s === "desc" ? "asc" : "desc"))}>
            {t(lang, "bwSortLabel")}: {sort === "desc" ? "↓" : "↑"}
          </button>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t(lang, "codeCol")}</th>
                <th>{t(lang, "nameCol")} / PPPoE</th>
                <th>{t(lang, "clientPkgCol")}</th>
                <th>{t(lang, "uploadLabel")}</th>
                <th>{t(lang, "downloadLabel")}</th>
                <th>{t(lang, "bwTotalMonthCol")}</th>
                <th>{t(lang, "sessionsLabel")}</th>
                <th>{t(lang, "bwLastLogoutCol")}</th>
                <th>{t(lang, "bwLifetimeCol")}</th>
              </tr>
            </thead>
            <tbody>
              {(data?.clients ?? []).map((cl) => (
                <tr key={cl.id} style={{ cursor: "pointer" }} onClick={() => pickClientLive(cl.id)}>
                  <td>{cl.code}</td>
                  <td>
                    <div><strong>{cl.name}</strong></div>
                    <div style={{ fontSize: 12 }}>
                      <Link href={`/clients/profile/?id=${cl.id}`} onClick={(e) => e.stopPropagation()} style={{ color: "var(--green-600)" }}>
                        {cl.pppoeUsername}
                      </Link>
                    </div>
                  </td>
                  <td>{cl.packageName}</td>
                  <td>{cl.hasMonthData ? fmtBytes(cl.uploadBytes, lang) : t(lang, "bwNoLiveData")}</td>
                  <td>{cl.hasMonthData ? fmtBytes(cl.downloadBytes, lang) : t(lang, "bwNoLiveData")}</td>
                  <td><strong>{cl.hasMonthData ? fmtBytes(cl.totalBytes, lang) : t(lang, "bwNoLiveData")}</strong></td>
                  <td>{formatNum(cl.sessions, lang)}</td>
                  <td style={{ fontSize: 12 }}>
                    {cl.lastLoggedOutAt ? formatDateTime(cl.lastLoggedOutAt, lang) : "—"}
                  </td>
                  <td><strong>{cl.lifetimeBytes > 0 || cl.hasMonthData ? fmtBytes(cl.lifetimeBytes, lang) : t(lang, "bwNoLiveData")}</strong></td>
                </tr>
              ))}
              {(data?.clients ?? []).length === 0 && (
                <tr><td colSpan={9} style={{ color: "var(--muted)" }}>{t(lang, "bwNoLiveData")}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </Shell>
  );
}

"use client";
import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatNum, formatStatusLabel } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";

interface LiveSummary {
  activeSessionsNow: number;
  ipsInUse: number;
  publicIpsInUse: number;
  sessionsToday: number;
}

interface LiveSessionRow {
  id: string;
  clientId: string | null;
  pppoeUsername: string;
  clientName: string | null;
  assignedIp: string;
  publicIp: string | null;
  publicIpMode: "direct" | "nat" | null;
  macAddress: string | null;
  routerId: string | null;
  routerName: string | null;
  oltId: string | null;
  oltName: string | null;
  ponPort: string | null;
  startedAt: string;
  durationSeconds: number;
}

interface ReverseRow {
  id: string;
  clientId: string | null;
  pppoeUsername: string;
  clientName: string | null;
  assignedIp: string;
  publicIp: string | null;
  publicIpMode: "direct" | "nat" | null;
  matchedOn: "assigned" | "public" | "both";
  macAddress: string | null;
  routerName: string | null;
  oltName: string | null;
  ponPort: string | null;
  startedAt: string;
  endedAt: string | null;
  state: "active" | "ended";
  archived: boolean;
}

interface HistoryRow {
  id: string;
  clientId: string | null;
  pppoeUsername: string;
  clientName: string | null;
  assignedIp: string;
  publicIp: string | null;
  publicIpMode: "direct" | "nat" | null;
  macAddress: string | null;
  routerName: string | null;
  oltName: string | null;
  ponPort: string | null;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
  terminateCause: string | null;
  archived: boolean;
}

function fmtDt(iso: string | null | undefined, lang: Lang): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(lang === "bn" ? "bn-BD" : "en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function fmtDur(sec: number, lang: Lang): string {
  const s = Math.max(0, Math.floor(sec || 0));
  if (s < 60) return `${formatNum(s, lang)} ${t(lang, "alertDurSec")}`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${formatNum(min, lang)} ${t(lang, "alertDurMin")}`;
  const hr = Math.floor(min / 60);
  const rem = min % 60;
  return rem > 0
    ? `${formatNum(hr, lang)} ${t(lang, "alertDurHr")} ${formatNum(rem, lang)} ${t(lang, "alertDurMin")}`
    : `${formatNum(hr, lang)} ${t(lang, "alertDurHr")}`;
}

function formatOltCell(oltName: string | null, ponPort: string | null): string {
  if (!oltName) return "—";
  return ponPort ? `${oltName} · ${ponPort}` : oltName;
}

function PublicIpCell({ ip, mode, lang }: { ip: string | null; mode: "direct" | "nat" | null; lang: Lang }) {
  if (!ip) return <span style={{ color: "var(--muted)" }}>—</span>;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
      <code>{ip}</code>
      {mode && (
        <span className={`pill ${mode === "direct" ? "green" : "amber"}`}>
          {mode === "direct" ? t(lang, "ipDirectTag") : t(lang, "ipNatTag")}
        </span>
      )}
    </div>
  );
}

export default function IpLogsPage() {
  const { lang } = useAppShell();
  const [summary, setSummary] = useState<LiveSummary>({
    activeSessionsNow: 0,
    ipsInUse: 0,
    publicIpsInUse: 0,
    sessionsToday: 0,
  });

  // Part 2: Live sessions
  const [liveQ, setLiveQ] = useState("");
  const [liveItems, setLiveItems] = useState<LiveSessionRow[]>([]);

  // Part 3: Reverse search
  const [ip, setIp] = useState("");
  const [at, setAt] = useState("");
  const [revSearched, setRevSearched] = useState(false);
  const [revItems, setRevItems] = useState<ReverseRow[]>([]);

  // Part 4: History
  const [histQ, setHistQ] = useState("");
  const [histRouterId, setHistRouterId] = useState("");
  const [histOltId, setHistOltId] = useState("");
  const [histFrom, setHistFrom] = useState("");
  const [histTo, setHistTo] = useState("");
  const [histPage, setHistPage] = useState(1);
  const [histTotalPages, setHistTotalPages] = useState(1);
  const [histTotal, setHistTotal] = useState(0);
  const [histItems, setHistItems] = useState<HistoryRow[]>([]);
  const [routerOpts, setRouterOpts] = useState<{ id: string; name: string }[]>([]);
  const [oltOpts, setOltOpts] = useState<{ id: string; name: string }[]>([]);

  const [err, setErr] = useState<string | null>(null);

  const loadLive = useCallback(() => {
    const qs = liveQ.trim() ? `?q=${encodeURIComponent(liveQ.trim())}` : "";
    api<{ summary: LiveSummary; items: LiveSessionRow[] }>(`/v1/merchant/ip-logs/live${qs}`)
      .then((res) => {
        setSummary(res.summary);
        setLiveItems(res.items);
        setErr(null);
      })
      .catch((e: Error) => setErr(e.message));
  }, [liveQ]);

  const loadHistory = useCallback(() => {
    const p = new URLSearchParams();
    p.set("page", String(histPage));
    p.set("pageSize", "25");
    if (histQ.trim()) p.set("q", histQ.trim());
    if (histRouterId) p.set("routerId", histRouterId);
    if (histOltId) p.set("oltId", histOltId);
    if (histFrom) p.set("from", new Date(`${histFrom}T00:00:00+06:00`).toISOString());
    if (histTo) p.set("to", new Date(`${histTo}T23:59:59+06:00`).toISOString());

    api<{
      items: HistoryRow[];
      total: number;
      totalPages: number;
      filters: { routers: { id: string; name: string }[]; olts: { id: string; name: string }[] };
    }>(`/v1/merchant/ip-logs/history?${p}`)
      .then((res) => {
        setHistItems(res.items);
        setHistTotal(res.total);
        setHistTotalPages(res.totalPages);
        setRouterOpts(res.filters.routers);
        setOltOpts(res.filters.olts);
      })
      .catch((e: Error) => setErr(e.message));
  }, [histPage, histQ, histRouterId, histOltId, histFrom, histTo]);

  useEffect(() => {
    const tm = setTimeout(() => loadLive(), 200);
    return () => clearTimeout(tm);
  }, [loadLive]);

  useEffect(() => {
    const tm = setTimeout(() => loadHistory(), 200);
    return () => clearTimeout(tm);
  }, [loadHistory]);

  const runReverseSearch = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      const isoAt = new Date(at).toISOString();
      const res = await api<{ items: ReverseRow[] }>(
        `/v1/merchant/ip-logs/reverse?ip=${encodeURIComponent(ip.trim())}&at=${encodeURIComponent(isoAt)}`,
      );
      setRevItems(res.items);
      setRevSearched(true);
    } catch (ex) {
      setErr((ex as Error).message);
    }
  };

  const exportReverseCsv = () => {
    const headers = ["PPPoE", "Client Name", "Assigned IP", "Public IP", "Public Mode", "Matched On", "MAC", "MikroTik", "OLT", "PON", "Started", "Ended"];
    const lines = [headers.join(",")];
    for (const r of revItems) {
      const row = [
        r.pppoeUsername,
        r.clientName ?? "",
        r.assignedIp,
        r.publicIp ?? "",
        r.publicIpMode ?? "",
        r.matchedOn,
        r.macAddress ?? "",
        r.routerName ?? "",
        r.oltName ?? "",
        r.ponPort ?? "",
        r.startedAt,
        r.endedAt ?? "Still active",
      ].map((v) => `"${String(v).replace(/"/g, '""')}"`);
      lines.push(row.join(","));
    }
    const blob = new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `btrc-ip-log-${ip.trim() || "search"}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Shell>
      <div className="toolbar" style={{ alignItems: "center", marginBottom: 14 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "ipPageTitle")}</h2>
      </div>

      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {/* Part 1: 4 Summary Cards */}
      <div className="stats" style={{ marginBottom: 16 }}>
        <div className="stat">
          <div className="k">{t(lang, "ipActiveSessionsCard")}</div>
          <div className="v" style={{ color: "var(--green-600)" }}>{formatNum(summary.activeSessionsNow, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "ipIpsInUseCard")}</div>
          <div className="v">{formatNum(summary.ipsInUse, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "ipPublicIpsCard")}</div>
          <div className="v">{formatNum(summary.publicIpsInUse, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "ipSessionsTodayCard")}</div>
          <div className="v">{formatNum(summary.sessionsToday, lang)}</div>
        </div>
      </div>

      {/* Part 2: Live Sessions */}
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="toolbar" style={{ alignItems: "center", marginBottom: 10 }}>
          <h3 style={{ margin: 0 }}>{t(lang, "ipLiveTitle")} ({formatNum(liveItems.length, lang)})</h3>
          <input
            style={{ marginLeft: "auto" }}
            placeholder={t(lang, "ipSearchLivePlaceholder")}
            value={liveQ}
            onChange={(e) => setLiveQ(e.target.value)}
          />
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>PPPoE</th>
                <th>{t(lang, "clientNameCol")}</th>
                <th>{t(lang, "ipAssignedIpCol")}</th>
                <th>{t(lang, "ipPublicIpCol")}</th>
                <th>MAC</th>
                <th>MikroTik</th>
                <th>OLT</th>
                <th>{t(lang, "startedCol")}</th>
                <th>{t(lang, "ipDurationSoFarCol")}</th>
                <th>{t(lang, "statusCol")}</th>
              </tr>
            </thead>
            <tbody>
              {liveItems.map((r) => (
                <tr key={r.id}>
                  <td>
                    {r.clientId ? (
                      <Link href={`/clients/profile/?id=${encodeURIComponent(r.clientId)}`} style={{ fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <ClientStatusDot online={true} lang={lang} />
                        {r.pppoeUsername}
                      </Link>
                    ) : (
                      <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <ClientStatusDot online={true} lang={lang} />
                        {r.pppoeUsername}
                      </strong>
                    )}
                  </td>
                  <td>{r.clientName ?? "—"}</td>
                  <td><code>{r.assignedIp}</code></td>
                  <td><PublicIpCell ip={r.publicIp} mode={r.publicIpMode} lang={lang} /></td>
                  <td><code>{r.macAddress ?? "—"}</code></td>
                  <td>{r.routerName ?? "—"}</td>
                  <td>{formatOltCell(r.oltName, r.ponPort)}</td>
                  <td style={{ fontSize: 12.5 }}>{fmtDt(r.startedAt, lang)}</td>
                  <td>{fmtDur(r.durationSeconds, lang)}</td>
                  <td><span className="pill green">{formatStatusLabel("active", lang)}</span></td>
                </tr>
              ))}
              {liveItems.length === 0 && (
                <tr><td colSpan={10} style={{ color: "var(--muted)" }}>{t(lang, "ipNoLiveSessions")}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Part 3: Reverse Search (BTRC Compliance) */}
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="toolbar" style={{ alignItems: "center" }}>
          <div>
            <h3 style={{ margin: 0 }}>{t(lang, "ipReverseTitle")}</h3>
            <div style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 4 }}>{t(lang, "ipBtrcNote")}</div>
          </div>
          {revItems.length > 0 && (
            <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
              <button type="button" className="sc-btn" onClick={exportReverseCsv}>{t(lang, "ipExportCsvBtn")}</button>
              <button type="button" className="sc-btn" onClick={() => window.print()}>{t(lang, "ipPrintBtn")}</button>
            </div>
          )}
        </div>

        <form onSubmit={runReverseSearch} className="toolbar" style={{ marginTop: 10 }}>
          <input required placeholder={t(lang, "ipAddressPlaceholder")} value={ip} onChange={(e) => setIp(e.target.value)} />
          <input required type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
          <button type="submit" className="sc-btn primary">{t(lang, "searchIpBtn")}</button>
        </form>

        {revSearched && revItems.length === 0 ? (
          <div className="notice">{t(lang, "ipNoReverseMatch")}</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>PPPoE</th>
                  <th>{t(lang, "clientNameCol")}</th>
                  <th>IP</th>
                  <th>MAC</th>
                  <th>MikroTik</th>
                  <th>OLT</th>
                  <th>{t(lang, "startedCol")}</th>
                  <th>{t(lang, "endedCol")}</th>
                </tr>
              </thead>
              <tbody>
                {revItems.map((r) => (
                  <tr key={`${r.state}-${r.archived ? "arch" : "hot"}-${r.id}`}>
                    <td>
                      {r.clientId ? (
                        <Link href={`/clients/profile/?id=${encodeURIComponent(r.clientId)}`} style={{ fontWeight: 700 }}>
                          {r.pppoeUsername}
                        </Link>
                      ) : r.pppoeUsername}
                    </td>
                    <td>{r.clientName ?? "—"}</td>
                    <td>
                      <div><code>{r.assignedIp}</code></div>
                      {r.publicIp && <PublicIpCell ip={r.publicIp} mode={r.publicIpMode} lang={lang} />}
                      <span className="pill gray" style={{ marginTop: 4 }}>
                        {t(lang, "ipMatchedOnCol")}:{" "}
                        {r.matchedOn === "both" ? t(lang, "ipMatchedBoth") : r.matchedOn === "public" ? t(lang, "ipMatchedPublic") : t(lang, "ipMatchedAssigned")}
                      </span>
                    </td>
                    <td><code>{r.macAddress ?? "—"}</code></td>
                    <td>{r.routerName ?? "—"}</td>
                    <td>{formatOltCell(r.oltName, r.ponPort)}</td>
                    <td style={{ fontSize: 12.5 }}>{fmtDt(r.startedAt, lang)}</td>
                    <td style={{ fontSize: 12.5 }}>
                      {r.endedAt ? fmtDt(r.endedAt, lang) : <span className="pill green">{t(lang, "ipStillActive")}</span>}
                    </td>
                  </tr>
                ))}
                {!revSearched && revItems.length === 0 && (
                  <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "enterIpHint")}</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Part 4: Session History (Ended + Archived) */}
      <div className="card">
        <h3>{t(lang, "ipHistoryTitle")} ({formatNum(histTotal, lang)})</h3>
        <div className="toolbar" style={{ marginTop: 10, marginBottom: 12 }}>
          <input
            placeholder={t(lang, "ipSearchHistoryPlaceholder")}
            value={histQ}
            onChange={(e) => { setHistQ(e.target.value); setHistPage(1); }}
          />
          <select value={histRouterId} onChange={(e) => { setHistRouterId(e.target.value); setHistPage(1); }}>
            <option value="">{t(lang, "ipAllRoutersOpt")}</option>
            {routerOpts.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
          <select value={histOltId} onChange={(e) => { setHistOltId(e.target.value); setHistPage(1); }}>
            <option value="">{t(lang, "ipAllOltsOpt")}</option>
            {oltOpts.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
          <DateInput value={histFrom} onChange={(v) => { setHistFrom(v); setHistPage(1); }} />
          <DateInput value={histTo} onChange={(v) => { setHistTo(v); setHistPage(1); }} />
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>PPPoE</th>
                <th>{t(lang, "clientNameCol")}</th>
                <th>{t(lang, "ipAssignedIpCol")}</th>
                <th>{t(lang, "ipPublicIpCol")}</th>
                <th>MAC</th>
                <th>MikroTik</th>
                <th>OLT</th>
                <th>{t(lang, "startedCol")}</th>
                <th>{t(lang, "endedCol")}</th>
                <th>{t(lang, "ipDurationCol")}</th>
              </tr>
            </thead>
            <tbody>
              {histItems.map((r) => (
                <tr key={`${r.archived ? "arch" : "hot"}-${r.id}`}>
                  <td>
                    {r.clientId ? (
                      <Link href={`/clients/profile/?id=${encodeURIComponent(r.clientId)}`} style={{ fontWeight: 700 }}>
                        {r.pppoeUsername}
                      </Link>
                    ) : r.pppoeUsername}
                    {r.archived && <span className="pill gray" style={{ marginLeft: 6 }}>{t(lang, "ipArchivedBadge")}</span>}
                  </td>
                  <td>{r.clientName ?? "—"}</td>
                  <td><code>{r.assignedIp}</code></td>
                  <td><PublicIpCell ip={r.publicIp} mode={r.publicIpMode} lang={lang} /></td>
                  <td><code>{r.macAddress ?? "—"}</code></td>
                  <td>{r.routerName ?? "—"}</td>
                  <td>{formatOltCell(r.oltName, r.ponPort)}</td>
                  <td style={{ fontSize: 12.5 }}>{fmtDt(r.startedAt, lang)}</td>
                  <td style={{ fontSize: 12.5 }}>{fmtDt(r.endedAt, lang)}</td>
                  <td>{fmtDur(r.durationSeconds, lang)}</td>
                </tr>
              ))}
              {histItems.length === 0 && (
                <tr><td colSpan={10} style={{ color: "var(--muted)" }}>{t(lang, "ipNoHistory")}</td></tr>
              )}
            </tbody>
          </table>
        </div>

        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", alignItems: "center", marginTop: 12 }}>
          <button type="button" className="sc-btn" disabled={histPage <= 1} onClick={() => setHistPage((p) => Math.max(1, p - 1))}>
            ←
          </button>
          <span style={{ fontSize: 13 }}>
            {t(lang, "pageLabel")} {formatNum(histPage, lang)} / {formatNum(histTotalPages, lang)}
          </span>
          <button type="button" className="sc-btn" disabled={histPage >= histTotalPages} onClick={() => setHistPage((p) => p + 1)}>
            →
          </button>
        </div>
      </div>
    </Shell>
  );
}

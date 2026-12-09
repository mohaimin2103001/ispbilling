"use client";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatNum } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";

interface OnlineRow {
  rowKey: string;
  sessionId: string | null;
  clientId: string;
  clientCode: string;
  clientName: string;
  pppoeUsername: string;
  packageName: string;
  assignedIp: string | null;
  macAddress: string | null;
  routerId: string | null;
  routerName: string | null;
  startedAt: string | null;
  lastSeenAt: string | null;
  uploadBytes: string;
  downloadBytes: string;
  lastLogoutAt: string | null;
  lastLogoutReason: string | null;
  status: "online" | "offline" | "unknown";
  duplicateLogin: boolean;
}

interface OnlineResponse {
  counts: { online: number; offline: number; unknown: number };
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  items: OnlineRow[];
}

function formatBytes(raw: string | number, lang: Lang): string {
  const bytes = Number(raw || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return `${formatNum(0, lang)} B`;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${formatNum(val >= 10 || idx === 0 ? Math.round(val) : val.toFixed(1), lang)} ${units[idx]}`;
}

function formatUptime(startedAt: string | null, lang: Lang): string {
  if (!startedAt) return "—";
  const sec = Math.max(0, Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const du = t(lang, "daysShortUnit");
  const hu = t(lang, "hoursUnit");
  const mu = lang === "bn" ? "মি." : "m";
  const su = lang === "bn" ? "সে." : "s";
  if (d > 0) return `${formatNum(d, lang)}${du} ${formatNum(h, lang)}${hu} ${formatNum(m, lang)}${mu}`;
  if (h > 0) return `${formatNum(h, lang)}${hu} ${formatNum(m, lang)}${mu}`;
  if (m > 0) return `${formatNum(m, lang)}${mu} ${formatNum(s, lang)}${su}`;
  return `${formatNum(s, lang)}${su}`;
}

function formatLogoutReason(key: string | null, lang: Lang): string {
  if (!key) return t(lang, "logout_unknown");
  const mapKey = `logout_${key}` as
    | "logout_disconnected_by_staff"
    | "logout_session_cleared_by_staff"
    | "logout_line_off"
    | "logout_user_side"
    | "logout_unknown";
  const translated = t(lang, mapKey);
  return translated === mapKey ? key : translated;
}

export default function OnlineOfflinePage() {
  const router = useRouter();
  const { me, lang } = useAppShell();
  const [filter, setFilter] = useState<"all" | "online" | "offline">("all");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<OnlineResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({
        filter,
        page: String(page),
        pageSize: "50",
      });
      if (q.trim()) params.set("q", q.trim());
      const res = await api<OnlineResponse>(`/v1/merchant/online?${params}`);
      setData(res);
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to load online status");
    }
  }, [filter, q, page]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void load();
    }, 200);
    return () => clearTimeout(timer);
  }, [load]);

  // Auto-refresh every 30 seconds without reloading the page
  useEffect(() => {
    const id = setInterval(() => {
      void load();
    }, 30_000);
    return () => clearInterval(id);
  }, [load]);

  const canSessionClear = Boolean(me?.permissions.includes("clients.session_clear"));

  async function handleAction(row: OnlineRow, mode: "disconnect" | "session_clear") {
    const confirmMsg = mode === "disconnect" ? t(lang, "confirmDisconnect") : t(lang, "confirmSessionClear");
    if (!window.confirm(confirmMsg)) return;
    setBusyKey(row.rowKey);
    setNotice(null);
    setErr(null);
    try {
      await api(mode === "disconnect" ? "/v1/merchant/online/disconnect" : "/v1/merchant/online/session-clear", {
        method: "POST",
        json: row.sessionId ? { sessionId: Number(row.sessionId), clientId: row.clientId } : { clientId: row.clientId },
      });
      setNotice(mode === "disconnect" ? t(lang, "disconnectedMsg") : t(lang, "sessionClearedMsg"));
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusyKey(null);
    }
  }

  const counts = data?.counts ?? { online: 0, offline: 0, unknown: 0 };

  return (
    <Shell>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 14 }}>
        <h2>{t(lang, "onlineOfflineNav")}</h2>
        <span style={{ fontSize: 12.5, color: "var(--muted)" }}>{t(lang, "autoRefreshNote")}</span>
      </div>

      {/* Three counts at the top */}
      <div className="stats" style={{ marginBottom: 16 }}>
        <div className="stat clickable" onClick={() => { setFilter("online"); setPage(1); }}>
          <div className="k">{t(lang, "onlineCountLabel")}</div>
          <div className="v" style={{ color: "var(--green-600)" }}>{counts.online}</div>
        </div>
        <div className="stat clickable" onClick={() => { setFilter("offline"); setPage(1); }}>
          <div className="k">{t(lang, "offlineCountLabel")}</div>
          <div className="v" style={{ color: "var(--red)" }}>{counts.offline}</div>
        </div>
        <div className="stat clickable" onClick={() => { setFilter("all"); setPage(1); }}>
          <div className="k">{t(lang, "unknownCountLabel")}</div>
          <div className="v" style={{ color: "var(--muted)" }}>{counts.unknown}</div>
        </div>
      </div>

      {/* Three filter tabs + Search */}
      <div className="toolbar" style={{ alignItems: "center" }}>
        <div style={{ display: "flex", gap: 6 }}>
          {(["all", "online", "offline"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              className={`sc-btn ${filter === tab ? "primary" : ""}`}
              onClick={() => { setFilter(tab); setPage(1); }}
            >
              {tab === "all" ? t(lang, "allTab") : tab === "online" ? t(lang, "onlineTab") : t(lang, "offlineTab")}
            </button>
          ))}
        </div>
        <input
          placeholder={t(lang, "onlineSearchPlaceholder")}
          value={q}
          onChange={(e) => { setQ(e.target.value); setPage(1); }}
        />
      </div>

      {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t(lang, "clientNameCol")}</th>
              <th>{t(lang, "pppoeCol")}</th>
              <th>{t(lang, "packageCol")}</th>
              <th>{t(lang, "ipCol")}</th>
              <th>{t(lang, "macCol")}</th>
              <th>{t(lang, "routerCol")}</th>
              <th>{filter === "offline" ? t(lang, "lastSeenCol") : `${t(lang, "connectedSinceCol")} / ${t(lang, "lastSeenCol")}`}</th>
              <th>{filter === "offline" ? t(lang, "logoutReasonCol") : `${t(lang, "uptimeCol")} / ${t(lang, "logoutReasonCol")}`}</th>
              <th>{t(lang, "uploadCol")}</th>
              <th>{t(lang, "downloadCol")}</th>
              <th>{t(lang, "statusCol")}</th>
              <th>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {(data?.items ?? []).map((row) => (
              <tr key={row.rowKey}>
                <td>
                  <strong>{row.clientName}</strong>
                  {row.duplicateLogin && (
                    <span className="pill amber" style={{ marginLeft: 6, fontSize: 11 }}>
                      {t(lang, "duplicateLoginBadge")}
                    </span>
                  )}
                </td>
                <td>{row.pppoeUsername}</td>
                <td>{row.packageName}</td>
                <td>{row.assignedIp ?? "—"}</td>
                <td>{row.macAddress ?? "—"}</td>
                <td>{row.routerName ?? "—"}</td>
                <td>
                  {row.status === "online"
                    ? formatDateTime(row.startedAt, lang)
                    : formatDateTime(row.lastSeenAt ?? row.lastLogoutAt, lang)}
                </td>
                <td>
                  {row.status === "online"
                    ? formatUptime(row.startedAt, lang)
                    : row.status === "offline"
                      ? formatLogoutReason(row.lastLogoutReason, lang)
                      : "—"}
                </td>
                <td>{row.status === "online" ? formatBytes(row.uploadBytes, lang) : "—"}</td>
                <td>{row.status === "online" ? formatBytes(row.downloadBytes, lang) : "—"}</td>
                <td>
                  <span className={`pill ${row.status === "online" ? "green" : row.status === "offline" ? "red" : "gray"}`}>
                    {row.status === "online"
                      ? t(lang, "onlineStatus")
                      : row.status === "offline"
                        ? t(lang, "offlineStatus")
                        : t(lang, "unknownStatus")}
                  </span>
                </td>
                <td>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {canSessionClear && row.status === "online" && (
                      <button
                        type="button"
                        className="sc-btn"
                        disabled={busyKey === row.rowKey}
                        onClick={() => handleAction(row, "disconnect")}
                      >
                        {t(lang, "disconnectBtn")}
                      </button>
                    )}
                    {canSessionClear && (
                      <button
                        type="button"
                        className="sc-btn"
                        disabled={busyKey === row.rowKey}
                        onClick={() => handleAction(row, "session_clear")}
                      >
                        {t(lang, "sessionClearBtn")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="sc-btn"
                      onClick={() => router.push(`/clients/profile/?id=${row.clientId}`)}
                    >
                      {t(lang, "viewProfileBtn")}
                    </button>
                    <button
                      type="button"
                      className="sc-btn"
                      onClick={() =>
                        router.push(
                          `/tickets/?clientId=${row.clientId}&clientName=${encodeURIComponent(row.clientName)}&pppoe=${encodeURIComponent(row.pppoeUsername)}`,
                        )
                      }
                    >
                      {t(lang, "createTicketBtn")}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
            {(data?.items?.length ?? 0) === 0 && (
              <tr>
                <td colSpan={12} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Backend-driven pagination */}
      {data && data.totalPages > 1 && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 14 }}>
          <button
            type="button"
            className="sc-btn"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            {t(lang, "prevPage")}
          </button>
          <span style={{ fontSize: 13.5, color: "var(--muted)" }}>
            {t(lang, "pageOf")} {data.page} / {data.totalPages} ({data.total})
          </span>
          <button
            type="button"
            className="sc-btn"
            disabled={page >= data.totalPages}
            onClick={() => setPage((p) => Math.min(data.totalPages, p + 1))}
          >
            {t(lang, "nextPage")}
          </button>
        </div>
      )}
    </Shell>
  );
}

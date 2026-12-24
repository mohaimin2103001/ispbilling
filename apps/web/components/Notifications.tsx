"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { localizedType } from "../lib/alertText";
import { api } from "../lib/api";
import { formatDateTime, formatMoney, formatNum } from "../lib/format";
import { t, tf, type Lang } from "../lib/i18n";
import { Icon } from "./Icon";

export interface PanelNotif { id: string; kind: string; amountPaisa: number; message: string; readAt: string | null; createdAt: string }
interface Alert { id: string; alertType: string; severity: string; state: string; deviceName: string; startedAt: string }
interface Group { key: string; type: string; device: string; critical: boolean; count: number; latest: string }

/** 40 equal alerts of one device are one line with a number, not 40 lines. */
function group(list: Alert[]): Group[] {
  const map = new Map<string, Group>();
  for (const a of list) {
    if (a.state !== "active") continue;
    const key = `${a.deviceName}|${a.alertType}`;
    const g = map.get(key);
    if (!g) map.set(key, { key, type: a.alertType, device: a.deviceName, critical: a.severity === "critical", count: 1, latest: a.startedAt });
    else {
      g.count += 1;
      g.critical ||= a.severity === "critical";
      if (a.startedAt > g.latest) g.latest = a.startedAt;
    }
  }
  return [...map.values()].sort((a, b) => Number(b.critical) - Number(a.critical) || b.latest.localeCompare(a.latest));
}

export function Notifications({ lang, canAlerts, unmatched, items, setItems, onClose }: {
  lang: Lang; canAlerts: boolean; unmatched: number; items: PanelNotif[]; setItems: (f: (prev: PanelNotif[]) => PanelNotif[]) => void; onClose: () => void;
}) {
  const [groups, setGroups] = useState<Group[] | null>(canAlerts ? null : []);
  const [failed, setFailed] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    if (canAlerts) api<{ open: Alert[] }>("/v1/merchant/alerts").then((r) => setGroups(group(r.open))).catch(() => { setGroups([]); setFailed(true); });
    const away = (e: MouseEvent) => {
      if (!box.current?.parentElement?.contains(e.target as Node)) close.current();
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [canAlerts]);

  const read = async (id: string | null) => {
    await api(`/v1/merchant/accounts/notifications/${id ? `${id}/read` : "read-all"}`, { method: "POST" });
    const now = new Date().toISOString();
    setItems((prev) => prev.map((x) => (id === null || x.id === id ? { ...x, readAt: x.readAt ?? now } : x)));
  };
  const total = groups?.reduce((s, g) => s + g.count, 0) ?? 0;
  const empty = groups !== null && !groups.length && !unmatched && !items.length && !failed;

  return (
    <div className="pop-panel notif" ref={box} role="dialog" aria-label={t(lang, "notificationsTitle")}>
      <div className="notif-head">
        <strong>{t(lang, "notificationsTitle")}</strong>
        {items.some((n) => !n.readAt) && <button type="button" className="sc-btn" onClick={() => void read(null)}>{t(lang, "markAllReadBtn")}</button>}
      </div>
      {unmatched > 0 && (
        <Link href="/payments/" className="notif-row" onClick={onClose}>
          <span className="notif-dot warn" />
          <span><b>{t(lang, "unmatchedPaymentsLabel")}</b><small>{tf(lang, "nt_waiting", { n: formatNum(unmatched, lang) })}</small></span>
          <Icon name="chevron" size={14} />
        </Link>
      )}
      {items.slice(0, 25).map((n) => (
        <div key={n.id} className={`notif-row${n.readAt ? " read" : ""}`}>
          <span className={`notif-dot${n.readAt ? "" : " info"}`} />
          <span>
            <b>{n.kind === "deposit_reminder" ? tf(lang, "nt_deposit", { a: formatMoney(Number(n.amountPaisa), lang) }) : n.message}</b>
            <small>{formatDateTime(n.createdAt, lang)}</small>
          </span>
          {!n.readAt && <button type="button" className="sc-btn" onClick={() => void read(n.id)}>{t(lang, "markReadBtn")}</button>}
        </div>
      ))}
      {canAlerts && groups === null && <p className="notif-none">{t(lang, "nt_loading")}</p>}
      {failed && <p className="notif-none">{t(lang, "nt_failed")}</p>}
      {groups?.slice(0, 8).map((g) => (
        <Link key={g.key} href="/alerts/" className="notif-row" onClick={onClose}>
          <span className={`notif-dot ${g.critical ? "bad" : "warn"}`} />
          <span><b>{g.device}: {localizedType(g.type, lang)}</b><small>{formatDateTime(g.latest, lang)}</small></span>
          {g.count > 1 && <span className={`pill ${g.critical ? "red" : "amber"}`}>{formatNum(g.count, lang)}</span>}
        </Link>
      ))}
      {empty && <p className="notif-none">{t(lang, "noNotificationsMsg")}</p>}
      {total > 0 && <Link href="/alerts/" className="notif-all" onClick={onClose}>{tf(lang, "nt_all", { n: formatNum(total, lang) })}</Link>}
    </div>
  );
}

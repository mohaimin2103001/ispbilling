"use client";
import { useCallback, useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatNum } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";

interface Entry {
  seq: number;
  actorId: string | null;
  actorName?: string | null;
  action: string;
  entity: string | null;
  entityId: string | null;
  diff?: Record<string, unknown> | null;
  createdAt: string;
}
type Verify = { ok: true; entries: number } | { ok: false; entries: number; brokenAt: number };

function humanActionDesc(e: Entry, lang: Lang): string {
  const actMap: Record<string, { en: string; bn: string }> = {
    "client.created": { en: "Created client", bn: "নতুন ক্লায়েন্ট যোগ" },
    "client.updated": { en: "Updated client profile", bn: "ক্লায়েন্ট প্রোফাইল আপডেট" },
    "client.transferred": { en: "Transferred client owner / hierarchy", bn: "ক্লায়েন্ট ট্রান্সফার" },
    "client.blocked": { en: "Blocked / locked client", bn: "ক্লায়েন্ট ব্লক/লক" },
    "client.unblocked": { en: "Unblocked client", bn: "ক্লায়েন্ট আনব্লক" },
    "client.line_enabled": { en: "Enabled client line", bn: "ক্লায়েন্ট লাইন চালু" },
    "client.line_disabled": { en: "Disabled client line", bn: "ক্লায়েন্ট লাইন বন্ধ" },
    "payment.collected": { en: "Collected payment / recharge", bn: "পেমেন্ট / রিচার্জ সংগ্রহ" },
    "payment.refunded": { en: "Refunded payment", bn: "পেমেন্ট রিফান্ড" },
    "router.created": { en: "Added MikroTik router", bn: "MikroTik রাউটার যোগ" },
    "router.deleted": { en: "Deleted MikroTik router", bn: "MikroTik রাউটার মোছা" },
    "router.select_clients_imported": { en: "Imported selected PPPoE clients from MikroTik", bn: "MikroTik থেকে নির্বাচিত ক্লায়েন্ট ইম্পোর্ট" },
    "ticket.created": { en: "Created support ticket", bn: "সাপোর্ট টিকেট তৈরি" },
    "ticket.closed": { en: "Closed support ticket", bn: "সাপোর্ট টিকেট বন্ধ" },
    "ticket.assigned_field": { en: "Assigned ticket to Field team", bn: "টিকেট ফিল্ড টিমে অ্যাসাইন" },
    "asset.created": { en: "Added asset", bn: "অ্যাসেট যোগ" },
    "asset.moved": { en: "Moved asset location / custodian", bn: "অ্যাসেট স্থানান্তর" },
    "asset.deleted": { en: "Deleted asset", bn: "অ্যাসেট মোছা" },
  };
  const label = actMap[e.action]?.[lang] ?? e.action.replace(/[._]/g, " ");
  const d = e.diff && typeof e.diff === "object" ? e.diff : null;
  const parts: string[] = [];
  if (d) {
    if (d.name) parts.push(String(d.name));
    if (d.pppoeUsername) parts.push(String(d.pppoeUsername));
    if (d.subject) parts.push(String(d.subject));
    if (d.title) parts.push(String(d.title));
    if (d.imported !== undefined) parts.push(`imported=${d.imported}`);
    if (d.toLocation) parts.push(`-> ${String(d.toLocation)}`);
  }
  return parts.length > 0 ? `${label} (${parts.join(", ")})` : label;
}

export default function ActivityPage() {
  const { lang } = useAppShell();
  const [q, setQ] = useState("");
  const [items, setItems] = useState<Entry[]>([]);
  const [verify, setVerify] = useState<Verify | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback((search = q) => {
    const qs = new URLSearchParams({ limit: "200" });
    if (search.trim()) qs.set("q", search.trim());
    api<{ items: Entry[] }>(`/v1/merchant/activity?${qs}`)
      .then((r) => { setItems(r.items); setErr(null); })
      .catch((e: Error) => setErr(e.message));
  }, [q]);

  useEffect(() => {
    const tm = setTimeout(() => load(q), 180);
    return () => clearTimeout(tm);
  }, [q, load]);

  useEffect(() => {
    api<Verify>("/v1/merchant/activity/verify").then(setVerify).catch(() => {});
  }, []);

  return (
    <Shell>
      <div className="toolbar" style={{ marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "activity")}</h2>
        <span className="pill gray">{t(lang, "activityRetentionNote")}</span>
        <input
          type="search"
          placeholder={t(lang, "activitySearchPlaceholder")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ marginLeft: "auto", minWidth: 250 }}
        />
      </div>
      {verify && (
        <div className={verify.ok ? "notice" : "error"} style={{ marginBottom: 12 }}>
          {verify.ok
            ? `${t(lang, "hashChainOk")} (${formatNum(verify.entries, lang)} ${t(lang, "entriesUnit")})`
            : `${t(lang, "hashChainBroken")} (#${formatNum(verify.brokenAt, lang)})`}
        </div>
      )}
      {err && <div className="error">{err}</div>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>{t(lang, "timeCol")}</th>
              <th>{t(lang, "actionCol")}</th>
              <th>{t(lang, "descriptionLabel")}</th>
              <th>{t(lang, "userCol")}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((e) => (
              <tr key={e.seq}>
                <td>{formatNum(e.seq, lang)}</td>
                <td>{formatDateTime(e.createdAt, lang)}</td>
                <td><code>{e.action}</code></td>
                <td>{humanActionDesc(e, lang)}</td>
                <td>{e.actorName ?? e.actorId?.slice(0, 8) ?? t(lang, "systemLabel")}</td>
              </tr>
            ))}
            {items.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}

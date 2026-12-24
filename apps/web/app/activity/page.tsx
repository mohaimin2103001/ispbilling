"use client";
import { useCallback, useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { activityText } from "../../lib/activityText";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime, formatNum } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";
import { TableBox } from "../../components/TableBox";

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

/** The name or number the record is about. */
function about(e: Entry): string {
  const d = e.diff && typeof e.diff === "object" ? e.diff : {};
  return [d.name, d.item, d.customer, d.pppoeUsername, d.subject, d.title, d.imported, d.toLocation].filter((x) => typeof x === "string" || typeof x === "number").join(", ");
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
      .catch((e: unknown) => setErr(errText(lang, e)));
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
      <TableBox>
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
                <td title={e.action}>{activityText(e.action, lang)}</td>
                <td>{about(e) || "—"}</td>
                <td>{e.actorName ?? e.actorId?.slice(0, 8) ?? t(lang, "systemLabel")}</td>
              </tr>
            ))}
            {items.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </Shell>
  );
}

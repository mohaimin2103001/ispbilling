"use client";
import { Shell, useAppShell } from "../../components/Shell";
import { formatDateTime, formatNum } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Entry { seq: number; actorId: string | null; action: string; entity: string | null; entityId: string | null; createdAt: string }
type Verify = { ok: true; entries: number } | { ok: false; entries: number; brokenAt: number };

export default function ActivityPage() {
  const { lang } = useAppShell();
  const log = useApi<{ items: Entry[] }>("/v1/merchant/activity?limit=200");
  const verify = useApi<Verify>("/v1/merchant/activity/verify");
  return (
    <Shell>
      {verify.data && (
        <div className={verify.data.ok ? "notice" : "error"} style={{ marginBottom: 12 }}>
          {verify.data.ok
            ? `${t(lang, "hashChainOk")} (${formatNum(verify.data.entries, lang)} ${t(lang, "entriesUnit")})`
            : `${t(lang, "hashChainBroken")} (#${formatNum(verify.data.brokenAt, lang)})`}
        </div>
      )}
      {log.error && <div className="error">{log.error}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>#</th><th>{t(lang, "timeCol")}</th><th>{t(lang, "actionCol")}</th><th>{t(lang, "entityCol")}</th><th>{t(lang, "userCol")}</th></tr></thead>
          <tbody>
            {(log.data?.items ?? []).map((e) => (
              <tr key={e.seq}>
                <td>{formatNum(e.seq, lang)}</td><td>{formatDateTime(e.createdAt, lang)}</td><td>{e.action}</td>
                <td>{e.entity ?? "—"} {e.entityId?.slice(0, 8) ?? ""}</td><td>{e.actorId?.slice(0, 8) ?? t(lang, "systemLabel")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}

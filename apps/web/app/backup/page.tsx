"use client";
import { useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { TableBox } from "../../components/TableBox";

export default function BackupPage() {
  const { lang } = useAppShell();
  const [items, setItems] = useState<{ id: string; kind: string; status: string; sizeBytes: number; offsiteConfirmed: boolean; createdAt: string }[]>([]);
  const [msg, setMsg] = useState<string | null>(null);

  const load = () => api<{ items: typeof items }>("/v1/merchant/backup").then((r) => setItems(r.items)).catch(() => {});
  useEffect(() => { load(); }, []);

  return (
    <Shell>
      {msg && <div className="notice" style={{ marginBottom: 12, background: "var(--green-50)", color: "var(--green-700)" }}>{msg}</div>}
      <div className="dash-bar">
        <button type="button" className="sc-btn primary" onClick={async () => { await api("/v1/merchant/backup/run", { method: "POST" }); setMsg(t(lang, "backupCreatedMsg")); load(); }}>
          {t(lang, "manualBackupBtn")}
        </button>
      </div>
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "dateCol")}</th><th>{t(lang, "backupKindCol")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "backupOffsiteCol")}</th><th>{t(lang, "actionCol")}</th></tr></thead>
          <tbody>
            {items.map((b) => (
              <tr key={b.id}>
                <td>{formatDateTime(b.createdAt, lang)}</td>
                <td>{b.kind}</td>
                <td><span className={`pill ${b.status === "success" ? "green" : "amber"}`}>{formatStatusLabel(b.status, lang)}</span></td>
                <td>{b.offsiteConfirmed ? t(lang, "offsiteConfirmed") : t(lang, "offsiteLocal")}</td>
                <td>
                  <button type="button" className="sc-btn" onClick={async () => {
                    await api(`/v1/merchant/backup/${b.id}/restore`, { method: "POST" });
                    setMsg(t(lang, "backupRestoredMsg"));
                    load();
                  }}>{t(lang, "restoreBtn")}</button>
                </td>
              </tr>
            ))}
            {items.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noBackupsYet")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </Shell>
  );
}

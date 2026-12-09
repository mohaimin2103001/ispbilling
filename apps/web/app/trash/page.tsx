"use client";
import { useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatNum } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Row { id: string; code: string; name: string; phone: string; pppoeUsername: string; deletedAt: string }

export default function TrashPage() {
  const { lang } = useAppShell();
  const { data, error, reload } = useApi<{ items: Row[] }>("/v1/merchant/trash/clients");
  const [msg, setMsg] = useState<string | null>(null);

  async function act(r: Row, kind: "restore" | "purge") {
    if (kind === "purge" && !window.confirm(`${r.name}: ${t(lang, "confirmPurgeClient")}`)) return;
    try {
      await api(kind === "restore" ? `/v1/merchant/trash/clients/${r.id}/restore` : `/v1/merchant/trash/clients/${r.id}`, {
        method: kind === "restore" ? "POST" : "DELETE",
      });
      reload();
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  return (
    <Shell>
      <p style={{ color: "var(--muted)" }}>{t(lang, "trashNotice")}</p>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {error && <div className="error">{error}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>{t(lang, "codeCol")}</th><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "deletedAtCol")}</th><th /></tr></thead>
          <tbody>
            {(data?.items ?? []).map((r) => (
              <tr key={r.id}>
                <td>{formatNum(r.code, lang)}</td><td>{r.name}</td><td>{r.pppoeUsername}</td><td>{formatDateTime(r.deletedAt, lang)}</td>
                <td style={{ display: "flex", gap: 6 }}>
                  <button className="sc-btn primary" onClick={() => act(r, "restore")}>{t(lang, "restoreBtn")}</button>
                  <button className="sc-btn" onClick={() => act(r, "purge")}>{t(lang, "purgeBtn")}</button>
                </td>
              </tr>
            ))}
            {data && data.items.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "trashEmptyMsg")}</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}

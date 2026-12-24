"use client";
import { useState } from "react";
import { TrashTable, type TrashItem } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { TableBox } from "../../components/TableBox";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime, formatNum } from "../../lib/format";
import { t, tf, type DictKey } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface ClientRow { id: string; code: string; name: string; phone: string; pppoeUsername: string; ownerName: string | null; deletedAt: string }
interface ResellerRow { id: string; name: string; email: string; role: string; phone: string | null; parentName: string | null; deletedAt: string }

const ROLE: Record<string, DictKey> = { reseller: "resellerBadge", sub_reseller: "subResellerBadge" };

export default function TrashPage() {
  const { lang, me } = useAppShell();
  const can = (p: string) => me?.role === "merchant" || !!me?.permissions.includes(p);
  const [tab, setTab] = useState<"clients" | "resellers" | "rest">("clients");
  const clients = useApi<{ items: ClientRow[] }>(me && can("trash.view") ? "/v1/merchant/trash/clients" : null);
  const resellers = useApi<{ items: ResellerRow[] }>(me && can("resellers.manage") ? "/v1/merchant/trash/resellers" : null);
  const rest = useApi<{ items: TrashItem[] }>(me ? "/v1/merchant/trash/items" : null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function run(path: string, method: "POST" | "DELETE", done: string, reload: () => void) {
    setMsg(null);
    setErr(null);
    try {
      await api(path, { method });
      setMsg(done);
      reload();
    } catch (e) {
      setErr(errText(lang, e));
    }
  }
  const purge = (r: ClientRow) => {
    if (window.confirm(`${r.name}: ${t(lang, "confirmPurgeClient")}`)) void run(`/v1/merchant/trash/clients/${r.id}`, "DELETE", tf(lang, "tr_purged", { n: r.name }), clients.reload);
  };
  const error = err ?? clients.error ?? resellers.error ?? rest.error;

  return (
    <Shell>
      <div className="page-head"><h1>{t(lang, "tr_nav")}</h1></div>
      <div className="tabs">
          <button type="button" className={tab === "clients" ? "active" : ""} onClick={() => setTab("clients")}>{t(lang, "tr_clients")} ({formatNum(clients.data?.items.length ?? 0, lang)})</button>
        {can("resellers.manage") && <button type="button" className={tab === "resellers" ? "active" : ""} onClick={() => setTab("resellers")}>{t(lang, "tr_resellers")} ({formatNum(resellers.data?.items.length ?? 0, lang)})</button>}
        <button type="button" className={tab === "rest" ? "active" : ""} onClick={() => setTab("rest")}>{t(lang, "trs_rest")} ({formatNum(rest.data?.items.length ?? 0, lang)})</button>
      </div>
      <p style={{ color: "var(--muted)", maxWidth: "80ch" }}>{t(lang, tab === "clients" ? "trashNotice" : tab === "resellers" ? "tr_resellerNote" : "trs_restNote")}</p>
      {msg && <div className="success" style={{ marginBottom: 12 }}>{msg}</div>}
      {error && <div className="error" style={{ marginBottom: 12 }}>{error}</div>}
      {tab === "rest" ? <TrashTable lang={lang} items={rest.data?.items ?? []} showSection onChanged={() => rest.reload()} /> : tab === "clients" ? (
        <TableBox>
          <table>
            <thead><tr><th>{t(lang, "codeCol")}</th><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "tr_owner")}</th><th>{t(lang, "deletedAtCol")}</th><th>{t(lang, "actionsCol")}</th></tr></thead>
            <tbody>
              {(clients.data?.items ?? []).map((r) => (
                <tr key={r.id}>
                  <td>{r.code}</td><td>{r.name}</td><td>{r.pppoeUsername}</td><td>{r.ownerName ?? t(lang, "rs_merchant")}</td><td>{formatDateTime(r.deletedAt, lang)}</td>
                  <td>
                    <div style={{ display: "flex", gap: 6 }}>
                      {can("trash.restore") && <button type="button" className="sc-btn primary" onClick={() => void run(`/v1/merchant/trash/clients/${r.id}/restore`, "POST", tf(lang, "tr_restored", { n: r.name }), clients.reload)}>{t(lang, "restoreBtn")}</button>}
                      {can("trash.purge") && <button type="button" className="sc-btn danger" onClick={() => purge(r)}>{t(lang, "purgeBtn")}</button>}
                    </div>
                  </td>
                </tr>
              ))}
              {clients.data && !clients.data.items.length && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "trashEmptyMsg")}</td></tr>}
            </tbody>
          </table>
        </TableBox>
      ) : (
        <TableBox>
          <table>
            <thead><tr><th>{t(lang, "nameCol")}</th><th>{t(lang, "roleLabel")}</th><th>{t(lang, "phone")}</th><th>{t(lang, "tr_above")}</th><th>{t(lang, "deletedAtCol")}</th><th>{t(lang, "actionsCol")}</th></tr></thead>
            <tbody>
              {(resellers.data?.items ?? []).map((r) => (
                <tr key={r.id}>
                  <td><strong>{r.name}</strong><div className="hint">{r.email}</div></td>
                  <td>{ROLE[r.role] ? t(lang, ROLE[r.role]!) : lang === "bn" ? "রিটেইলার" : "Retailer"}</td>
                  <td>{r.phone ?? "—"}</td><td>{r.parentName ?? "—"}</td><td>{formatDateTime(r.deletedAt, lang)}</td>
                  <td><button type="button" className="sc-btn primary" onClick={() => void run(`/v1/merchant/trash/resellers/${r.id}/restore`, "POST", tf(lang, "tr_restored", { n: r.name }), resellers.reload)}>{t(lang, "restoreBtn")}</button></td>
                </tr>
              ))}
              {resellers.data && !resellers.data.items.length && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "tr_noResellers")}</td></tr>}
            </tbody>
          </table>
        </TableBox>
      )}
    </Shell>
  );
}

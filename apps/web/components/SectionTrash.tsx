"use client";
import { useState } from "react";
import { api } from "../lib/api";
import { errText } from "../lib/errors";
import { formatDateTime, formatNum } from "../lib/format";
import { t, tf, type DictKey, type Lang } from "../lib/i18n";
import { useApi } from "../lib/useApi";
import { useAppShell } from "./Shell";
import { TableBox } from "./TableBox";
import { Modal } from "./ui";

export interface TrashItem { id: string; section: string; kind: string; name: string; deletedAt: string; deletedByName: string | null }

const kindLabel = (lang: Lang, kind: string) => {
  const text = t(lang, `trk_${kind}` as DictKey);
  return text && !text.startsWith("trk_") ? text : kind;
};

/** What was deleted in one section (or in all of them), with the button that puts it back. */
export function TrashTable({ lang, items, onChanged, showSection }: { lang: Lang; items: TrashItem[]; onChanged: (restored: boolean) => void; showSection?: boolean }) {
  const { me } = useAppShell();
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (r: TrashItem, purge: boolean) => {
    if (purge && !window.confirm(tf(lang, "trs_purgeAsk", { n: r.name }))) return;
    setBusy(r.id);
    setMsg(null);
    setErr(null);
    try {
      await api(`/v1/merchant/trash/items/${r.id}${purge ? "" : "/restore"}`, { method: purge ? "DELETE" : "POST" });
      setMsg(tf(lang, purge ? "tr_purged" : "tr_restored", { n: r.name }));
      onChanged(!purge);
    } catch (e) {
      setErr(errText(lang, e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {msg && <div className="success" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      <TableBox>
        <table>
          <thead>
            <tr>
              <th>{t(lang, "nameCol")}</th>
              {showSection && <th>{t(lang, "trs_section")}</th>}
              <th>{t(lang, "trs_kind")}</th><th>{t(lang, "trs_by")}</th><th>{t(lang, "deletedAtCol")}</th><th>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.id}>
                <td><strong>{r.name}</strong></td>
                {showSection && <td>{t(lang, `trs_s_${r.section}` as DictKey)}</td>}
                <td>{kindLabel(lang, r.kind)}</td>
                <td>{r.deletedByName ?? "—"}</td>
                <td>{formatDateTime(r.deletedAt, lang)}</td>
                <td>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button type="button" className="sc-btn primary" disabled={busy === r.id} onClick={() => void run(r, false)}>{t(lang, "restoreBtn")}</button>
                    {me?.role === "merchant" && <button type="button" className="sc-btn danger" disabled={busy === r.id} onClick={() => void run(r, true)}>{t(lang, "purgeBtn")}</button>}
                  </div>
                </td>
              </tr>
            ))}
            {!items.length && <tr><td colSpan={showSection ? 6 : 5} style={{ color: "var(--muted)" }}>{t(lang, "trashEmptyMsg")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </>
  );
}

export function SectionTrash({ section, lang, onRestored }: { section: string; lang: Lang; onRestored?: () => void }) {
  const [open, setOpen] = useState(false);
  const list = useApi<{ items: TrashItem[] }>(open ? `/v1/merchant/trash/items?section=${section}` : null);
  return (
    <>
      <button type="button" className="sc-btn" onClick={() => setOpen(true)}>{t(lang, "tr_nav")}</button>
      {open && (
        <Modal title={`${t(lang, "tr_nav")}: ${t(lang, `trs_s_${section}` as DictKey)}`} wide lang={lang} onClose={() => setOpen(false)}>
          {list.error && <div className="error">{list.error}</div>}
          {list.data && (
            <>
              <p className="hint">{list.data.items.length ? tf(lang, "trs_count", { n: formatNum(list.data.items.length, lang) }) : ""}</p>
              <TrashTable lang={lang} items={list.data.items} onChanged={(restored) => { list.reload(); if (restored) onRestored?.(); }} />
            </>
          )}
        </Modal>
      )}
    </>
  );
}

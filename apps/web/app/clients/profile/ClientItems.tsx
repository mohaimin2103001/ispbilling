"use client";
import { useState } from "react";
import { INV, moveNote, qtyText, StockItemSelect, useStockAccess, type StockRow } from "../../../components/StockParts";
import { TableBox } from "../../../components/TableBox";
import { Modal } from "../../../components/ui";
import { api } from "../../../lib/api";
import { errText } from "../../../lib/errors";
import { formatDateTime, formatMoney } from "../../../lib/format";
import { t, type DictKey, type Lang } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";

interface Held { itemTypeId: string; name: string; parent: string | null; unit: string; qty: number }
interface Data {
  items: Held[];
  history: { id: string; name: string; parent: string | null; unit: string; qty: number; reason: string; note: string | null; byName: string | null; createdAt: string }[];
  sales: { id: string; saleNo: number; itemName: string; unit: string | null; qty: number; amountPaisa: string; receivedAt: string; cancelledAt: string | null }[];
}

/** What this client got from stock. `version` changes when the profile reloads, so new metres show here at once. */
export function ClientItems({ clientId, lang, version, onChanged }: { clientId: string; lang: Lang; version: number | string | null; onChanged: () => void }) {
  const { view, manage } = useStockAccess();
  const list = useApi<Data>(view ? `${INV}/clients/${clientId}?v=${version ?? ""}` : null);
  const [form, setForm] = useState<Held | "give" | null>(null);
  if (!view || (!list.data && !list.error)) return null;
  const d = list.data;
  const name = (x: { name: string; parent: string | null }) => (x.parent ? `${x.parent} / ${x.name}` : x.name);
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, marginBottom: 8 }}>
        <h3 style={{ margin: 0 }}>{t(lang, "iv_used")}</h3>
        {manage && <button type="button" className="sc-btn" onClick={() => setForm("give")}>{t(lang, "iv_giveItem")}</button>}
      </div>
      {list.error && <div className="error">{list.error}</div>}
      {d?.items.map((x) => (
        <div key={x.itemTypeId} className="line">
          <span>{name(x)}</span>
          <span style={{ display: "flex", gap: 10, alignItems: "center" }}><strong>{qtyText(lang, x.qty, x.unit)}</strong>{manage && x.qty > 0 && <button type="button" className="sc-btn" onClick={() => setForm(x)}>{t(lang, "iv_takeBack")}</button>}</span>
        </div>
      ))}
      {d && !d.items.length && <div className="hint">{t(lang, "iv_usedNone")}</div>}
      {d && d.sales.length > 0 && (
        <>
          <h3 style={{ margin: "16px 0 4px" }}>{t(lang, "iv_bought")}</h3>
          {d.sales.map((s) => (
            <div key={s.id} className="line">
              <span>{s.itemName} · {qtyText(lang, s.qty, s.unit)}<span className="hint" style={{ display: "block" }}>{formatDateTime(s.receivedAt, lang)}</span></span>
              <span>{s.cancelledAt && <span className="pill red">{t(lang, "iv_cancelled")}</span>} <strong>{formatMoney(s.amountPaisa, lang)}</strong></span>
            </div>
          ))}
        </>
      )}
      {d && d.history.length > 0 && (
        <details style={{ marginTop: 12 }}>
          <summary style={{ cursor: "pointer" }}>{t(lang, "iv_history")}</summary>
          <TableBox style={{ marginTop: 8 }}>
            <table>
              <thead><tr><th>{t(lang, "dateCol")}</th><th>{t(lang, "iv_item")}</th><th>{t(lang, "iv_what")}</th><th>{t(lang, "qtyLabel")}</th><th>{t(lang, "iv_by")}</th><th>{t(lang, "noteLabel")}</th></tr></thead>
              <tbody>{d.history.map((h) => <tr key={h.id}><td data-sort={h.createdAt}>{formatDateTime(h.createdAt, lang)}</td><td>{name(h)}</td><td>{t(lang, `iv_r_${h.reason}` as DictKey)}</td><td>{qtyText(lang, Math.abs(h.qty), h.unit)}</td><td>{h.byName ?? "—"}</td><td>{moveNote(lang, h)}</td></tr>)}</tbody>
            </table>
          </TableBox>
        </details>
      )}
      {form && <MoveItem lang={lang} clientId={clientId} held={form === "give" ? null : form} onClose={() => setForm(null)} onDone={() => (setForm(null), list.reload(), onChanged())} />}
    </div>
  );
}

function MoveItem({ lang, clientId, held, onClose, onDone }: { lang: Lang; clientId: string; held: Held | null; onClose: () => void; onDone: () => void }) {
  const stock = useApi<{ items: StockRow[] }>(held ? null : `${INV}/stock`);
  const [item, setItem] = useState(held?.itemTypeId ?? "");
  const [qty, setQty] = useState(held ? String(held.qty) : "1");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={held ? `${held.name}: ${t(lang, "iv_takeBack")}` : t(lang, "iv_giveItem")} lang={lang} onClose={onClose}>
      <form className="form" onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setErr(null);
        try {
          await api(`${INV}/clients/${clientId}/${held ? "return" : "give"}`, { method: "POST", json: { itemTypeId: item, qty: Number(qty), ...(note.trim() ? { note: note.trim() } : {}) } });
          onDone();
        } catch (ex) {
          setErr(errText(lang, ex));
          setBusy(false);
        }
      }}>
        {!held && <label>{t(lang, "iv_item")}<StockItemSelect lang={lang} required rows={stock.data?.items ?? []} value={item} onChange={setItem} empty={t(lang, "iv_choose")} only={(r) => Number(r.balance) > 0} /></label>}
        <label>{t(lang, "qtyLabel")}<input type="number" required min="0.001" step="any" value={qty} onChange={(e) => setQty(e.target.value)} /></label>
        <label>{t(lang, "noteLabel")}<input maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        {err && <div className="error" role="alert">{err}</div>}
        <div className="modal-actions">
          <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_cancel")}</button>
          <button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, "a_save")}</button>
        </div>
      </form>
    </Modal>
  );
}

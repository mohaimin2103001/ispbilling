"use client";
import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import {
  ClientPicker, dhakaToday, fullName, INV, MethodSelect, methodText, qtyText, SALE_METHODS, StockItemSelect, unitText, useStockAccess, type PickedClient, type StockRow,
} from "../../components/StockParts";
import { TableBox } from "../../components/TableBox";
import { Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { downloadCsv } from "../../lib/csv";
import { formatDateTime, formatMoney, formatNum } from "../../lib/format";
import { t, tf, type Lang } from "../../lib/i18n";
import { useApi, uuid } from "../../lib/useApi";
import { FormEnd, useSave, type InvProps } from "./Stock";

interface Sale {
  id: string; saleNo: number; source: "counter" | "store"; itemName: string; category: string | null; unit: string | null; qty: number;
  unitPricePaisa: string; amountPaisa: string; costPaisa: string | null; method: string; clientId: string | null; buyerName: string | null; buyerPhone: string | null;
  note: string | null; soldByName: string | null; receivedAt: string; cancelledAt: string | null; cancelReason: string | null;
}
interface Report { items: Sale[]; totals: { count: number; cancelled: number; amountPaisa: number; profitPaisa: number; withoutCost: number } }

export function Sales({ lang, canManage, rows, say, reload }: InvProps) {
  const { merchant } = useStockAccess();
  const [from, setFrom] = useState(() => `${dhakaToday().slice(0, 7)}-01`);
  const [to, setTo] = useState(dhakaToday);
  const [cat, setCat] = useState("");
  const [method, setMethod] = useState("");
  const [seller, setSeller] = useState("");
  const [buyer, setBuyer] = useState("");
  const [asked, setAsked] = useState("");
  const [selling, setSelling] = useState(false);
  const [undo, setUndo] = useState<Sale | null>(null);
  const query = new URLSearchParams(Object.entries({ from, to, categoryId: cat, method, soldBy: seller, buyer: asked }).filter(([, v]) => v));
  const report = useApi<Report>(`${INV}/sales?${query}`);
  const sellers = useApi<{ items: { id: string; name: string }[] }>(`${INV}/sellers`);
  const sales = report.data?.items ?? [];
  const sum = report.data?.totals;
  const done = (msg: string) => {
    setSelling(false);
    setUndo(null);
    say(msg);
    report.reload();
    sellers.reload();
    reload();
  };
  const csv = () => downloadCsv("sales", [
    ["#", t(lang, "dateCol"), t(lang, "iv_category"), t(lang, "iv_item"), t(lang, "qtyLabel"), t(lang, "unitLabel"), t(lang, "iv_price"), t(lang, "iv_total"), t(lang, "iv_method"), t(lang, "iv_buyer"), t(lang, "phone"), t(lang, "iv_soldBy"), t(lang, "statusCol"), t(lang, "noteLabel")],
    ...sales.map((s) => [
      s.saleNo, formatDateTime(s.receivedAt, "en"), s.category, s.itemName, s.qty, unitText(lang, s.unit), Number(s.unitPricePaisa) / 100, Number(s.amountPaisa) / 100, methodText(lang, s.method),
      s.buyerName, s.buyerPhone, s.soldByName, s.cancelledAt ? t(lang, "iv_cancelled") : "", s.cancelReason ?? s.note,
    ]),
  ]);
  return (
    <>
      <div className="stats">
        <div className="stat"><div className="label">{t(lang, "iv_soldTotal")}</div><div className="num">{sum ? formatMoney(sum.amountPaisa, lang) : "—"}</div></div>
        <div className="stat"><div className="label">{t(lang, "iv_soldCount")}</div><div className="num">{sum ? formatNum(sum.count, lang) : "—"}</div></div>
        <div className="stat">
          <div className="label">{t(lang, "iv_profit")}</div>
          <div className="num">{sum && (sum.count === 0 || sum.withoutCost < sum.count) ? formatMoney(sum.profitPaisa, lang) : "—"}</div>
          {sum && sum.withoutCost > 0 && <div className="sub">{tf(lang, "iv_profitPart", { n: formatNum(sum.withoutCost, lang) })}</div>}
        </div>
      </div>
      <form className="toolbar" onSubmit={(e) => (e.preventDefault(), setAsked(buyer.trim()))}>
        <DateInput value={from} onChange={setFrom} />
        <DateInput value={to} onChange={setTo} />
        <select value={cat} onChange={(e) => setCat(e.target.value)} aria-label={t(lang, "iv_category")}>
          <option value="">{t(lang, "iv_allCategories")}</option>
          {[...(rows ?? [])].sort((a, b) => fullName(a).localeCompare(fullName(b))).map((r) => <option key={r.id} value={r.id}>{fullName(r)}</option>)}
        </select>
        <select value={method} onChange={(e) => setMethod(e.target.value)} aria-label={t(lang, "iv_method")}>
          <option value="">{t(lang, "iv_anyMethod")}</option>
          {SALE_METHODS.map((m) => <option key={m} value={m}>{methodText(lang, m)}</option>)}
        </select>
        <select value={seller} onChange={(e) => setSeller(e.target.value)} aria-label={t(lang, "iv_soldBy")}>
          <option value="">{t(lang, "iv_soldBy")}: {t(lang, "iv_everyone")}</option>
          {sellers.data?.items.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <input type="search" value={buyer} onChange={(e) => (setBuyer(e.target.value), e.target.value || setAsked(""))} placeholder={t(lang, "iv_buyerSearch")} aria-label={t(lang, "iv_buyerSearch")} />
        <button type="submit" className="sc-btn">{t(lang, "searchBtn")}</button>
        {merchant && <button type="button" className="sc-btn" disabled={!sales.length} onClick={csv}>{t(lang, "exportCsvBtn")}</button>}
        {canManage && <button type="button" className="sc-btn primary" onClick={() => setSelling(true)}>{t(lang, "iv_newSale")}</button>}
      </form>
      {report.error && <div className="error" style={{ marginBottom: 12 }}>{report.error}</div>}
      <TableBox>
        <table>
          <thead>
            <tr>
              <th>#</th><th>{t(lang, "dateCol")}</th><th>{t(lang, "iv_item")}</th><th>{t(lang, "qtyLabel")}</th><th>{t(lang, "iv_total")}</th><th>{t(lang, "iv_method")}</th>
              <th>{t(lang, "iv_buyer")}</th><th>{t(lang, "iv_soldBy")}</th><th>{t(lang, "iv_source")}</th><th data-nosort>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {sales.map((s) => (
              <tr key={s.id}>
                <td>{formatNum(s.saleNo, lang)}</td>
                <td data-sort={s.receivedAt}>{formatDateTime(s.receivedAt, lang)}</td>
                <td><strong>{s.itemName}</strong>{s.note && s.source === "counter" && <div className="hint">{s.note}</div>}</td>
                <td data-sort={s.qty}>{qtyText(lang, s.qty, s.unit)}</td>
                <td data-sort={s.amountPaisa} style={s.cancelledAt ? { textDecoration: "line-through", color: "var(--muted)" } : undefined}>{formatMoney(s.amountPaisa, lang)}</td>
                <td>{methodText(lang, s.method)}</td>
                <td>{s.clientId ? <Link href={`/clients/profile/?id=${s.clientId}`}>{s.buyerName}</Link> : (s.buyerName ?? "—")}{s.buyerPhone && <div className="hint">{formatNum(s.buyerPhone, lang)}</div>}</td>
                <td>{s.soldByName ?? "—"}</td>
                <td>{t(lang, s.source === "store" ? "iv_storeOrder" : "iv_counter")}</td>
                <td>
                  {s.cancelledAt ? <><span className="pill red">{t(lang, "iv_cancelled")}</span>{s.cancelReason && <div className="hint">{s.cancelReason}</div>}</>
                    : canManage && s.source === "counter" ? <button type="button" className="sc-btn danger" onClick={() => setUndo(s)}>{t(lang, "iv_cancelSale")}</button> : "—"}
                </td>
              </tr>
            ))}
            {report.data && !sales.length && <tr><td colSpan={10} style={{ color: "var(--muted)" }}>{t(lang, "iv_noSales")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
      {selling && rows && <SellModal lang={lang} rows={rows} itemId="" onClose={() => setSelling(false)} onDone={done} />}
      {undo && <CancelSale lang={lang} sale={undo} onClose={() => setUndo(null)} onDone={() => done(`${tf(lang, "iv_saleNo", { n: formatNum(undo.saleNo, lang) })}: ${t(lang, "iv_cancelled")}`)} />}
    </>
  );
}

export function SellModal({ lang, rows, itemId, onClose, onDone }: { lang: Lang; rows: StockRow[]; itemId: string; onClose: () => void; onDone: (msg: string) => void }) {
  const priceOf = (id: string) => {
    const p = rows.find((r) => r.id === id)?.sellPricePaisa;
    return p == null ? "" : String(Number(p) / 100);
  };
  const [item, setItem] = useState(itemId);
  const [qty, setQty] = useState("1");
  const [price, setPrice] = useState(() => priceOf(itemId));
  const [method, setMethod] = useState("cash");
  const [toClient, setToClient] = useState(false);
  const [client, setClient] = useState<PickedClient | null>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [day, setDay] = useState(dhakaToday);
  const [note, setNote] = useState("");
  const key = useRef(uuid()); // one form = one sale, however often the button is pressed
  const { busy, err, run } = useSave(lang);
  const row = rows.find((r) => r.id === item);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const out = await api<{ saleNo: number }>(`${INV}/sales`, {
        method: "POST", idempotencyKey: key.current,
        json: {
          itemTypeId: item, qty: Number(qty), unitPriceTaka: Number(price || 0), method, soldOn: day,
          ...(toClient ? { clientId: client?.id ?? null } : { buyerName: name.trim(), buyerPhone: phone.trim() }), ...(note.trim() ? { note: note.trim() } : {}),
        },
      });
      onDone(tf(lang, "iv_saleDone", { n: formatNum(out.saleNo, lang) }));
    });
  };
  return (
    <Modal title={t(lang, "iv_newSale")} lang={lang} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <label>{t(lang, "iv_item")}
          <StockItemSelect lang={lang} rows={rows} value={item} required empty={t(lang, "iv_choose")} onChange={(id) => (setItem(id), setPrice(priceOf(id)))} only={(r) => Number(r.balance) > 0 || r.id === itemId} />
        </label>
        <div className="row">
          <label>{t(lang, "qtyLabel")}{row ? ` (${unitText(lang, row.unit)})` : ""}<input type="number" required min="0.001" step="any" value={qty} onChange={(e) => setQty(e.target.value)} /></label>
          <label>{t(lang, "iv_price")}<input type="number" required min={0} step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} /></label>
        </div>
        <div className="line" style={{ borderTop: 0, padding: 0 }}><span>{t(lang, "iv_total")}</span><strong>{formatMoney(Math.round(Number(qty || 0) * Number(price || 0) * 100), lang)}</strong></div>
        <div style={{ display: "flex", gap: 18, flexWrap: "wrap" }} role="radiogroup" aria-label={t(lang, "iv_buyer")}>
          <label className="check"><input type="radio" name="buyer" checked={!toClient} onChange={() => setToClient(false)} />{t(lang, "iv_buyerOther")}</label>
          <label className="check"><input type="radio" name="buyer" checked={toClient} onChange={() => setToClient(true)} />{t(lang, "iv_buyerClient")}</label>
        </div>
        {toClient ? <ClientPicker lang={lang} value={client} onChange={setClient} /> : (
          <div className="row">
            <label>{t(lang, "nameCol")}<input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} /></label>
            <label>{t(lang, "phone")}<input type="tel" maxLength={20} value={phone} onChange={(e) => setPhone(e.target.value)} /></label>
          </div>
        )}
        <div className="row">
          <label>{t(lang, "iv_method")}<MethodSelect lang={lang} value={method} onChange={setMethod} /></label>
          <label>{t(lang, "dateLabel")}<DateInput value={day} onChange={setDay} /></label>
        </div>
        <label>{t(lang, "noteLabel")}<input maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <FormEnd lang={lang} busy={busy || (toClient && !client)} err={err} onClose={onClose} label={t(lang, "iv_sell")} />
      </form>
    </Modal>
  );
}

function CancelSale({ lang, sale, onClose, onDone }: { lang: Lang; sale: Sale; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const { busy, err, run } = useSave(lang);
  return (
    <Modal title={`${t(lang, "iv_cancelSale")} #${formatNum(sale.saleNo, lang)}`} lang={lang} onClose={onClose}>
      <form className="form" onSubmit={(e) => (e.preventDefault(), void run(async () => {
        await api(`${INV}/sales/${sale.id}/cancel`, { method: "POST", json: { reason: reason.trim() } });
        onDone();
      }))}>
        <p style={{ margin: 0 }}>{sale.itemName}, {qtyText(lang, sale.qty, sale.unit)}, {formatMoney(sale.amountPaisa, lang)}</p>
        <p className="hint" style={{ margin: 0 }}>{t(lang, "iv_cancelLead")}</p>
        <label>{t(lang, "a_reason")}<input required minLength={2} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
        {err && <div className="error" role="alert">{err}</div>}
        <div className="modal-actions">
          <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "iv_keep")}</button>
          <button type="submit" className="sc-btn danger" disabled={busy}>{t(lang, "iv_cancelSale")}</button>
        </div>
      </form>
    </Modal>
  );
}

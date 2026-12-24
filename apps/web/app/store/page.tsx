"use client";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { INV, MethodSelect, methodText, qtyText, StockItemSelect, useStockAccess, type StockRow } from "../../components/StockParts";
import { TableBox } from "../../components/TableBox";
import { Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { downloadCsv } from "../../lib/csv";
import { errText } from "../../lib/errors";
import { formatDateTime, formatMoney, formatNum } from "../../lib/format";
import { t, tf, type DictKey, type Lang } from "../../lib/i18n";
import { smallPhoto } from "../../lib/image";
import { useApi } from "../../lib/useApi";

const STORE = "/v1/merchant/store";
type Status = "new" | "confirmed" | "delivered" | "cancelled";
const STATUSES: Status[] = ["new", "confirmed", "delivered", "cancelled"];
const PILL: Record<Status, string> = { new: "blue", confirmed: "amber", delivered: "green", cancelled: "red" };

interface Product {
  id: string; name: string; description: string | null; pricePaisa: string; photoUrl: string | null; visible: boolean;
  itemTypeId: string | null; itemName: string | null; unit: string | null; balance: number | null;
}
interface Order {
  id: string; orderNo: number; clientId: string | null; customerName: string; customerPhone: string | null; address: string | null; note: string | null; staffNote: string | null;
  amountPaisa: string; status: Status; cancelReason: string | null; cancelledByCustomer: boolean; createdAt: string; method: string | null;
  lines: { name: string; qty: number; unitPricePaisa: number }[];
}

export default function StorePage() {
  return (
    <Suspense>
      <Shell><StoreInner /></Shell>
    </Suspense>
  );
}

function StoreInner() {
  const { lang } = useAppShell();
  const go = useRouter();
  const tab = useSearchParams().get("tab") === "products" ? "products" : "orders";
  const products = useApi<{ open: boolean; items: Product[] }>(`${STORE}/products`);
  return (
    <>
      <div className="page-head">
        <div><h1>{t(lang, "st_title")}</h1><p>{t(lang, "st_lead")}</p></div>
        <SectionTrash section="inventory" lang={lang} onRestored={products.reload} />
      </div>
      {products.data?.open === false && (
        <div className="notice" style={{ marginBottom: 12, display: "flex", gap: 12, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
          <span>{t(lang, "st_closed")}</span><Link className="sc-btn" href="/customer-app/">{t(lang, "st_openSettings")}</Link>
        </div>
      )}
      <div className="tabs" role="tablist">
        {(["orders", "products"] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "active" : ""} onClick={() => go.push(k === "orders" ? "/store/" : "/store/?tab=products")}>{t(lang, `st_${k}`)}</button>
        ))}
      </div>
      {products.error && <div className="error" style={{ marginBottom: 12 }}>{products.error}</div>}
      {tab === "orders" ? <Orders lang={lang} /> : <Products lang={lang} items={products.data?.items ?? null} reload={products.reload} />}
    </>
  );
}

function Orders({ lang }: { lang: Lang }) {
  const { manage, merchant } = useStockAccess();
  const [status, setStatus] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const query = new URLSearchParams(Object.entries({ status, from, to }).filter(([, v]) => v));
  const list = useApi<{ items: Order[]; counts: Record<Status, number> }>(`${STORE}/orders?${query}`);
  const [step, setStep] = useState<{ order: Order; to: Exclude<Status, "new"> } | null>(null);
  const items = list.data?.items ?? [];
  const goods = (o: Order) => o.lines.map((l) => `${l.name} × ${formatNum(l.qty, lang)}`).join(", ");
  const csv = () => downloadCsv("store-orders", [
    ["#", t(lang, "dateCol"), t(lang, "st_customer"), t(lang, "phone"), t(lang, "st_what"), t(lang, "iv_total"), t(lang, "statusCol"), t(lang, "iv_method"), t(lang, "noteLabel")],
    ...items.map((o) => [o.orderNo, formatDateTime(o.createdAt, "en"), o.customerName, o.customerPhone, o.lines.map((l) => `${l.name} x ${l.qty}`).join("; "), Number(o.amountPaisa) / 100, t(lang, `st_${o.status}`), o.method ? methodText(lang, o.method) : "", o.note]),
  ]);
  return (
    <>
      <div className="stats">
        {STATUSES.map((s) => <div key={s} className="stat"><div className="label">{t(lang, `st_${s}`)}</div><div className="num">{list.data ? formatNum(list.data.counts[s], lang) : "—"}</div></div>)}
      </div>
      <div className="toolbar">
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t(lang, "statusCol")}>
          <option value="">{t(lang, "a_all")}</option>
          {STATUSES.map((s) => <option key={s} value={s}>{t(lang, `st_${s}`)}</option>)}
        </select>
        <DateInput value={from} onChange={setFrom} placeholder={t(lang, "fromDate")} />
        <DateInput value={to} onChange={setTo} placeholder={t(lang, "toDate")} />
        {merchant && <button type="button" className="sc-btn" disabled={!items.length} onClick={csv}>{t(lang, "exportCsvBtn")}</button>}
      </div>
      {list.error && <div className="error" style={{ marginBottom: 12 }}>{list.error}</div>}
      <TableBox>
        <table>
          <thead><tr><th>#</th><th>{t(lang, "dateCol")}</th><th>{t(lang, "st_customer")}</th><th>{t(lang, "st_what")}</th><th>{t(lang, "iv_total")}</th><th>{t(lang, "noteLabel")}</th><th>{t(lang, "statusCol")}</th><th data-nosort>{t(lang, "actionsCol")}</th></tr></thead>
          <tbody>
            {items.map((o) => (
              <tr key={o.id}>
                <td>{formatNum(o.orderNo, lang)}</td>
                <td data-sort={o.createdAt}>{formatDateTime(o.createdAt, lang)}</td>
                <td>
                  {o.clientId ? <Link href={`/clients/profile/?id=${o.clientId}`}>{o.customerName}</Link> : o.customerName}
                  <div className="hint">{[o.customerPhone && formatNum(o.customerPhone, lang), o.address].filter(Boolean).join(" · ")}</div>
                </td>
                <td>{goods(o)}</td>
                <td data-sort={o.amountPaisa}>{formatMoney(o.amountPaisa, lang)}{o.method && <div className="hint">{methodText(lang, o.method)}</div>}</td>
                <td>{o.note ?? "—"}{o.staffNote && <div className="hint">{o.staffNote}</div>}</td>
                <td><span className={`pill ${PILL[o.status]}`}>{t(lang, `st_${o.status}`)}</span>{o.status === "cancelled" && <div className="hint">{o.cancelledByCustomer ? t(lang, "st_byCustomer") : o.cancelReason}</div>}</td>
                <td>
                  {manage && o.status !== "cancelled" ? (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {o.status === "new" && <button type="button" className="sc-btn primary" onClick={() => setStep({ order: o, to: "confirmed" })}>{t(lang, "st_confirm")}</button>}
                      {o.status !== "delivered" && <button type="button" className={`sc-btn${o.status === "confirmed" ? " primary" : ""}`} onClick={() => setStep({ order: o, to: "delivered" })}>{t(lang, "st_deliver")}</button>}
                      <button type="button" className="sc-btn danger" onClick={() => setStep({ order: o, to: "cancelled" })}>{t(lang, "st_cancel")}</button>
                    </div>
                  ) : "—"}
                </td>
              </tr>
            ))}
            {list.data && !items.length && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "st_noOrders")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
      {step && <StepForm lang={lang} {...step} goods={goods(step.order)} onClose={() => setStep(null)} onDone={() => (setStep(null), list.reload())} />}
    </>
  );
}

function StepForm({ lang, order, to, goods, onClose, onDone }: { lang: Lang; order: Order; to: Exclude<Status, "new">; goods: string; onClose: () => void; onDone: () => void }) {
  const [method, setMethod] = useState("cash");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`${STORE}/orders/${order.id}`, { method: "PATCH", json: { status: to, ...(note.trim() ? { note: note.trim() } : {}), ...(to === "delivered" ? { method } : {}) } });
      onDone();
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setBusy(false);
    }
  }
  const label = t(lang, ({ confirmed: "st_confirm", delivered: "st_deliver", cancelled: "st_cancel" } as const)[to]);
  return (
    <Modal title={`${t(lang, "st_orderNo")} #${formatNum(order.orderNo, lang)}: ${label}`} lang={lang} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <p style={{ margin: 0 }}><strong>{order.customerName}</strong><br />{goods}<br />{formatMoney(order.amountPaisa, lang)}</p>
        {to === "delivered" && <><p className="hint" style={{ margin: 0 }}>{t(lang, "st_deliverLead")}</p><label>{t(lang, "iv_method")}<MethodSelect lang={lang} value={method} onChange={setMethod} /></label></>}
        {to === "cancelled" && <p className="hint" style={{ margin: 0 }}>{order.status === "delivered" ? `${t(lang, "st_cancelBack")} ` : ""}{t(lang, "st_cancelLead")}</p>}
        <label>{t(lang, to === "cancelled" ? "a_reason" : "noteLabel")}<input required={to === "cancelled"} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        {err && <div className="error" role="alert">{err}</div>}
        <div className="modal-actions">
          <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_close")}</button>
          <button type="submit" className={`sc-btn ${to === "cancelled" ? "danger" : "primary"}`} disabled={busy}>{label}</button>
        </div>
      </form>
    </Modal>
  );
}

function Products({ lang, items, reload }: { lang: Lang; items: Product[] | null; reload: () => void }) {
  const { manage } = useStockAccess();
  const [form, setForm] = useState<{ product: Product | null } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  return (
    <>
      {manage && <div className="toolbar"><button type="button" className="sc-btn primary" onClick={() => setForm({ product: null })}>{t(lang, "st_addProduct")}</button></div>}
      {err && <div className="error" role="alert" style={{ marginBottom: 12 }}>{err}</div>}
      <TableBox>
        <table>
          <thead><tr><th data-nosort>{t(lang, "photoLabel")}</th><th>{t(lang, "nameCol")}</th><th>{t(lang, "st_priceCol")}</th><th>{t(lang, "st_link")}</th><th>{t(lang, "stockCol")}</th><th>{t(lang, "statusCol")}</th><th data-nosort>{t(lang, "actionsCol")}</th></tr></thead>
          <tbody>
            {items?.map((p) => (
              <tr key={p.id}>
                <td>{p.photoUrl ? <img src={p.photoUrl} alt="" width={44} height={44} loading="lazy" style={{ objectFit: "cover", borderRadius: 8, display: "block" }} /> : "—"}</td>
                <td><strong>{p.name}</strong>{p.description && <div className="hint">{p.description}</div>}</td>
                <td data-sort={p.pricePaisa}>{formatMoney(p.pricePaisa, lang)}</td>
                <td>{p.itemName ?? t(lang, "st_linkNone")}</td>
                <td data-sort={p.balance ?? ""}>{p.balance === null ? "—" : qtyText(lang, p.balance, p.unit)}</td>
                <td><span className={`pill ${p.visible ? "green" : "gray"}`}>{t(lang, p.visible ? "st_shown" : "st_hidden")}</span></td>
                <td>
                  {manage ? (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button type="button" className="sc-btn" onClick={() => setForm({ product: p })}>{t(lang, "editBtn")}</button>
                      <button type="button" className="sc-btn" onClick={() => void run(() => api(`${STORE}/products/${p.id}`, { method: "PATCH", json: { visible: !p.visible } }))}>{t(lang, p.visible ? "st_hide" : "st_show")}</button>
                      <button type="button" className="sc-btn danger" onClick={() => window.confirm(tf(lang, "iv_deleteAsk", { n: p.name })) && void run(() => api(`${STORE}/products/${p.id}`, { method: "DELETE" }))}>{t(lang, "deleteBtn")}</button>
                    </div>
                  ) : "—"}
                </td>
              </tr>
            ))}
            {items?.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "st_noProducts")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
      {form && <ProductForm lang={lang} product={form.product} onClose={() => setForm(null)} onDone={() => (setForm(null), reload())} />}
    </>
  );
}

function ProductForm({ lang, product, onClose, onDone }: { lang: Lang; product: Product | null; onClose: () => void; onDone: () => void }) {
  const stock = useApi<{ items: StockRow[] }>(`${INV}/stock`);
  const [name, setName] = useState(product?.name ?? "");
  const [about, setAbout] = useState(product?.description ?? "");
  const [price, setPrice] = useState(product ? String(Number(product.pricePaisa) / 100) : "");
  const [photo, setPhoto] = useState(product?.photoUrl ?? "");
  const [item, setItem] = useState(product?.itemTypeId ?? "");
  const [visible, setVisible] = useState(product?.visible ?? true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const pickItem = (id: string) => {
    setItem(id);
    const row = stock.data?.items.find((r) => r.id === id);
    if (row && !name) setName(row.parent ? `${row.parent} ${row.name}` : row.name);
    if (row?.sellPricePaisa && !price) setPrice(String(Number(row.sellPricePaisa) / 100));
  };
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`${STORE}/products${product ? `/${product.id}` : ""}`, {
        method: product ? "PATCH" : "POST",
        json: { name: name.trim(), description: about.trim() || null, priceTaka: Number(price), photoUrl: photo.trim() || null, itemTypeId: item || null, visible },
      });
      onDone();
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={t(lang, product ? "st_editProduct" : "st_addProduct")} lang={lang} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <label>{t(lang, "st_link")}
          <StockItemSelect lang={lang} rows={stock.data?.items ?? []} value={item} onChange={pickItem} empty={t(lang, "st_linkNone")} />
          <span className="hint">{t(lang, "st_linkHint")}</span>
        </label>
        <div className="row">
          <label>{t(lang, "nameCol")}<input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label>{t(lang, "st_price")}<input type="number" required min={0} step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} /></label>
        </div>
        <label>{t(lang, "descriptionLabel")}<textarea rows={2} maxLength={500} value={about} onChange={(e) => setAbout(e.target.value)} /></label>
        <label>{t(lang, "st_photoPick")}
          <input type="file" accept="image/*" onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) smallPhoto(file).then((p) => (setPhoto(p), setErr(null))).catch(() => setErr(t(lang, "st_photoBad")));
          }} />
        </label>
        {!photo.startsWith("data:") && <label>{t(lang, "st_photoLink")}<input type="url" pattern="https://.*" placeholder="https://" value={photo} onChange={(e) => setPhoto(e.target.value)} /></label>}
        {photo && (
          <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
            <img src={photo} alt="" width={72} height={72} style={{ objectFit: "cover", borderRadius: 10 }} />
            <button type="button" className="sc-btn" onClick={() => setPhoto("")}>{t(lang, "st_photoRemove")}</button>
          </div>
        )}
        <label className="check"><input type="checkbox" checked={visible} onChange={(e) => setVisible(e.target.checked)} />{t(lang, "st_visible")}</label>
        {err && <div className="error" role="alert">{err}</div>}
        <div className="modal-actions">
          <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_cancel")}</button>
          <button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, "a_save")}</button>
        </div>
      </form>
    </Modal>
  );
}

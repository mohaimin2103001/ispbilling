"use client";
import { useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { QrCodeSvg } from "../../components/QrCodeSvg";
import { TableBox } from "../../components/TableBox";
import { Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime, formatMoney, formatNum } from "../../lib/format";
import { t, tf, type Lang } from "../../lib/i18n";
import { useApi, uuid } from "../../lib/useApi";
import { bytesText, dataText, EmptyRow, HS, MethodSelect, minutesText, PushPill, pushText, StatusPill, useServerList, useSettled, type PayMethod, type Push, type TabProps } from "./shared";

interface Voucher {
  id: string; code: string; serial: number; batchNo: number; packageName: string; routerName: string | null; pricePaisa: number; validityMinutes: number; dataLimitMb: number | null;
  status: "unused" | "active" | "expired" | "disabled"; soldAt: string | null; soldBy: string | null; firstUsedAt: string | null; expiresAt: string | null; usedBytes: number | null; pushState: string; pushError: string | null;
}
interface Batch { id: string; batchNo: number; quantity: number; note: string | null; createdAt: string; packageName: string; routerName: string | null; createdBy: string | null; sold: number; inStock: number }
interface PrintData {
  batch: { batchNo: number; packageName: string; downMbps: number; upMbps: number; shopName: string };
  cards: { serial: number; code: string; pricePaisa: number; validityMinutes: number; dataLimitMb: number | null }[];
}

export function Vouchers({ lang, canManage, packages, routers, say, refresh }: TabProps) {
  const [filters, setFilters] = useState({ status: "", sold: "", batchId: "", packageId: "", routerId: "" });
  const [typed, setTyped] = useState("");
  const q = useSettled(typed);
  const list = useServerList<Voucher>(`${HS}/vouchers`, { ...filters, q });
  const batches = useApi<{ items: Batch[] }>(`${HS}/batches`);
  const [picked, setPicked] = useState<Map<string, Voucher>>(new Map());
  const [open, setOpen] = useState<"new" | "sell" | "off" | null>(null);
  const [print, setPrint] = useState<PrintData | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const rows = list.items ?? [];
  const chosen = [...picked.values()];
  const sellable = chosen.filter((v) => !v.soldAt && (v.status === "unused" || v.status === "active"));
  const stoppable = chosen.filter((v) => v.status === "unused" || v.status === "active");
  const startable = chosen.filter((v) => v.status === "disabled");
  const allHere = rows.length > 0 && rows.every((v) => picked.has(v.id));
  const pick = (vs: Voucher[], on: boolean) => setPicked((old) => {
    const next = new Map(old);
    for (const v of vs) if (on) next.set(v.id, v); else next.delete(v.id);
    return next;
  });
  const reload = () => {
    setPicked(new Map());
    list.reload();
    batches.reload();
    refresh();
  };
  const setFilter = (k: keyof typeof filters) => (e: { target: { value: string } }) => setFilters((f) => ({ ...f, [k]: e.target.value }));

  const setEnabled = async (vs: Voucher[], enabled: boolean) => {
    setErr(null);
    try {
      let push: Push = { state: "pushed", reasonKey: null };
      let count = 0;
      for (let i = 0; i < vs.length; i += 500) {
        const r = await api<{ count: number; push: Push }>(`${HS}/vouchers/status`, { method: "POST", json: { ids: vs.slice(i, i + 500).map((v) => v.id), enabled } });
        count += r.count;
        if (r.push.state === "pending") push = r.push;
      }
      say(`${tf(lang, enabled ? "hs_v_onDone" : "hs_v_offDone", { n: formatNum(count, lang) })} ${pushText(lang, push)}`);
      setOpen(null);
      reload();
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  const openPrint = (id: string) => {
    setErr(null);
    api<PrintData>(`${HS}/batches/${id}/print`).then(setPrint).catch((e: unknown) => setErr(errText(lang, e)));
  };

  return (
    <>
      <div className="toolbar">
        <input type="search" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={t(lang, "hs_v_find")} aria-label={t(lang, "hs_v_find")} />
        <select value={filters.status} onChange={setFilter("status")} aria-label={t(lang, "statusCol")}>
          <option value="">{t(lang, "hs_anyStatus")}</option>
          {(["unused", "active", "expired", "disabled"] as const).map((s) => <option key={s} value={s}>{t(lang, `hs_s_${s}`)}</option>)}
        </select>
        <select value={filters.sold} onChange={setFilter("sold")} aria-label={t(lang, "hs_v_sale")}>
          <option value="">{t(lang, "hs_v_soldAny")}</option>
          <option value="no">{t(lang, "hs_v_notSold")}</option>
          <option value="yes">{t(lang, "hs_v_sold")}</option>
        </select>
        <select value={filters.packageId} onChange={setFilter("packageId")} aria-label={t(lang, "packageCol")}>
          <option value="">{t(lang, "hs_anyPackage")}</option>
          {(packages ?? []).filter((p) => p.kind === "voucher").map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select value={filters.routerId} onChange={setFilter("routerId")} aria-label="MikroTik">
          <option value="">{t(lang, "hs_anyRouter")}</option>
          {(routers ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        {canManage && <button type="button" className="sc-btn primary" style={{ marginLeft: "auto" }} onClick={() => setOpen("new")}>{t(lang, "hs_v_new")}</button>}
      </div>

      {(err ?? list.error ?? batches.error) && <div className="error" style={{ marginBottom: 12 }}>{err ?? list.error ?? batches.error}</div>}

      {canManage && chosen.length > 0 && (
        <div className="toolbar" role="group" aria-label={t(lang, "actionsCol")}>
          <strong>{tf(lang, "hs_v_picked", { n: formatNum(chosen.length, lang) })}</strong>
          <button type="button" className="sc-btn primary" disabled={sellable.length === 0 || sellable.length !== chosen.length || chosen.length > 500} onClick={() => setOpen("sell")}>{t(lang, "hs_v_sellBtn")}</button>
          <button type="button" className="sc-btn danger" disabled={stoppable.length === 0} onClick={() => setOpen("off")}>{tf(lang, "hs_v_offBtn", { n: formatNum(stoppable.length, lang) })}</button>
          {startable.length > 0 && <button type="button" className="sc-btn" onClick={() => void setEnabled(startable, true)}>{tf(lang, "hs_v_onBtn", { n: formatNum(startable.length, lang) })}</button>}
          <button type="button" className="sc-btn" onClick={() => setPicked(new Map())}>{t(lang, "hs_clear")}</button>
          {sellable.length !== chosen.length && <span className="hint">{t(lang, "hs_v_sellHint")}</span>}
        </div>
      )}

      <TableBox pager={list.pager} sort={list.sort}>
        <table>
          <thead>
            <tr>
              {canManage && <th data-nosort><input type="checkbox" checked={allHere} onChange={(e) => pick(rows, e.target.checked)} aria-label={t(lang, "hs_v_pickAll")} /></th>}
              <th>{t(lang, "codeCol")}</th>
              <th data-key="batchNo">{t(lang, "hs_batch")}</th>
              <th data-key="packageName">{t(lang, "packageCol")}</th>
              <th data-key="routerName">MikroTik</th>
              <th data-key="pricePaisa">{t(lang, "hs_price")}</th>
              <th data-key="status">{t(lang, "statusCol")}</th>
              <th data-key="soldAt">{t(lang, "hs_v_sale")}</th>
              <th data-key="firstUsedAt">{t(lang, "hs_v_firstUse")}</th>
              <th data-key="expiresAt">{t(lang, "hs_v_ends")}</th>
              <th data-key="usedBytes">{t(lang, "hs_used")}</th>
              <th data-key="pushState">{t(lang, "hs_onMikrotik")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((v) => (
              <tr key={v.id}>
                {canManage && <td><input type="checkbox" checked={picked.has(v.id)} onChange={(e) => pick([v], e.target.checked)} aria-label={v.code} /></td>}
                <td><code>{v.code}</code></td>
                <td>{formatNum(v.batchNo, lang)}-{formatNum(v.serial, lang)}</td>
                <td>{v.packageName}</td>
                <td>{v.routerName ?? "—"}</td>
                <td>{formatMoney(v.pricePaisa, lang)}</td>
                <td><StatusPill status={v.status} lang={lang} /></td>
                <td>{v.soldAt ? <>{formatDateTime(v.soldAt, lang)}<span className="hint" style={{ display: "block" }}>{v.soldBy ?? "—"}</span></> : t(lang, "hs_v_notSold")}</td>
                <td>{formatDateTime(v.firstUsedAt, lang)}</td>
                <td>{v.expiresAt ? formatDateTime(v.expiresAt, lang) : tf(lang, "hs_v_after", { d: minutesText(v.validityMinutes, lang) })}</td>
                <td>{bytesText(v.usedBytes, lang)}{v.dataLimitMb !== null && <span className="hint" style={{ display: "block" }}>/ {dataText(v.dataLimitMb, lang)}</span>}</td>
                <td><PushPill state={v.pushState} error={v.pushError} lang={lang} /></td>
              </tr>
            ))}
            <EmptyRow span={canManage ? 12 : 11} items={list.items} lang={lang} text="hs_v_none" />
          </tbody>
        </table>
      </TableBox>

      <h3 style={{ margin: "22px 0 10px" }}>{t(lang, "hs_batches")}</h3>
      <TableBox>
        <table>
          <thead>
            <tr>
              <th>{t(lang, "hs_batch")}</th><th>{t(lang, "packageCol")}</th><th>MikroTik</th><th>{t(lang, "hs_quantity")}</th><th>{t(lang, "hs_v_sold")}</th><th>{t(lang, "hs_inStock")}</th>
              <th>{t(lang, "hs_made")}</th><th>{t(lang, "noteLabel")}</th>{canManage && <th>{t(lang, "actionsCol")}</th>}
            </tr>
          </thead>
          <tbody>
            {(batches.data?.items ?? []).map((b) => (
              <tr key={b.id}>
                <td>{formatNum(b.batchNo, lang)}</td><td>{b.packageName}</td><td>{b.routerName ?? "—"}</td><td>{formatNum(b.quantity, lang)}</td><td>{formatNum(b.sold, lang)}</td><td>{formatNum(b.inStock, lang)}</td>
                <td data-sort={b.createdAt}>{formatDateTime(b.createdAt, lang)}<span className="hint" style={{ display: "block" }}>{b.createdBy ?? "—"}</span></td><td>{b.note ?? "—"}</td>
                {canManage && (
                  <td>
                    <div className="row-actions">
                      <button type="button" className="sc-btn" onClick={() => setFilters((f) => ({ ...f, batchId: f.batchId === b.id ? "" : b.id }))}>{t(lang, filters.batchId === b.id ? "hs_showAll" : "hs_showBatch")}</button>
                      <button type="button" className="sc-btn" onClick={() => openPrint(b.id)}>{t(lang, "hs_printCards")}</button>
                    </div>
                  </td>
                )}
              </tr>
            ))}
            <EmptyRow span={canManage ? 9 : 8} items={batches.data?.items ?? null} lang={lang} text="hs_v_none" />
          </tbody>
        </table>
      </TableBox>

      {open === "new" && (
        <NewBatch lang={lang} packages={packages} routers={routers} onClose={() => setOpen(null)} onMade={(no, n, push) => {
          setOpen(null);
          say(`${tf(lang, "hs_v_made", { b: formatNum(no, lang), n: formatNum(n, lang) })} ${pushText(lang, push)}`);
          reload();
        }} />
      )}
      {open === "sell" && (
        <Sell lang={lang} rows={sellable} onClose={() => setOpen(null)} onSold={(n, paisa) => {
          setOpen(null);
          say(tf(lang, "hs_v_soldDone", { n: formatNum(n, lang), m: formatMoney(paisa, lang) }));
          reload();
        }} />
      )}
      {open === "off" && (
        <Modal title={t(lang, "hs_v_offTitle")} onClose={() => setOpen(null)} lang={lang}>
          <p>{tf(lang, "hs_v_offAsk", { n: formatNum(stoppable.length, lang) })}</p>
          <div className="modal-actions">
            <button type="button" className="sc-btn" onClick={() => setOpen(null)}>{t(lang, "cancel")}</button>
            <button type="button" className="sc-btn danger" onClick={() => void setEnabled(stoppable, false)}>{t(lang, "hs_turnOff")}</button>
          </div>
        </Modal>
      )}
      {print && <PrintCards data={print} lang={lang} onClose={() => setPrint(null)} />}
    </>
  );
}

function NewBatch({ lang, packages, routers, onClose, onMade }: Pick<TabProps, "lang" | "packages" | "routers"> & { onClose: () => void; onMade: (no: number, n: number, push: Push) => void }) {
  const choices = (packages ?? []).filter((p) => p.kind === "voucher" && p.active);
  const [packageId, setPackageId] = useState(choices[0]?.id ?? "");
  const [routerId, setRouterId] = useState(routers?.length === 1 ? routers[0]!.id : "");
  const [quantity, setQuantity] = useState("50");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const pkg = choices.find((p) => p.id === packageId);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ batchNo: number; push: Push }>(`${HS}/vouchers`, { method: "POST", json: { packageId, routerId, quantity: Number(quantity), ...(note.trim() ? { note: note.trim() } : {}) } });
      onMade(r.batchNo, Number(quantity), r.push);
    } catch (ex) {
      setErr(errText(lang, ex));
      setBusy(false);
    }
  };
  return (
    <Modal title={t(lang, "hs_v_new")} onClose={onClose} lang={lang}>
      {packages && choices.length === 0 ? <p>{t(lang, "hs_v_needPackage")}</p> : (
        <form className="form" onSubmit={submit}>
          <label>{t(lang, "packageCol")}
            <select required value={packageId} onChange={(e) => setPackageId(e.target.value)}>
              <option value="">{t(lang, "selectShort")}</option>
              {choices.map((p) => <option key={p.id} value={p.id}>{p.name} · {formatMoney(p.pricePaisa, lang)}</option>)}
            </select>
          </label>
          <label>MikroTik
            <select required value={routerId} onChange={(e) => setRouterId(e.target.value)}>
              <option value="">{t(lang, "selectShort")}</option>
              {(routers ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          </label>
          <label>{t(lang, "hs_quantity")}
            <input type="number" min={1} max={500} required value={quantity} onChange={(e) => setQuantity(e.target.value)} />
            <span className="hint">{tf(lang, "hs_v_max", { n: formatNum(500, lang) })}</span>
          </label>
          <label>{t(lang, "noteLabel")}
            <input maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          {pkg && Number(quantity) > 0 && <p className="hint">{tf(lang, "hs_v_worth", { m: formatMoney(pkg.pricePaisa * Number(quantity), lang) })}</p>}
          {err && <div className="error">{err}</div>}
          <div className="modal-actions">
            <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "cancel")}</button>
            <button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, busy ? "hs_working" : "hs_v_make")}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function Sell({ lang, rows, onClose, onSold }: { lang: Lang; rows: Voucher[]; onClose: () => void; onSold: (n: number, paisa: number) => void }) {
  const [method, setMethod] = useState<PayMethod>("cash");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const key = useRef(uuid());
  const total = rows.reduce((a, v) => a + v.pricePaisa, 0);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ count: number; amountPaisa: number }>(`${HS}/vouchers/sell`, { method: "POST", json: { ids: rows.map((v) => v.id), method, requestKey: key.current } });
      onSold(r.count, r.amountPaisa);
    } catch (ex) {
      setErr(errText(lang, ex));
      setBusy(false);
    }
  };
  return (
    <Modal title={t(lang, "hs_v_sellTitle")} onClose={onClose} lang={lang}>
      <form className="form" onSubmit={submit}>
        <p style={{ margin: 0 }}>{tf(lang, "hs_v_sellAsk", { n: formatNum(rows.length, lang), m: formatMoney(total, lang) })}</p>
        <MethodSelect value={method} onChange={setMethod} lang={lang} />
        {err && <div className="error">{err}</div>}
        <div className="modal-actions">
          <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "cancel")}</button>
          <button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, busy ? "hs_working" : "hs_v_sellBtn")}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Fills the page while it is open, so the browser prints the cards and nothing else. */
function PrintCards({ data, lang, onClose }: { data: PrintData; lang: Lang; onClose: () => void }) {
  return createPortal(
    <div className="hs-print" role="dialog" aria-modal="true" aria-label={t(lang, "hs_printCards")}>
      <div className="toolbar hs-print-bar">
        <strong>{tf(lang, "hs_printTitle", { b: formatNum(data.batch.batchNo, lang), n: formatNum(data.cards.length, lang) })}</strong>
        <span className="hint">{t(lang, "hs_printHint")}</span>
        <button type="button" className="sc-btn" style={{ marginLeft: "auto" }} onClick={onClose}>{t(lang, "closeBtn")}</button>
        <button type="button" className="sc-btn primary" disabled={data.cards.length === 0} onClick={() => window.print()}>{t(lang, "printBtn")}</button>
      </div>
      {data.cards.length === 0 && <p>{t(lang, "hs_printNone")}</p>}
      <div className="hs-cards">
        {data.cards.map((c) => (
          <div key={c.serial} className="hs-card">
            <QrCodeSvg value={c.code} size={62} />
            <div>
              <div className="hs-card-shop">{data.batch.shopName}</div>
              <div className="hs-card-code">{c.code}</div>
              <div>{data.batch.packageName} · <strong>{formatMoney(c.pricePaisa, lang)}</strong></div>
              <div>{minutesText(c.validityMinutes, lang)} · {dataText(c.dataLimitMb, lang)}</div>
              <div>{tf(lang, "hs_cardNo", { b: formatNum(data.batch.batchNo, lang), n: formatNum(c.serial, lang) })}</div>
            </div>
          </div>
        ))}
      </div>
    </div>,
    document.body,
  );
}

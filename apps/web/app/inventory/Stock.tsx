"use client";
import { Fragment, useMemo, useRef, useState, type FormEvent } from "react";
import { ClientPicker, fullName, INV, qtyText, unitText, UNITS, type PickedClient, type StockRow } from "../../components/StockParts";
import { TableBox } from "../../components/TableBox";
import { Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { floatMenu } from "../../lib/floatMenu";
import { formatMoney, formatNum } from "../../lib/format";
import { t, tf, type DictKey, type Lang } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";
import { SellModal } from "./Sales";

export interface InvProps {
  lang: Lang;
  canManage: boolean;
  rows: StockRow[] | null;
  say: (msg: string | null) => void;
  reload: () => void;
}
type Reason = "purchase" | "issue" | "return";
type Open =
  | { kind: "item"; row?: StockRow; parentId?: string }
  | { kind: "move"; row: StockRow; reason: Reason }
  | { kind: "count" | "sell"; row: StockRow }
  | { kind: "ready" };
const KINDS = ["general", "fiber", "onu", "router", "tj_box", "splitter"] as const;

export function Stock({ lang, canManage, rows, say, reload, onHistory }: InvProps & { onHistory: (id: string) => void }) {
  const [cat, setCat] = useState("");
  const [q, setQ] = useState("");
  const [low, setLow] = useState(false);
  const [open, setOpen] = useState<Open | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const items = rows ?? [];
  const tops = items.filter((r) => !r.parentId);
  const holders = useMemo(() => new Set(items.map((r) => r.parentId)), [rows]);
  const word = q.trim().toLowerCase();
  const shown = items
    .filter((r) => (!cat || r.id === cat || r.parentId === cat) && (!low || r.low) && (!word || fullName(r).toLowerCase().includes(word)))
    .sort((a, b) => (a.parent ?? a.name).localeCompare(b.parent ?? b.name) || Number(Boolean(a.parentId)) - Number(Boolean(b.parentId)) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  const done = (msg: string) => {
    setOpen(null);
    setErr(null);
    say(msg);
    reload();
  };
  const remove = async (r: StockRow) => {
    if (!window.confirm(tf(lang, "iv_deleteAsk", { n: fullName(r) }))) return;
    try {
      await api(`${INV}/types/${r.id}`, { method: "DELETE" });
      if (cat === r.id) setCat("");
      done(`${fullName(r)}: ${t(lang, "deletedMsg")}`);
    } catch (e) {
      say(null);
      setErr(errText(lang, e));
    }
  };
  return (
    <>
      <div className="stats">
        <div className="stat"><div className="label">{t(lang, "iv_items")}</div><div className="num">{rows ? formatNum(items.filter((r) => !holders.has(r.id)).length, lang) : "—"}</div></div>
        <div className="stat"><div className="label">{t(lang, "iv_lowCount")}</div><div className="num">{rows ? formatNum(items.filter((r) => r.low).length, lang) : "—"}</div></div>
      </div>
      <div className="toolbar">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t(lang, "searchBtn")} aria-label={t(lang, "searchBtn")} />
        <select value={cat} onChange={(e) => setCat(e.target.value)} aria-label={t(lang, "iv_category")}>
          <option value="">{t(lang, "iv_allCategories")}</option>
          {tops.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        <label className="check"><input type="checkbox" checked={low} onChange={(e) => setLow(e.target.checked)} />{t(lang, "iv_lowCount")}</label>
        {canManage && (
          <>
            <button type="button" className="sc-btn" style={{ marginLeft: "auto" }} onClick={() => setOpen({ kind: "ready" })}>{t(lang, "iv_ready")}</button>
            <button type="button" className="sc-btn primary" onClick={() => setOpen({ kind: "item", ...(cat ? { parentId: cat } : {}) })}>{t(lang, "iv_addItem")}</button>
          </>
        )}
      </div>
      {err && <div className="error" role="alert" style={{ marginBottom: 12 }}>{err}</div>}
      <TableBox>
        <table>
          <thead>
            <tr>
              <th>{t(lang, "iv_category")}</th><th>{t(lang, "iv_item")}</th><th>{t(lang, "stockCol")}</th><th>{t(lang, "iv_sellPriceCol")}</th>
              <th>{t(lang, "statusCol")}</th><th data-nosort>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const group = holders.has(r.id) && !r.used;
              return (
                <tr key={r.id}>
                  <td>{r.parentId ? r.parent : <strong>{r.name}</strong>}</td>
                  <td>{r.parentId ? <strong>{r.name}</strong> : "—"}</td>
                  <td data-sort={r.balance}>{group ? "—" : qtyText(lang, r.balance, r.unit)}</td>
                  <td>{r.sellPricePaisa === null ? "—" : formatMoney(r.sellPricePaisa, lang)}</td>
                  <td>{group ? "—" : <span className={`pill ${r.low ? "red" : "green"}`}>{t(lang, r.low ? "lowStockBadge" : "okBadge")}</span>}</td>
                  <td>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {canManage && !group && (
                        <>
                          <button type="button" className="sc-btn primary" onClick={() => setOpen({ kind: "move", row: r, reason: "purchase" })}>{t(lang, "iv_buy")}</button>
                          <button type="button" className="sc-btn" disabled={Number(r.balance) <= 0} onClick={() => setOpen({ kind: "sell", row: r })}>{t(lang, "iv_sell")}</button>
                          <button type="button" className="sc-btn" disabled={Number(r.balance) <= 0} onClick={() => setOpen({ kind: "move", row: r, reason: "issue" })}>{t(lang, "iv_give")}</button>
                        </>
                      )}
                      {canManage && !r.parentId && <button type="button" className="sc-btn" onClick={() => setOpen({ kind: "item", parentId: r.id })}>{t(lang, "iv_addSub")}</button>}
                      <div style={{ position: "relative" }}>
                        <button type="button" className="sc-btn" aria-expanded={menu === r.id} onClick={() => setMenu(menu === r.id ? null : r.id)}>{t(lang, "iv_more")}</button>
                        {menu === r.id && (
                          <div ref={floatMenu()} className="action-menu-dropdown" style={{ display: "grid", gap: 4, padding: 10 }} onClick={() => setMenu(null)} onMouseLeave={() => setMenu(null)}>
                            <button type="button" className="sc-btn" onClick={() => onHistory(r.id)}>{t(lang, "iv_history")}</button>
                            {canManage && !group && (
                              <>
                                <button type="button" className="sc-btn" onClick={() => setOpen({ kind: "move", row: r, reason: "return" })}>{t(lang, "iv_return")}</button>
                                <button type="button" className="sc-btn" onClick={() => setOpen({ kind: "count", row: r })}>{t(lang, "iv_count")}</button>
                              </>
                            )}
                            {canManage && (
                              <>
                                <button type="button" className="sc-btn" onClick={() => setOpen({ kind: "item", row: r })}>{t(lang, "editBtn")}</button>
                                <button type="button" className="sc-btn danger" onClick={() => void remove(r)}>{t(lang, "deleteBtn")}</button>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </td>
                </tr>
              );
            })}
            {rows && !shown.length && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, items.length ? "noData" : "iv_empty")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
      {open?.kind === "ready" && <ReadyList lang={lang} onClose={() => setOpen(null)} onDone={(n) => done(tf(lang, "iv_readyDone", { n: formatNum(n, lang) }))} />}
      {open?.kind === "item" && <ItemForm lang={lang} tops={tops} row={open.row} parentId={open.parentId ?? ""} hasSubs={Boolean(open.row && holders.has(open.row.id))} onClose={() => setOpen(null)} onDone={() => done(t(lang, "savedMsg"))} />}
      {open?.kind === "move" && <MoveForm lang={lang} row={open.row} reason={open.reason} onClose={() => setOpen(null)} onDone={done} />}
      {open?.kind === "count" && <CountForm lang={lang} row={open.row} onClose={() => setOpen(null)} onDone={done} />}
      {open?.kind === "sell" && <SellModal lang={lang} rows={items} itemId={open.row.id} onClose={() => setOpen(null)} onDone={done} />}
    </>
  );
}

/** Runs one save, keeps the button off meanwhile and shows what went wrong. */
export function useSave(lang: Lang) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(errText(lang, e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, err, run };
}

export function FormEnd({ lang, busy, err, onClose, label }: { lang: Lang; busy: boolean; err: string | null; onClose: () => void; label?: string }) {
  return (
    <>
      {err && <div className="error" role="alert">{err}</div>}
      <div className="modal-actions">
        <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_cancel")}</button>
        <button type="submit" className="sc-btn primary" disabled={busy}>{label ?? t(lang, "a_save")}</button>
      </div>
    </>
  );
}

function ItemForm({ lang, tops, row, parentId, hasSubs, onClose, onDone }: {
  lang: Lang; tops: StockRow[]; row?: StockRow | undefined; parentId: string; hasSubs: boolean; onClose: () => void; onDone: () => void;
}) {
  const start = tops.find((r) => r.id === (row?.parentId ?? parentId));
  const [parent, setParent] = useState(start?.id ?? "");
  const [name, setName] = useState(row?.name ?? "");
  const [kind, setKind] = useState<string>(row?.categoryKind ?? "general");
  const [unit, setUnit] = useState(row?.unit ?? start?.unit ?? "pcs");
  const [lowAt, setLowAt] = useState(row ? String(Number(row.lowStockAt)) : "0");
  const [price, setPrice] = useState(row?.sellPricePaisa != null ? String(Number(row.sellPricePaisa) / 100) : "");
  const [ports, setPorts] = useState("8");
  const [ratio, setRatio] = useState("1:8");
  const { busy, err, run } = useSave(lang);
  const up = tops.find((r) => r.id === parent);
  const realKind = up?.categoryKind ?? kind;
  const pickParent = (id: string) => {
    setParent(id);
    const p = tops.find((r) => r.id === id);
    if (p && !row) setUnit(p.unit);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const shared = { name: name.trim(), unit, lowStockAt: Number(lowAt || 0), sellPriceTaka: price === "" ? null : Number(price) };
    void run(async () => {
      if (row) await api(`${INV}/types/${row.id}`, { method: "PATCH", json: { ...shared, ...(hasSubs ? {} : { parentId: parent || null }) } });
      else {
        await api(`${INV}/types`, {
          method: "POST",
          json: {
            ...shared, ...(parent ? { parentId: parent } : {}), categoryKind: realKind,
            ...(parent && realKind === "tj_box" ? { tjPorts: Number(ports) } : {}), ...(parent && realKind === "splitter" ? { splitterRatio: ratio } : {}),
          },
        });
      }
      onDone();
    });
  };
  return (
    <Modal title={t(lang, row ? "iv_editItem" : "iv_addItem")} lang={lang} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        {!hasSubs && (
          <label>{t(lang, "iv_category")}
            <select value={parent} onChange={(e) => pickParent(e.target.value)}>
              <option value="">{t(lang, "iv_newCategory")}</option>
              {tops.filter((r) => r.id !== row?.id).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          </label>
        )}
        <label>{t(lang, "nameCol")}<input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} /></label>
        {!row && !parent && (
          <label>{t(lang, "iv_kind")}
            <select value={kind} onChange={(e) => (setKind(e.target.value), e.target.value === "fiber" && setUnit("meter"))}>{KINDS.map((k) => <option key={k} value={k}>{t(lang, `iv_k_${k}` as DictKey)}</option>)}</select>
            <span className="hint">{t(lang, "iv_kindHint")}</span>
          </label>
        )}
        {!row && parent && realKind === "tj_box" && (
          <label>{t(lang, "invTjPortsLabel")}<select value={ports} onChange={(e) => setPorts(e.target.value)}>{[2, 4, 8, 10, 12].map((p) => <option key={p} value={p}>{formatNum(p, lang)}</option>)}</select></label>
        )}
        {!row && parent && realKind === "splitter" && (
          <label>{t(lang, "invSplitterRatioLabel")}<select value={ratio} onChange={(e) => setRatio(e.target.value)}>{["1:2", "1:4", "1:8", "1:16"].map((r) => <option key={r}>{r}</option>)}</select></label>
        )}
        <div className="row">
          <label>{t(lang, "unitLabel")}
            <select value={unit} disabled={row?.used} onChange={(e) => setUnit(e.target.value)}>{UNITS.map((u) => <option key={u} value={u}>{unitText(lang, u)}</option>)}</select>
            {row?.used && <span className="hint">{t(lang, "iv_unitFixed")}</span>}
          </label>
          <label>{t(lang, "iv_sellPrice")}<input type="number" min={0} step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} /></label>
        </div>
        <label>{t(lang, "iv_lowAt")}<input type="number" min={0} step="any" value={lowAt} onChange={(e) => setLowAt(e.target.value)} /></label>
        <FormEnd lang={lang} busy={busy} err={err} onClose={onClose} />
      </form>
    </Modal>
  );
}

function MoveForm({ lang, row, reason, onClose, onDone }: { lang: Lang; row: StockRow; reason: Reason; onClose: () => void; onDone: (msg: string) => void }) {
  const staff = useApi<{ items: { id: string; name?: string; fullName?: string }[] }>(reason === "issue" ? "/v1/merchant/employees" : null);
  const [qty, setQty] = useState("");
  const [cost, setCost] = useState("");
  const [place, setPlace] = useState("");
  const [tech, setTech] = useState("");
  const [client, setClient] = useState<PickedClient | null>(null);
  const [note, setNote] = useState("");
  const { busy, err, run } = useSave(lang);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const out = await api<{ balance: number }>(`${INV}/move`, {
        method: "POST",
        json: {
          itemTypeId: row.id, qty: Number(qty), reason,
          ...(reason === "purchase" ? { unitCostTaka: Number(cost || 0) } : {}),
          ...(place.trim() ? { locationLabel: place.trim() } : {}),
          ...(tech ? { technicianId: tech } : {}),
          ...(client ? { clientId: client.id } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      });
      onDone(`${fullName(row)}: ${tf(lang, "iv_inStock", { n: qtyText(lang, out.balance, row.unit) })}`);
    });
  };
  return (
    <Modal title={`${fullName(row)}: ${t(lang, reason === "purchase" ? "iv_buy" : reason === "issue" ? "iv_give" : "iv_return")}`} lang={lang} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <p className="hint" style={{ margin: 0 }}>{tf(lang, "iv_inStock", { n: qtyText(lang, row.balance, row.unit) })}</p>
        <div className="row">
          <label>{t(lang, "qtyLabel")} ({unitText(lang, row.unit)})<input type="number" min="0.001" step="any" required value={qty} onChange={(e) => setQty(e.target.value)} /></label>
          {reason === "purchase" && <label>{t(lang, "unitCostPrompt")}<input type="number" min={0} step="0.01" value={cost} onChange={(e) => setCost(e.target.value)} /></label>}
        </div>
        {reason === "purchase" && <p className="hint" style={{ margin: 0 }}>{t(lang, "iv_buyHint")}{Number(qty) > 0 && Number(cost) > 0 ? ` ${t(lang, "iv_total")}: ${formatMoney(Math.round(Number(qty) * Number(cost) * 100), lang)}` : ""}</p>}
        {reason !== "purchase" && <div style={{ display: "grid", gap: 5 }}><span style={{ fontWeight: 500, fontSize: 13.5 }}>{t(lang, "invIssueTargetClient")}</span><ClientPicker lang={lang} value={client} onChange={setClient} /></div>}
        {reason === "issue" && (
          <div className="row">
            <label>{t(lang, "invIssueTargetTech")}
              <select value={tech} onChange={(e) => setTech(e.target.value)}>
                <option value="">—</option>
                {staff.data?.items.map((s) => <option key={s.id} value={s.id}>{s.fullName ?? s.name}</option>)}
              </select>
            </label>
            <label>{t(lang, "invIssueTargetLocation")}<input maxLength={160} value={place} onChange={(e) => setPlace(e.target.value)} /></label>
          </div>
        )}
        <label>{t(lang, "noteLabel")}<input maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <FormEnd lang={lang} busy={busy} err={err} onClose={onClose} />
      </form>
    </Modal>
  );
}

function CountForm({ lang, row, onClose, onDone }: { lang: Lang; row: StockRow; onClose: () => void; onDone: (msg: string) => void }) {
  const [counted, setCounted] = useState("");
  const [note, setNote] = useState("");
  const { busy, err, run } = useSave(lang);
  return (
    <Modal title={`${fullName(row)}: ${t(lang, "iv_count")}`} lang={lang} onClose={onClose}>
      <form className="form" onSubmit={(e) => (e.preventDefault(), void run(async () => {
        const out = await api<{ balance: number }>(`${INV}/types/${row.id}/count`, { method: "POST", json: { counted: Number(counted), ...(note.trim() ? { note: note.trim() } : {}) } });
        onDone(`${fullName(row)}: ${tf(lang, "iv_inStock", { n: qtyText(lang, out.balance, row.unit) })}`);
      }))}>
        <p className="hint" style={{ margin: 0 }}>{tf(lang, "iv_countHint", { n: qtyText(lang, row.balance, row.unit) })}</p>
        <label>{t(lang, "iv_countLabel")} ({unitText(lang, row.unit)})<input type="number" min={0} step="any" required value={counted} onChange={(e) => setCounted(e.target.value)} /></label>
        <label>{t(lang, "noteLabel")}<input maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <FormEnd lang={lang} busy={busy} err={err} onClose={onClose} />
      </form>
    </Modal>
  );
}

interface CatalogLine { key: string; name: string; unit: string; added: boolean }

/** Everything not yet added is ticked, so one press adds the lot; the merchant can untick what they do not use. */
function ReadyList({ lang, onClose, onDone }: { lang: Lang; onClose: () => void; onDone: (n: number) => void }) {
  const list = useApi<{ categories: (CatalogLine & { subs: CatalogLine[] })[] }>(`${INV}/catalog`);
  const [off, setOff] = useState<Set<string>>(new Set());
  const { busy, err, run } = useSave(lang);
  const pressed = useRef(false);
  const all = (list.data?.categories ?? []).flatMap((c) => [c, ...c.subs]).filter((l) => !l.added);
  const picked = all.filter((l) => !off.has(l.key));
  const flip = (keys: string[], on: boolean) => setOff((prev) => {
    const next = new Set(prev);
    for (const k of keys) on ? next.delete(k) : next.add(k);
    return next;
  });
  const box = (l: CatalogLine, keys: string[]) => (
    <label key={l.key} className="check">
      <input type="checkbox" disabled={l.added} checked={l.added || !off.has(l.key)} onChange={(e) => flip(keys, e.target.checked)} />
      <span>{l.name}{l.added ? <span className="hint"> ({t(lang, "iv_added")})</span> : ""}</span>
    </label>
  );
  return (
    <Modal title={t(lang, "iv_ready")} wide lang={lang} onClose={onClose}>
      <form className="form" style={{ maxWidth: "none" }} onSubmit={(e) => {
        e.preventDefault();
        if (pressed.current) return;
        pressed.current = true;
        void run(async () => onDone((await api<{ added: number }>(`${INV}/catalog`, { method: "POST", json: { keys: picked.map((l) => l.key) } })).added)).finally(() => (pressed.current = false));
      }}>
        <p className="hint" style={{ margin: 0 }}>{t(lang, "iv_readyLead")}</p>
        {list.error && <div className="error">{list.error}</div>}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(190px,1fr))", gap: 14 }}>
          {list.data?.categories.map((c) => (
            <Fragment key={c.key}>
              <div style={{ display: "grid", gap: 6, alignContent: "start" }}>
                <strong>{box(c, [c.key, ...c.subs.map((s) => s.key)])}</strong>
                <div style={{ display: "grid", gap: 5, paddingLeft: 24 }}>{c.subs.map((s) => box(s, [s.key]))}</div>
              </div>
            </Fragment>
          ))}
        </div>
        {err && <div className="error" role="alert">{err}</div>}
        <div className="modal-actions">
          <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_cancel")}</button>
          <button type="submit" className="sc-btn primary" disabled={busy || !picked.length}>{tf(lang, "iv_readyAdd", { n: formatNum(picked.length, lang) })}</button>
        </div>
      </form>
    </Modal>
  );
}

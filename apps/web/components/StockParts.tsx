"use client";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { errText } from "../lib/errors";
import { formatNum } from "../lib/format";
import { t, tf, type DictKey, type Lang } from "../lib/i18n";
import { useApi } from "../lib/useApi";
import { useAppShell } from "./Shell";

export const INV = "/v1/merchant/inventory";
export const UNITS = ["pcs", "meter", "packet", "box", "roll", "set", "bottle", "litre", "kg"] as const;
export const SALE_METHODS = ["cash", "bkash", "nagad", "rocket", "bank", "card", "other"] as const;

export interface StockRow {
  id: string;
  name: string;
  parent: string | null;
  parentId: string | null;
  unit: string;
  categoryKind: string;
  tjPorts: number | null;
  splitterRatio: string | null;
  balance: string;
  lowStockAt: string;
  low: boolean;
  used: boolean;
  sellPricePaisa: string | null;
}

export const fullName = (r: { name: string; parent: string | null }) => (r.parent ? `${r.parent} / ${r.name}` : r.name);
export const unitText = (lang: Lang, unit: string | null) => (unit ? t(lang, `iv_u_${unit}` as DictKey) : "");
export const qtyText = (lang: Lang, qty: number | string, unit: string | null) => `${formatNum(qty, lang)} ${unitText(lang, unit)}`.trim();
const BRANDS: Record<string, string> = { bkash: "bKash", nagad: "Nagad", rocket: "Rocket" };
export const methodText = (lang: Lang, m: string) => BRANDS[m] ?? t(lang, `iv_m_${m}` as DictKey);
export const dhakaToday = () => new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10);

/** Notes the server writes itself come in English; these are said in the reader's language. */
export function moveNote(lang: Lang, r: { note: string | null; saleNo?: number | null }): string {
  if (r.saleNo) return tf(lang, "iv_saleNo", { n: formatNum(r.saleNo, lang) });
  const fiber = r.note?.match(/^Fiber used (?:changed from (\d+) to (\d+) m|\((\d+) m\))$/);
  if (fiber) return tf(lang, "iv_fiberFrom", { a: formatNum(fiber[1] ?? 0, lang), b: formatNum(fiber[2] ?? fiber[3]!, lang) });
  return r.note || "—";
}

export function useStockAccess() {
  const { me } = useAppShell();
  const can = (p: string) => !me || me.role === "merchant" || me.permissions.includes(p);
  return { view: can("inventory.view"), manage: can("inventory.manage"), merchant: me?.role === "merchant" };
}

/** Categories that only hold others are not offered: goods are kept on their sub-categories. */
export const holdsStock = (rows: StockRow[]) => {
  const parents = new Set(rows.map((r) => r.parentId));
  return rows.filter((r) => !parents.has(r.id) || Number(r.balance) > 0);
};

export function StockItemSelect({ lang, rows, value, onChange, required, empty, only }: {
  lang: Lang; rows: StockRow[]; value: string; onChange: (id: string) => void; required?: boolean; empty: string; only?: (r: StockRow) => boolean;
}) {
  const list = holdsStock(rows).filter(only ?? (() => true)).sort((a, b) => fullName(a).localeCompare(fullName(b)));
  return (
    <select required={required} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{empty}</option>
      {list.map((r) => <option key={r.id} value={r.id}>{fullName(r)} ({qtyText(lang, r.balance, r.unit)})</option>)}
    </select>
  );
}

export function MethodSelect({ lang, value, onChange }: { lang: Lang; value: string; onChange: (m: string) => void }) {
  return <select value={value} onChange={(e) => onChange(e.target.value)}>{SALE_METHODS.map((m) => <option key={m} value={m}>{methodText(lang, m)}</option>)}</select>;
}

export interface PickedClient { id: string; name: string; pppoeUsername: string | null; phone?: string | null }

/** Types to find one client, then shows the choice. */
export function ClientPicker({ lang, value, onChange }: { lang: Lang; value: PickedClient | null; onChange: (c: PickedClient | null) => void }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState<PickedClient[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    const word = q.trim();
    setFound(null);
    if (word.length < 3) return;
    let live = true;
    const timer = setTimeout(() => {
      api<{ items: PickedClient[] }>(`/v1/merchant/clients?q=${encodeURIComponent(word)}&pageSize=20`)
        .then((r) => live && (setFound(r.items), setErr(null)))
        .catch((e: unknown) => live && setErr(errText(lang, e)));
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [q, lang]);
  if (value) {
    return (
      <div className="line" style={{ borderTop: 0, padding: 0 }}>
        <span><strong>{value.name}</strong>{value.pppoeUsername && <span className="hint" style={{ display: "block" }}>{value.pppoeUsername}</span>}</span>
        <button type="button" className="sc-btn" onClick={() => onChange(null)}>{t(lang, "iv_change")}</button>
      </div>
    );
  }
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t(lang, "iv_findClient")} aria-label={t(lang, "iv_findClient")} />
      {err && <span className="error">{err}</span>}
      {found && (
        <div style={{ display: "grid", gap: 4, maxHeight: 190, overflowY: "auto" }}>
          {found.map((c) => (
            <button key={c.id} type="button" className="sc-btn" style={{ justifyContent: "flex-start", textAlign: "left" }} onClick={() => (onChange(c), setQ(""))}>
              {c.name}{c.pppoeUsername ? ` · ${c.pppoeUsername}` : ""}
            </button>
          ))}
          {!found.length && <span className="hint">{t(lang, "iv_noMatch")}</span>}
        </div>
      )}
    </div>
  );
}

/** Which fiber cable the metres of a client come from. Shows nothing to those without Inventory, or when no fiber is kept. */
export function FiberTypeSelect({ lang, value, onChange, className }: { lang: Lang; value: string; onChange: (id: string) => void; className?: string }) {
  const { view } = useStockAccess();
  const stock = useApi<{ items: StockRow[] }>(view ? `${INV}/stock` : null);
  const isFiber = (r: StockRow) => r.categoryKind === "fiber" && r.unit === "meter";
  if (!stock.data?.items.some(isFiber)) return null;
  return (
    <label className={className}>
      <span>{t(lang, "iv_fiberType")}</span>
      <StockItemSelect lang={lang} rows={stock.data.items} value={value} onChange={onChange} empty={t(lang, "iv_fiberAuto")} only={isFiber} />
      <span className="hint">{t(lang, "iv_fiberHint")}</span>
    </label>
  );
}

export interface StockLine { itemTypeId: string; qty: string }

/** ONU, patch cord and the like handed over with a new connection. */
export function StockLines({ lang, value, onChange }: { lang: Lang; value: StockLine[]; onChange: (v: StockLine[]) => void }) {
  const { manage } = useStockAccess();
  const stock = useApi<{ items: StockRow[] }>(manage ? `${INV}/stock` : null);
  const other = (r: StockRow) => r.categoryKind !== "fiber";
  if (!stock.data?.items.some((r) => other(r) && Number(r.balance) > 0)) return null;
  const lines = value.length ? value : [{ itemTypeId: "", qty: "1" }];
  const set = (i: number, part: Partial<StockLine>) => onChange(lines.map((l, n) => (n === i ? { ...l, ...part } : l)));
  return (
    <div className="wiz-field full">
      <span>{t(lang, "iv_fromStock")}</span>
      {lines.map((l, i) => (
        <div key={i} style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 90px", gap: 8, marginBottom: 6 }}>
          <StockItemSelect lang={lang} rows={stock.data!.items} value={l.itemTypeId} onChange={(id) => set(i, { itemTypeId: id })} empty={t(lang, "iv_none")} only={(r) => other(r) && Number(r.balance) > 0} />
          <input type="number" min={1} step="any" value={l.qty} aria-label={t(lang, "qtyLabel")} onChange={(e) => set(i, { qty: e.target.value })} />
        </div>
      ))}
      {lines.at(-1)?.itemTypeId && <button type="button" className="sc-btn" style={{ justifySelf: "start" }} onClick={() => onChange([...lines, { itemTypeId: "", qty: "1" }])}>{t(lang, "iv_addLine")}</button>}
    </div>
  );
}
export const pickedLines = (v: StockLine[]) => v.filter((l) => l.itemTypeId && Number(l.qty) > 0).map((l) => ({ itemTypeId: l.itemTypeId, qty: Number(l.qty) }));

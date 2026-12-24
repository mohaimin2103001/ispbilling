"use client";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime, formatMoney, formatNum } from "../../lib/format";
import { t, tf, type Lang } from "../../lib/i18n";
import { uuid } from "../../lib/useApi";

interface Product { id: string; name: string; description: string | null; pricePaisa: string; photoUrl: string | null; inStock: boolean }
interface Order {
  id: string; orderNo: number; amountPaisa: string; status: "new" | "confirmed" | "delivered" | "cancelled"; note: string | null;
  cancelReason: string | null; cancelledByCustomer: boolean; createdAt: string; lines: { name: string; qty: number }[];
}
interface ShopData { open: boolean; products: Product[]; orders: Order[] }
const PILL = { new: "blue", confirmed: "amber", delivered: "green", cancelled: "red" } as const;

/** The ISP's small shop. Nothing is paid here: the ISP answers the order and takes the money on delivery. */
export function Shop({ token, lang }: { token: string; lang: Lang }) {
  const [shop, setShop] = useState<ShopData | null>(null);
  const [cart, setCart] = useState<Record<string, number>>({});
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef(uuid());
  const call = useCallback(<T,>(path: string, init: { method?: string; json?: object; idempotencyKey?: string } = {}) =>
    api<T>(`/v1/public/portal-store${path}`, { ...init, headers: { "x-portal-token": token } }), [token]);
  const load = useCallback(async () => setShop(await call<ShopData>("")), [call]);
  useEffect(() => {
    load().catch((e: unknown) => setErr(errText(lang, e)));
  }, [load, lang]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setErr(errText(lang, e));
    } finally {
      setBusy(false);
      await load().catch(() => {});
    }
  };
  if (!shop || (!shop.open && !shop.orders.length)) return err ? <div className="error" role="alert">{err}</div> : null;
  const lines = shop.products.filter((p) => (cart[p.id] ?? 0) > 0);
  const total = lines.reduce((a, p) => a + Number(p.pricePaisa) * cart[p.id]!, 0);
  const add = (id: string, by: number) => {
    key.current = uuid(); // a changed basket is a new order
    setCart((c) => ({ ...c, [id]: Math.min(50, Math.max(0, (c[id] ?? 0) + by)) }));
  };
  const order = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const out = await call<{ orderNo: number }>("/orders", {
        method: "POST", idempotencyKey: key.current,
        json: { lines: lines.map((p) => ({ productId: p.id, qty: cart[p.id] })), ...(note.trim() ? { note: note.trim() } : {}) },
      });
      key.current = uuid();
      setCart({});
      setNote("");
      setMsg(tf(lang, "st_placed", { n: formatNum(out.orderNo, lang) }));
    });
  };
  return (
    <section className="card">
      <h3>{t(lang, "st_shop")}</h3>
      {msg && <div className="success" role="status" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" role="alert" style={{ marginBottom: 12 }}>{err}</div>}
      {shop.open && !shop.products.length && <div className="hint">{t(lang, "st_noProducts")}</div>}
      {shop.products.map((p) => (
        <div key={p.id} className="line">
          <span style={{ display: "flex", gap: 12, alignItems: "center", minWidth: 0 }}>
            {p.photoUrl && <img src={p.photoUrl} alt="" width={56} height={56} loading="lazy" style={{ objectFit: "cover", borderRadius: 10, flexShrink: 0 }} />}
            <span><strong>{p.name}</strong>{p.description && <span className="hint" style={{ display: "block" }}>{p.description}</span>}<span style={{ display: "block" }}>{formatMoney(p.pricePaisa, lang)}</span></span>
          </span>
          {p.inStock ? (
            <span style={{ display: "flex", gap: 8, alignItems: "center", flexShrink: 0 }}>
              <button type="button" className="sc-btn" disabled={!cart[p.id]} aria-label={`${p.name} −`} onClick={() => add(p.id, -1)}>−</button>
              <strong style={{ minWidth: 20, textAlign: "center" }}>{formatNum(cart[p.id] ?? 0, lang)}</strong>
              <button type="button" className="sc-btn" aria-label={`${p.name} +`} onClick={() => add(p.id, 1)}>+</button>
            </span>
          ) : <span className="pill gray">{t(lang, "st_soldOut")}</span>}
        </div>
      ))}
      {lines.length > 0 && (
        <form className="form" style={{ maxWidth: "none", marginTop: 12 }} onSubmit={order}>
          <label>{t(lang, "noteLabel")}<input maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t(lang, "st_noteHint")} /></label>
          <div className="line" style={{ borderTop: 0, padding: 0 }}><span>{t(lang, "iv_total")}<span className="hint" style={{ display: "block" }}>{t(lang, "st_payLater")}</span></span><strong>{formatMoney(total, lang)}</strong></div>
          <button type="submit" className="sc-btn primary big" disabled={busy}>{t(lang, "st_place")}</button>
        </form>
      )}
      {shop.orders.length > 0 && (
        <>
          <h3 style={{ marginTop: 18 }}>{t(lang, "st_mine")}</h3>
          {shop.orders.map((o) => (
            <div key={o.id} className="line">
              <span>
                #{formatNum(o.orderNo, lang)} · {o.lines.map((l) => `${l.name} × ${formatNum(l.qty, lang)}`).join(", ")}
                <span className="hint" style={{ display: "block" }}>{formatDateTime(o.createdAt, lang)} · {formatMoney(o.amountPaisa, lang)}{o.cancelReason ? ` · ${o.cancelReason}` : ""}</span>
              </span>
              <span style={{ display: "flex", gap: 8, alignItems: "center", flexShrink: 0 }}>
                <span className={`pill ${PILL[o.status]}`}>{t(lang, `st_${o.status}`)}</span>
                {o.status === "new" && <button type="button" className="sc-btn" disabled={busy} onClick={() => void run(async () => void (await call(`/orders/${o.id}/cancel`, { method: "POST" })))}>{t(lang, "a_cancel")}</button>}
              </span>
            </div>
          ))}
        </>
      )}
    </section>
  );
}

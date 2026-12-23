"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatNum } from "../lib/format";
import { t, tf, type Lang } from "../lib/i18n";
import { Icon } from "./Icon";

export function Modal({ title, onClose, children, wide, lang }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean; lang: Lang }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>("input,select,textarea,button:not([data-close])")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return close.current();
      if (e.key !== "Tab" || !ref.current) return;
      const f = [...ref.current.querySelectorAll<HTMLElement>("a[href],button:not(:disabled),input,select,textarea")];
      const [first, last] = [f[0], f[f.length - 1]];
      if (e.shiftKey && document.activeElement === first) (e.preventDefault(), last?.focus());
      else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first?.focus());
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      before?.focus();
    };
  }, []);
  return (
    <div className="modal-backdrop">
      <div className={`modal-card${wide ? " wide" : ""}`} role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button type="button" data-close className="icon-btn" onClick={onClose} aria-label={t(lang, "a_close")}><Icon name="close" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Pager({ page, total, pageSize, onPage, lang }: { page: number; total: number; pageSize: number; onPage: (p: number) => void; lang: Lang }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages === 1) return null;
  return (
    <div className="pager">
      <button type="button" className="sc-btn" disabled={page <= 1} onClick={() => onPage(page - 1)}>{t(lang, "a_prev")}</button>
      <span>{tf(lang, "a_page", { a: formatNum(page, lang), b: formatNum(pages, lang) })}</span>
      <button type="button" className="sc-btn" disabled={page >= pages} onClick={() => onPage(page + 1)}>{t(lang, "a_next")}</button>
    </div>
  );
}

export function CopyBox({ text, lang }: { text: string; lang: Lang }) {
  const [done, setDone] = useState(false);
  return (
    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
      <input readOnly value={text} onFocus={(e) => e.currentTarget.select()} style={{ flex: 1, minWidth: 0, padding: "8px 12px", border: "1px solid var(--line)", borderRadius: 10, background: "var(--surface2)", color: "var(--ink)" }} />
      <button type="button" className="sc-btn primary" onClick={() => void navigator.clipboard.writeText(text).then(() => setDone(true)).catch(() => {})}>
        {done ? t(lang, "a_copied") : t(lang, "a_copy")}
      </button>
    </div>
  );
}

export function PasswordField({ id, value, onChange, lang, autoComplete, minLength }: { id: string; value: string; onChange: (v: string) => void; lang: Lang; autoComplete: string; minLength?: number }) {
  const [show, setShow] = useState(false);
  const label = t(lang, show ? "hidePasswordLabel" : "showPasswordLabel");
  return (
    <div className="pw-input-wrap">
      <input id={id} name={id} type={show ? "text" : "password"} required minLength={minLength} autoComplete={autoComplete} value={value} onChange={(e) => onChange(e.target.value)} />
      <button type="button" className="pw-eye-btn" aria-label={label} title={label} onClick={() => setShow(!show)}><Icon name={show ? "eyeOff" : "eye"} /></button>
    </div>
  );
}

/** 30 bars with the value of the pointed-at day. One series, so no legend; the title names it. */
export function BarChart({ data, label, format }: { data: { key: string; value: number; label: string }[]; label: string; format: (v: number) => string }) {
  const [at, setAt] = useState<number | null>(null);
  const max = Math.max(1, ...data.map((d) => d.value));
  const total = data.reduce((a, d) => a + d.value, 0);
  const cur = at === null ? null : data[at];
  return (
    <figure style={{ margin: 0 }}>
      <figcaption style={{ display: "flex", justifyContent: "space-between", gap: 10, marginBottom: 14, alignItems: "baseline" }}>
        <h3 style={{ margin: 0 }}>{label}</h3>
        <span style={{ color: "var(--muted)", fontVariantNumeric: "tabular-nums" }}>{cur ? `${cur.label} · ${format(cur.value)}` : format(total)}</span>
      </figcaption>
      <div style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 130, borderBottom: "1px solid var(--line)" }} onMouseLeave={() => setAt(null)}>
        {data.map((d, i) => (
          <div key={d.key} onMouseEnter={() => setAt(i)} style={{ flex: 1, height: "100%", display: "flex", alignItems: "flex-end" }}>
            <div style={{ width: "100%", height: `${d.value ? Math.max(2, (d.value / max) * 100) : 0}%`, background: "var(--chart-1)", borderRadius: "4px 4px 0 0", opacity: at === null || at === i ? 1 : 0.4 }} />
          </div>
        ))}
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", color: "var(--muted)", fontSize: 12, marginTop: 6 }}>
        <span>{data[0]?.label}</span><span>{data.at(-1)?.label}</span>
      </div>
    </figure>
  );
}

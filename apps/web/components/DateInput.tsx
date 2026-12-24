"use client";
import { Icon } from "./Icon";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { formatNum } from "../lib/format";
import { t } from "../lib/i18n";
import { useAppShell } from "./Shell";

interface DateInputProps {
  value?: string;
  defaultValue?: string;
  onChange?: (isoDate: string) => void;
  name?: string;
  required?: boolean;
  placeholder?: string;
  className?: string;
  style?: CSSProperties;
}

function isoToDmy(iso?: string): string {
  if (!iso) return "";
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return iso;
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function dmyToIso(dmy: string): string | null {
  const m = dmy.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  const y = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function dhakaTodayIso(): string {
  return new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10);
}

const MONTHS_EN = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const MONTHS_BN = [
  "জানুয়ারি", "ফেব্রুয়ারি", "মার্চ", "এপ্রিল", "মে", "জুন",
  "জুলাই", "আগস্ট", "সেপ্টেম্বর", "অক্টোবর", "নভেম্বর", "ডিসেম্বর",
];
const DAYS_EN = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const DAYS_BN = ["রবি", "সোম", "মঙ্গল", "বুধ", "বৃহঃ", "শুক্র", "শনি"];

/**
 * Displays DD/MM/YYYY (e.g. 29/11/2026) while storing/submitting YYYY-MM-DD.
 * Uses a custom theme-aware calendar popover with Clear, Today, Cancel, and Apply (OK).
 */
export function DateInput({
  value,
  defaultValue,
  onChange,
  name,
  required,
  placeholder = "DD/MM/YYYY",
  className,
  style,
}: DateInputProps) {
  const { lang } = useAppShell();
  const isControlled = value !== undefined;
  const [iso, setIso] = useState<string>(value ?? defaultValue ?? "");
  const [text, setText] = useState<string>(isoToDmy(value ?? defaultValue ?? ""));

  const [open, setOpen] = useState(false);
  const [draftIso, setDraftIso] = useState<string>(iso);
  const [viewYear, setViewYear] = useState<number>(() => {
    const base = value ?? defaultValue ?? dhakaTodayIso();
    return Number(base.slice(0, 4)) || new Date().getFullYear();
  });
  const [viewMonth, setViewMonth] = useState<number>(() => {
    const base = value ?? defaultValue ?? dhakaTodayIso();
    const m = Number(base.slice(5, 7));
    return m >= 1 && m <= 12 ? m - 1 : new Date().getMonth();
  });
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const wrapRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (isControlled) {
      setIso(value ?? "");
      setText(isoToDmy(value ?? ""));
    }
  }, [value, isControlled]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (wrapRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const handleTextChange = (raw: string) => {
    setText(raw);
    if (!raw.trim()) {
      setIso("");
      onChange?.("");
      return;
    }
    const parsed = dmyToIso(raw);
    if (parsed) {
      setIso(parsed);
      onChange?.(parsed);
    }
  };

  const openCalendar = () => {
    if (open) {
      setOpen(false);
      return;
    }
    const base = iso || dhakaTodayIso();
    const y = Number(base.slice(0, 4)) || new Date().getFullYear();
    const m = Number(base.slice(5, 7));
    setDraftIso(iso || base);
    setViewYear(y);
    setViewMonth(m >= 1 && m <= 12 ? m - 1 : new Date().getMonth());

    if (wrapRef.current && typeof window !== "undefined") {
      const rect = wrapRef.current.getBoundingClientRect();
      const popW = 286;
      const popH = 330;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - popW - 8));
      const fitsBelow = rect.bottom + 6 + popH <= window.innerHeight - 8;
      const top = fitsBelow ? rect.bottom + 6 : Math.max(8, rect.top - popH - 6);
      setPos({ top, left });
    }
    setOpen(true);
  };

  const commitDate = (nextIso: string) => {
    setIso(nextIso);
    setText(isoToDmy(nextIso));
    onChange?.(nextIso);
    setOpen(false);
  };

  const shiftMonth = (delta: number) => {
    let nextM = viewMonth + delta;
    let nextY = viewYear;
    if (nextM < 0) {
      nextM = 11;
      nextY -= 1;
    } else if (nextM > 11) {
      nextM = 0;
      nextY += 1;
    }
    setViewMonth(nextM);
    setViewYear(nextY);
  };

  // Build 42-cell calendar grid (Sunday start)
  const firstDow = new Date(Date.UTC(viewYear, viewMonth, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(viewYear, viewMonth + 1, 0)).getUTCDate();
  const prevMonthDays = new Date(Date.UTC(viewYear, viewMonth, 0)).getUTCDate();
  const cells: { iso: string; day: number; inMonth: boolean }[] = [];

  for (let i = firstDow - 1; i >= 0; i--) {
    const d = prevMonthDays - i;
    const pm = viewMonth === 0 ? 12 : viewMonth;
    const py = viewMonth === 0 ? viewYear - 1 : viewYear;
    cells.push({
      iso: `${String(py).padStart(4, "0")}-${String(pm).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
      day: d,
      inMonth: false,
    });
  }
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({
      iso: `${String(viewYear).padStart(4, "0")}-${String(viewMonth + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
      day: d,
      inMonth: true,
    });
  }
  let nextDay = 1;
  while (cells.length < 42) {
    const nm = viewMonth === 11 ? 1 : viewMonth + 2;
    const ny = viewMonth === 11 ? viewYear + 1 : viewYear;
    cells.push({
      iso: `${String(ny).padStart(4, "0")}-${String(nm).padStart(2, "0")}-${String(nextDay).padStart(2, "0")}`,
      day: nextDay,
      inMonth: false,
    });
    nextDay++;
  }

  const todayIso = dhakaTodayIso();
  const monthNames = lang === "bn" ? MONTHS_BN : MONTHS_EN;
  const dayNames = lang === "bn" ? DAYS_BN : DAYS_EN;
  const years = Array.from({ length: 21 }, (_, idx) => new Date().getFullYear() - 5 + idx);

  return (
    <div ref={wrapRef} style={{ position: "relative", display: "flex", alignItems: "center", width: "100%" }}>
      {name && <input type="hidden" name={name} value={iso} />}
      <input
        type="text"
        inputMode="numeric"
        required={required}
        value={text}
        placeholder={placeholder}
        className={className}
        style={{ width: "100%", paddingRight: 34, ...style }}
        onChange={(e) => handleTextChange(e.target.value)}
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label={lang === "bn" ? "তারিখ নির্বাচন" : "Pick date"}
        onClick={openCalendar}
        style={{
          position: "absolute",
          right: 6,
          background: "none",
          border: 0,
          cursor: "pointer",
          padding: "2px 4px",
          fontSize: 15,
          lineHeight: 1,
          color: "var(--muted)",
        }}
      >
        <Icon name="expiry" size={15} />
      </button>

      {open && (
        <div
          ref={popRef}
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "fixed",
            top: pos.top,
            left: pos.left,
            width: 286,
            zIndex: 9999,
            background: "var(--surface)",
            color: "var(--fg)",
            border: "1px solid var(--line)",
            borderRadius: 12,
            boxShadow: "0 14px 36px rgba(0, 0, 0, 0.22)",
            padding: 12,
            display: "grid",
            gap: 8,
          }}
        >
          {/* Header: Month/Year selects + Prev/Next */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
            <button type="button" className="sc-btn" style={{ padding: "3px 8px", minHeight: 28 }} onClick={() => shiftMonth(-1)} aria-label={t(lang, "lg_prevMonth")}>
              ‹
            </button>
            <div style={{ display: "flex", gap: 4, flex: 1, justifyContent: "center" }}>
              <select
                value={viewMonth}
                onChange={(e) => setViewMonth(Number(e.target.value))}
                style={{ fontSize: 12.5, padding: "3px 6px", minHeight: 28, width: "auto" }}
              >
                {monthNames.map((mName, idx) => (
                  <option key={mName} value={idx}>{mName}</option>
                ))}
              </select>
              <select
                value={viewYear}
                onChange={(e) => setViewYear(Number(e.target.value))}
                style={{ fontSize: 12.5, padding: "3px 6px", minHeight: 28, width: "auto" }}
              >
                {years.map((y) => (
                  <option key={y} value={y}>{formatNum(y, lang)}</option>
                ))}
              </select>
            </div>
            <button type="button" className="sc-btn" style={{ padding: "3px 8px", minHeight: 28 }} onClick={() => shiftMonth(1)} aria-label={t(lang, "lg_nextMonth")}>
              ›
            </button>
          </div>

          {/* Weekday Headers */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 2, textAlign: "center", fontSize: 11, fontWeight: 600, color: "var(--muted)" }}>
            {dayNames.map((d) => <div key={d} style={{ padding: "2px 0" }}>{d}</div>)}
          </div>

          {/* 42-Day Grid */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 2 }}>
            {cells.map((cell) => {
              const isSelected = draftIso === cell.iso;
              const isToday = todayIso === cell.iso;
              return (
                <button
                  key={cell.iso}
                  type="button"
                  onClick={() => {
                    setDraftIso(cell.iso);
                    if (!cell.inMonth) {
                      setViewYear(Number(cell.iso.slice(0, 4)));
                      setViewMonth(Number(cell.iso.slice(5, 7)) - 1);
                    }
                  }}
                  style={{
                    border: isToday && !isSelected ? "1px solid var(--brand)" : "1px solid transparent",
                    borderRadius: 6,
                    padding: "5px 0",
                    fontSize: 12.5,
                    cursor: "pointer",
                    background: isSelected ? "var(--brand)" : "transparent",
                    color: isSelected ? "var(--surface)" : cell.inMonth ? "var(--fg)" : "var(--muted)",
                    fontWeight: isSelected || isToday ? 700 : 400,
                    opacity: cell.inMonth || isSelected ? 1 : 0.55,
                  }}
                >
                  {formatNum(cell.day, lang)}
                </button>
              );
            })}
          </div>

          {/* Footer: Clear, Today, Cancel, Apply (OK) */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, paddingTop: 6, borderTop: "1px solid var(--line)" }}>
            <div style={{ display: "flex", gap: 4 }}>
              <button type="button" className="sc-btn" style={{ fontSize: 11.5, padding: "4px 8px", minHeight: 28 }} onClick={() => commitDate("")}>
                {lang === "bn" ? "মুছুন" : "Clear"}
              </button>
              <button
                type="button"
                className="sc-btn"
                style={{ fontSize: 11.5, padding: "4px 8px", minHeight: 28 }}
                onClick={() => {
                  setDraftIso(todayIso);
                  setViewYear(Number(todayIso.slice(0, 4)));
                  setViewMonth(Number(todayIso.slice(5, 7)) - 1);
                }}
              >
                {lang === "bn" ? "আজ" : "Today"}
              </button>
            </div>
            <div style={{ display: "flex", gap: 4 }}>
              <button type="button" className="sc-btn" style={{ fontSize: 11.5, padding: "4px 8px", minHeight: 28 }} onClick={() => setOpen(false)}>
                {lang === "bn" ? "বাতিল" : "Cancel"}
              </button>
              <button
                type="button"
                className="sc-btn primary"
                style={{ fontSize: 11.5, padding: "4px 10px", minHeight: 28 }}
                onClick={() => commitDate(draftIso)}
              >
                {lang === "bn" ? "প্রয়োগ (OK)" : "Apply / OK"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

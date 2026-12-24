"use client";
import { useState } from "react";
import { formatNum } from "../lib/format";
import { t, type Lang } from "../lib/i18n";

const MONTH_NAMES_EN = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const MONTH_NAMES_BN = [
  "জানুয়ারি", "ফেব্রুয়ারি", "মার্চ", "এপ্রিল", "মে", "জুন",
  "জুলাই", "আগস্ট", "সেপ্টেম্বর", "অক্টোবর", "নভেম্বর", "ডিসেম্বর",
];
const WEEKDAYS_EN = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const WEEKDAYS_BN = ["র", "সো", "ম", "বু", "বৃ", "শু", "শ"];

interface CustomCalendarModalProps {
  initialDate: string; // YYYY-MM-DD
  lang: Lang;
  title?: string;
  onCancel: () => void;
  onConfirm: (isoDate: string) => void;
}

/**
 * Part 15.4: Custom month-view date picker modal.
 * Prev/Next month arrows, clicking a day selects it, ONLY Cancel & OK buttons at bottom.
 * NO Today button, NO Clear button. Never closes on backdrop click or Escape.
 */
export function CustomCalendarModal({
  initialDate,
  lang,
  title,
  onCancel,
  onConfirm,
}: CustomCalendarModalProps) {
  const initMatch = initialDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const initY = initMatch ? Number(initMatch[1]) : new Date().getFullYear();
  const initM = initMatch ? Number(initMatch[2]) - 1 : new Date().getMonth();

  const [viewYear, setViewYear] = useState(initY);
  const [viewMonth, setViewMonth] = useState(initM); // 0..11
  const [selected, setSelected] = useState(initialDate);

  const firstDow = new Date(Date.UTC(viewYear, viewMonth, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(viewYear, viewMonth + 1, 0)).getUTCDate();
  const cells: (number | null)[] = [
    ...Array.from({ length: firstDow }, () => null),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
  ];

  const prevMonth = () => {
    if (viewMonth === 0) {
      setViewYear((y) => y - 1);
      setViewMonth(11);
    } else {
      setViewMonth((m) => m - 1);
    }
  };

  const nextMonth = () => {
    if (viewMonth === 11) {
      setViewYear((y) => y + 1);
      setViewMonth(0);
    } else {
      setViewMonth((m) => m + 1);
    }
  };

  const months = lang === "bn" ? MONTH_NAMES_BN : MONTH_NAMES_EN;
  const weekdays = lang === "bn" ? WEEKDAYS_BN : WEEKDAYS_EN;

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: "min(340px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <h4 style={{ margin: 0 }}>{title ?? t(lang, "expireDate")}</h4>
          <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={onCancel} aria-label={t(lang, "closeBtn")}>
            ×
          </button>
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <button type="button" className="sc-btn" onClick={prevMonth} aria-label={t(lang, "lg_prevMonth")}>
            ‹
          </button>
          <strong>
            {months[viewMonth]} {formatNum(viewYear, lang)}
          </strong>
          <button type="button" className="sc-btn" onClick={nextMonth} aria-label={t(lang, "lg_nextMonth")}>
            ›
          </button>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 4, textAlign: "center", fontSize: 12, color: "var(--muted)", marginBottom: 6 }}>
          {weekdays.map((w) => (
            <div key={w} style={{ fontWeight: 700, padding: "4px 0" }}>{w}</div>
          ))}
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 4 }}>
          {cells.map((day, idx) => {
            if (!day) return <div key={`empty-${idx}`} />;
            const iso = `${viewYear}-${String(viewMonth + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
            const isSel = selected === iso;
            return (
              <button
                key={iso}
                type="button"
                className={`sc-btn ${isSel ? "primary" : ""}`}
                style={{
                  padding: "6px 0",
                  minHeight: 32,
                  fontWeight: isSel ? 700 : 500,
                }}
                onClick={() => setSelected(iso)}
              >
                {formatNum(day, lang)}
              </button>
            );
          })}
        </div>

        <div style={{ marginTop: 10, padding: "6px 10px", background: "var(--surface2)", borderRadius: 8, fontSize: 12.5, display: "flex", justifyContent: "space-between", color: "var(--muted)" }}>
          <span>{selected}</span>
          <span>{lang === "bn" ? "সকাল ১১:৫৯ (স্থির)" : "11:59 AM (fixed)"}</span>
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 14 }}>
          <button type="button" className="sc-btn" onClick={onCancel}>
            {t(lang, "cancel")}
          </button>
          <button type="button" className="sc-btn primary" onClick={() => onConfirm(selected)}>
            {t(lang, "okBtn")}
          </button>
        </div>
      </div>
    </div>
  );
}

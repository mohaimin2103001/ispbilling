"use client";
import { formatNum } from "../lib/format";
import type { Lang } from "../lib/i18n";

/** The browser's own month box follows the browser's language, not the software's. */
export function monthName(month: string, lang: Lang): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return formatNum(new Intl.DateTimeFormat(lang === "bn" ? "bn-BD-u-nu-latn" : "en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, 1))), lang);
}

export const thisMonth = () => new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 7);

export function MonthSelect({ value, onChange, lang, months = 36, label }: { value: string; onChange: (v: string) => void; lang: Lang; months?: number; label: string }) {
  const [y, m] = thisMonth().split("-").map(Number) as [number, number];
  const list = Array.from({ length: months }, (_, i) => new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7));
  if (!list.includes(value)) list.push(value);
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      {list.map((x) => <option key={x} value={x}>{monthName(x, lang)}</option>)}
    </select>
  );
}

export type PeriodKind = "quarter" | "month" | "all";
export interface Period {
  key: string;
  /** Last day, YYYY-MM-DD */
  to: string;
  label: string;
}

const pad = (n: number) => String(n).padStart(2, "0");
/** Today in Bangladesh. */
const dhakaToday = () => new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10);

/** The last 8 quarters or 12 months, newest first. */
export function reportPeriods(kind: PeriodKind, lang: "bn" | "en", today = dhakaToday()): Period[] {
  if (kind === "all") return [];
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7)) - 1;
  const locale = lang === "bn" ? "bn-BD" : "en-GB";
  const name = (m: number, style: "short" | "long") => new Intl.DateTimeFormat(locale, { month: style, timeZone: "UTC" }).format(new Date(Date.UTC(2026, m, 1)));
  const num = (n: number) => new Intl.NumberFormat(locale, { useGrouping: false }).format(n);
  const lastDay = (y: number, m: number) => `${y}-${pad(m + 1)}-${pad(new Date(Date.UTC(y, m + 1, 0)).getUTCDate())}`;
  if (kind === "month") {
    return Array.from({ length: 12 }, (_, i) => {
      const d = new Date(Date.UTC(year, month - i, 1));
      const y = d.getUTCFullYear(), m = d.getUTCMonth();
      return { key: `${y}-${pad(m + 1)}`, to: lastDay(y, m), label: `${name(m, "long")} ${num(y)}` };
    });
  }
  return Array.from({ length: 8 }, (_, i) => {
    const at = year * 4 + Math.floor(month / 3) - i;
    const y = Math.floor(at / 4), q = at % 4;
    return { key: `${y}-Q${q + 1}`, to: lastDay(y, q * 3 + 2), label: `Q${num(q + 1)} ${num(y)} (${name(q * 3, "short")}–${name(q * 3 + 2, "short")})` };
  });
}

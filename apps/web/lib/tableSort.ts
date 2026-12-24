/** Turns the text a table cell shows (English or বাংলা) into something that sorts the way a person expects. */
export interface SortValue {
  n: number | null;
  s: string;
}
export type SortDir = "asc" | "desc";

const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
const MONTHS = [
  ["jan", "জানু"], ["feb", "ফেব্রু"], ["mar", "মার্চ"], ["apr", "এপ্রি"], ["may", "মে"], ["jun", "জুন"],
  ["jul", "জুলা"], ["aug", "আগ"], ["sep", "সেপ্টে"], ["oct", "অক্টো"], ["nov", "নভে"], ["dec", "ডিসে"],
];
const UNIT: Record<string, number> = {
  b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4,
  bps: 1, kbps: 1e3, mbps: 1e6, gbps: 1e9,
};
const DURATION: Record<string, number> = {
  s: 1, sec: 1, "সে.": 1, "সেকেন্ড": 1, "সেকেণ্ড": 1,
  m: 60, min: 60, "মি.": 60, "মিনিট": 60,
  h: 3600, hr: 3600, "ঘণ্টা": 3600, "ঘন্টা": 3600,
  d: 86400, "দিন": 86400,
};

export const latinDigits = (text: string) => text.replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));

export function sortValue(raw: string): SortValue | null {
  const s = latinDigits(raw).replace(/\s+/g, " ").trim();
  if (!s || s === "—" || s === "-" || s === "–") return null;

  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (iso) return { n: Date.UTC(+iso[1]!, +iso[2]! - 1, +iso[3]!, +(iso[4] ?? 0), +(iso[5] ?? 0)), s };
  const named = s.match(/^(\d{1,2}) (\S+?) (\d{4})(?:,? (\d{1,2}):(\d{2})(?: (AM|PM))?)?/i);
  if (named) {
    const word = named[2]!.toLowerCase();
    const month = MONTHS.findIndex((names) => names.some((x) => word.startsWith(x)));
    const hour = named[6] ? (+named[4]! % 12) + (named[6].toUpperCase() === "PM" ? 12 : 0) : +(named[4] ?? 0);
    if (month >= 0) return { n: Date.UTC(+named[3]!, month, +named[1]!, hour, +(named[5] ?? 0)), s };
  }

  const time = s.match(/^(\d{1,2}):(\d{2}) (AM|PM)$/i);
  if (time) return { n: ((+time[1]! % 12) + (time[3]!.toUpperCase() === "PM" ? 12 : 0)) * 60 + +time[2]!, s };

  const plain = s.replace(/[৳,]/g, "").replace(/^([-−+]?) +/, "$1").replace(/^−/, "-");
  const parts = [...plain.matchAll(/(\d+) ?([^\d\s]+)/g)];
  if (parts.length > 0 && parts.map((p) => p[0]).join(" ") === plain && parts.every((p) => p[2]! in DURATION)) {
    return { n: parts.reduce((sum, p) => sum + Number(p[1]) * DURATION[p[2]!]!, 0), s };
  }
  const num = plain.match(/^[-+]?\d+(?:\.\d+)?(?=$|[\s/%°()])/);
  if (num) {
    const unit = plain.slice(num[0].length).trim().split(/[\s/]/)[0]!.toLowerCase();
    return { n: Number(num[0]) * (Object.hasOwn(UNIT, unit) ? UNIT[unit]! : 1), s };
  }
  return { n: null, s };
}

const collator = new Intl.Collator(["en", "bn"], { numeric: true, sensitivity: "base" });

/** Empty values stay last in both directions; numbers come before words. */
export function compareSort(a: SortValue | null, b: SortValue | null, dir: SortDir): number {
  if (!a || !b) return a ? -1 : b ? 1 : 0;
  const way = dir === "asc" ? 1 : -1;
  if (a.n !== null && b.n !== null) return (a.n - b.n || collator.compare(a.s, b.s)) * way;
  if (a.n !== null || b.n !== null) return (a.n !== null ? -1 : 1) * way;
  return collator.compare(a.s, b.s) * way;
}

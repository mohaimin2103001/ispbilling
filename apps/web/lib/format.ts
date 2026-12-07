import { formatBDT } from "@isp/domain";
import type { Lang } from "./i18n";

const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_BN = ["জানু", "ফেব্রু", "মার্চ", "এপ্রি", "মে", "জুন", "জুলা", "আগ", "সেপ্টে", "অক্টো", "নভে", "ডিসে"];
const BN_DIGITS = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];

export function toBanglaDigits(input: string | number): string {
  return String(input).replace(/\d/g, (d) => BN_DIGITS[Number(d)] ?? d);
}

export function formatMoney(paisa: number | string, lang: Lang = "en"): string {
  const s = formatBDT(Number(paisa || 0));
  return lang === "bn" ? toBanglaDigits(s) : s;
}

export function formatNum(n: number | string, lang: Lang = "en"): string {
  return lang === "bn" ? toBanglaDigits(n) : String(n);
}

/** Format YYYY-MM-DD or ISO timestamp as "10 Dec 2026" (or Bangla equivalent). */
export function formatDisplayDate(raw: string | null | undefined, lang: Lang = "en"): string {
  if (!raw) return "—";
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return raw;
  const year = m[1]!;
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  const mon = (lang === "bn" ? MONTHS_BN : MONTHS_EN)[monthIdx];
  if (!mon) return raw;
  const out = `${day} ${mon} ${year}`;
  return lang === "bn" ? toBanglaDigits(out) : out;
}

export function formatStatusLabel(status: string, lang: Lang = "en"): string {
  const en: Record<string, string> = {
    blocked: "Locked",
    active: "Active",
    due: "Due",
    expired: "Expired",
    inactive: "Inactive",
    disabled: "Disabled",
    left: "Left",
    online: "Online",
    offline: "Offline",
    connected: "Connected",
    unknown: "Unknown",
    failed: "Failed",
    pending: "Pending",
    approved: "Approved",
    rejected: "Rejected",
    open: "Open",
    in_progress: "In Progress",
    resolved: "Resolved",
    closed: "Closed",
  };
  const bn: Record<string, string> = {
    blocked: "লকড",
    active: "সক্রিয়",
    due: "বকেয়া",
    expired: "মেয়াদোত্তীর্ণ",
    inactive: "নিষ্ক্রিয়",
    disabled: "বন্ধ",
    left: "ছেড়ে গেছে",
    online: "অনলাইন",
    offline: "অফলাইন",
    connected: "সংযুক্ত",
    unknown: "অজানা",
    failed: "ব্যর্থ",
    pending: "অপেক্ষমাণ",
    approved: "অনুমোদিত",
    rejected: "প্রত্যাখ্যাত",
    open: "খোলা",
    in_progress: "চলমান",
    resolved: "সমাধান",
    closed: "বন্ধ",
  };
  const map = lang === "bn" ? bn : en;
  return map[status] ?? status;
}

import { formatBDT } from "@isp/domain";
import type { Lang } from "./i18n";

const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_BN = ["জানু", "ফেব্রু", "মার্চ", "এপ্রি", "মে", "জুন", "জুলা", "আগ", "সেপ্টে", "অক্টো", "নভে", "ডিসে"];
const BN_DIGITS = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];

export function toBanglaDigits(input: string | number): string {
  return String(input).replace(/\d/g, (d) => BN_DIGITS[Number(d)] ?? d);
}

export function formatMoney(paisa: number | string, lang: Lang = "en", opts?: { decimals?: boolean }): string {
  const s = formatBDT(Number(paisa || 0), opts);
  return lang === "bn" ? toBanglaDigits(s) : s;
}

export function formatNum(n: number | string, lang: Lang = "en"): string {
  return lang === "bn" ? toBanglaDigits(n) : String(n);
}

export function formatPercent(n: number | string, lang: Lang = "en"): string {
  return `${formatNum(n, lang)}%`;
}

/** Format YYYY-MM-DD or ISO timestamp as "10 Dec 2026" (or Bangla equivalent). */
export function formatDisplayDate(raw: string | null | undefined, lang: Lang = "en"): string {
  if (!raw) return "—";
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return lang === "bn" ? toBanglaDigits(raw) : raw;
  const year = m[1]!;
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  const mon = (lang === "bn" ? MONTHS_BN : MONTHS_EN)[monthIdx];
  if (!mon) return lang === "bn" ? toBanglaDigits(raw) : raw;
  const out = `${day} ${mon} ${year}`;
  return lang === "bn" ? toBanglaDigits(out) : out;
}

/** Format ISO timestamp in Asia/Dhaka using consistent language digits & month names. */
export function formatDateTime(raw: string | Date | null | undefined, lang: Lang = "en"): string {
  if (!raw) return "—";
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) return "—";
  const dhaka = new Date(d.getTime() + 6 * 3_600_000);
  const year = dhaka.getUTCFullYear();
  const mon = (lang === "bn" ? MONTHS_BN : MONTHS_EN)[dhaka.getUTCMonth()] ?? "";
  const day = dhaka.getUTCDate();
  const hh = String(dhaka.getUTCHours()).padStart(2, "0");
  const mm = String(dhaka.getUTCMinutes()).padStart(2, "0");
  const out = `${day} ${mon} ${year}, ${hh}:${mm}`;
  return lang === "bn" ? toBanglaDigits(out) : out;
}

export function formatTime(raw: string | Date | null | undefined, lang: Lang = "en"): string {
  if (!raw) return "—";
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) return "—";
  const dhaka = new Date(d.getTime() + 6 * 3_600_000);
  const hh = String(dhaka.getUTCHours()).padStart(2, "0");
  const mm = String(dhaka.getUTCMinutes()).padStart(2, "0");
  const out = `${hh}:${mm}`;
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
    paid: "Paid",
    unpaid: "Unpaid",
    partial: "Partial",
    done: "Done",
    never: "Never",
    idle: "Idle",
    matched: "Matched",
    unmatched: "Unmatched",
    suspicious: "Suspicious",
    acknowledged: "Acknowledged",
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
    paid: "পরিশোধিত",
    unpaid: "অপরিশোধিত",
    partial: "আংশিক",
    done: "সম্পন্ন",
    never: "কখনো নয়",
    idle: "নিষ্ক্রিয়",
    matched: "মিলেছে",
    unmatched: "অমিল",
    suspicious: "সন্দেহজনক",
    acknowledged: "স্বীকৃত",
  };
  const map = lang === "bn" ? bn : en;
  return map[status] ?? status;
}

export function formatPriorityLabel(priority: string, lang: Lang = "en"): string {
  const en: Record<string, string> = { low: "Low", medium: "Medium", high: "High", urgent: "Urgent", critical: "Critical", warning: "Warning", info: "Info" };
  const bn: Record<string, string> = { low: "কম", medium: "মাঝারি", high: "উচ্চ", urgent: "জরুরি", critical: "গুরুতর", warning: "সতর্কতা", info: "তথ্য" };
  return (lang === "bn" ? bn : en)[priority] ?? priority;
}

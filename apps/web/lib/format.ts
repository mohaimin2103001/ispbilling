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

export function isValidTimestamp(raw: string | Date | null | undefined): Date | null {
  if (!raw) return null;
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime()) || d.getTime() <= 0 || d.getUTCFullYear() < 1980) return null;
  return d;
}

/** 15:37 → "3:37 PM": the whole app shows a 12-hour clock. */
const clock = (hours: number, minutes: number) => `${hours % 12 || 12}:${String(minutes).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;

/** Format ISO timestamp in Asia/Dhaka using consistent language digits & month names. */
export function formatDateTime(raw: string | Date | null | undefined, lang: Lang = "en"): string {
  const d = isValidTimestamp(raw);
  if (!d) return "—";
  const dhaka = new Date(d.getTime() + 6 * 3_600_000);
  const year = dhaka.getUTCFullYear();
  const mon = (lang === "bn" ? MONTHS_BN : MONTHS_EN)[dhaka.getUTCMonth()] ?? "";
  const day = dhaka.getUTCDate();
  const out = `${day} ${mon} ${year}, ${clock(dhaka.getUTCHours(), dhaka.getUTCMinutes())}`;
  return lang === "bn" ? toBanglaDigits(out) : out;
}

/** A timestamp, or a plain "15:30" from a schedule. */
export function formatTime(raw: string | Date | null | undefined, lang: Lang = "en"): string {
  const slot = typeof raw === "string" && raw.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (slot) return formatNum(clock(Number(slot[1]), Number(slot[2])), lang);
  const d = isValidTimestamp(raw);
  if (!d) return "—";
  const dhaka = new Date(d.getTime() + 6 * 3_600_000);
  const out = clock(dhaka.getUTCHours(), dhaka.getUTCMinutes());
  return lang === "bn" ? toBanglaDigits(out) : out;
}

export function formatDurationSince(from: string | Date | null | undefined, lang: Lang = "en", now: Date = new Date()): string {
  const d = isValidTimestamp(from);
  if (!d) return "";
  const diffSec = Math.max(0, Math.floor((now.getTime() - d.getTime()) / 1000));
  const days = Math.floor(diffSec / 86400);
  const hrs = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (lang === "bn") {
    if (days > 0) return toBanglaDigits(`${days} দিন ${hrs} ঘণ্টা`);
    if (hrs > 0) return toBanglaDigits(`${hrs} ঘণ্টা ${mins} মি.`);
    return toBanglaDigits(`${Math.max(1, mins)} মিনিট`);
  }
  if (days > 0) return `${days}d ${hrs}h`;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${Math.max(1, mins)}m`;
}

/**
 * §14 Last Online 4-case honest formatter (epoch 0 / empty never yields a duration):
 * 1. Online now -> Online
 * 2. Was active, now offline -> Last Online: <dt> + Offline: <dur>
 * 3. Never online (new user) -> Last Online: never online + Created: <dt> (<ago>)
 * 4. Unknown (import/old data without valid seen/created timestamp) -> Last Online: unknown
 */
export function formatLastOnline(
  input: {
    isOnline?: boolean | null;
    lastSeenAt?: string | null;
    lastLogoutAt?: string | null;
    createdAt?: string | null;
  },
  lang: Lang = "en",
): { primary: string; secondary?: string } {
  if (input.isOnline) {
    return { primary: lang === "bn" ? "অনলাইন (সক্রিয়)" : "Online" };
  }
  const lastValid = isValidTimestamp(input.lastSeenAt) ?? isValidTimestamp(input.lastLogoutAt);
  if (input.isOnline === null) {
    const seen = lastValid ? formatDateTime(lastValid, lang) : null;
    return lang === "bn"
      ? { primary: "লাইভ তথ্য নেই", ...(seen ? { secondary: `সর্বশেষ দেখা: ${seen}` } : {}) }
      : { primary: "No live data", ...(seen ? { secondary: `Last seen: ${seen}` } : {}) };
  }
  if (lastValid) {
    const dt = formatDateTime(lastValid, lang);
    const dur = formatDurationSince(lastValid, lang);
    return lang === "bn"
      ? { primary: `সর্বশেষ অনলাইন: ${dt}`, secondary: `অফলাইন: ${dur}` }
      : { primary: `Last Online: ${dt}`, secondary: `Offline: ${dur}` };
  }
  const createdValid = isValidTimestamp(input.createdAt);
  if (createdValid) {
    const dt = formatDateTime(createdValid, lang);
    const ago = formatDurationSince(createdValid, lang);
    return lang === "bn"
      ? { primary: "সর্বশেষ অনলাইন: কখনো অনলাইন হয়নি", secondary: `তৈরি: ${dt} (${ago} আগে)` }
      : { primary: "Last Online: never online", secondary: `Created: ${dt} (${ago} ago)` };
  }
  return {
    primary: lang === "bn" ? "সর্বশেষ অনলাইন: অজানা" : "Last Online: unknown",
  };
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
    recovered: "Recovered",
    new: "New",
    good: "Good",
    issued: "Issued",
    damaged: "Damaged",
    scrapped: "Scrapped",
    medium: "Medium",
    risk: "Risk",
    on_the_way: "On the Way",
    arrived: "Arrived / Started",
    scheduled: "Scheduled",
    worker_finished: "Worker Finished",
    completed: "Completed",
    rescheduled: "Rescheduled",
    cancelled: "Cancelled",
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
    recovered: "পুনরুদ্ধার",
    new: "নতুন",
    good: "ভালো",
    issued: "ইস্যু করা",
    damaged: "ক্ষতিগ্রস্ত",
    scrapped: "বাতিল",
    medium: "মাঝারি",
    risk: "ঝুঁকিপূর্ণ",
    on_the_way: "পথে আছেন",
    arrived: "পৌঁছেছেন / শুরু",
    scheduled: "নির্ধারিত",
    worker_finished: "কর্মীর কাজ শেষ",
    completed: "সম্পন্ন",
    rescheduled: "পুনঃনির্ধারিত",
    cancelled: "বাতিল",
  };
  const map = lang === "bn" ? bn : en;
  return map[status] ?? status;
}

/** Why a Send Money payment was not credited automatically. */
export function formatHoldReason(key: string | null | undefined, lang: Lang = "en"): string {
  const en: Record<string, string> = { amount_over_3x_bill: "More than 3x the bill", no_reference: "No reference", no_candidate: "Wrong reference", ambiguous: "Reference fits several clients", client_blocked: "Client is locked" };
  const bn: Record<string, string> = { amount_over_3x_bill: "বিলের ৩ গুণের বেশি", no_reference: "রেফারেন্স নেই", no_candidate: "রেফারেন্স ভুল", ambiguous: "একাধিক ক্লায়েন্টের সাথে মেলে", client_blocked: "ক্লায়েন্ট লকড" };
  return key ? (lang === "bn" ? bn : en)[key] ?? "" : "";
}

export function formatPriorityLabel(priority: string, lang: Lang = "en"): string {
  const en: Record<string, string> = { low: "Low", medium: "Medium", high: "High", very_high: "Very High", urgent: "Urgent", critical: "Critical", warning: "Warning", info: "Info" };
  const bn: Record<string, string> = { low: "কম", medium: "মাঝারি", high: "উচ্চ", very_high: "অতি উচ্চ", urgent: "জরুরি", critical: "গুরুতর", warning: "সতর্কতা", info: "তথ্য" };
  return (lang === "bn" ? bn : en)[priority] ?? priority;
}

/** Single consistent binary GB conversion (1 KB = 1024 B, 1 MB = 1024^2 B, 1 GB = 1024^3 B). */
export function formatBytes(bytes: number | null | undefined, lang: Lang = "en"): string {
  const b = Number(bytes ?? 0);
  if (!Number.isFinite(b) || b <= 0) return `${formatNum(0, lang)} B`;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = b;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const num = i >= 3 ? Number(v.toFixed(2)) : v >= 10 || i === 0 ? Math.round(v) : Number(v.toFixed(1));
  return `${formatNum(num, lang)} ${units[i]}`;
}

export function formatRateBps(bps: number | null | undefined, lang: Lang = "en"): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps) || bps < 0) return "—";
  if (bps >= 1_000_000) return `${formatNum(Number((bps / 1_000_000).toFixed(2)), lang)} Mbps`;
  if (bps >= 1_000) return `${formatNum(Math.round(bps / 1_000), lang)} Kbps`;
  return `${formatNum(Math.round(bps), lang)} bps`;
}

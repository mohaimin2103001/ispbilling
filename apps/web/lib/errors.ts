import { ApiError } from "./api";
import { formatNum } from "./format";
import { t, tf, type DictKey, type Lang } from "./i18n";
import { SAAS } from "./i18n-saas";

/** What customers and staff meet most often. The server writes these in English only. */
const BN: [RegExp, string][] = [
  [/^Subscriber not found/i, "এই ইউজারনেমে কোনো সংযোগ পাওয়া যায়নি"],
  [/^More than one ISP/i, "একাধিক ISP-তে এই ইউজারনেম আছে। আপনার ISP-র দেওয়া লিংকটি খুলুন"],
  [/^Please sign in with your connection/i, "সংযোগের পাসওয়ার্ড দিয়ে আবার দেখুন"],
  [/^Enter the voucher code/i, "ভাউচার কোড দিন"],
  [/^Enter the TrxID/i, "পেমেন্ট মেসেজের TrxID দিন"],
  [/^Enter the number you sent/i, "যে নম্বর থেকে টাকা পাঠিয়েছেন সেটি দিন"],
  [/^Enter the amount/i, "কত টাকা পাঠিয়েছেন লিখুন"],
  [/^This voucher covers only part/i, "এই ভাউচারে পুরো বিল হয় না। অফিসে বাকি টাকার সঙ্গে ব্যবহার করুন"],
  [/^Nothing is due/i, "এই সংযোগে কোনো বকেয়া নেই। রিচার্জ বেছে নিন"],
  [/^This month is already paid/i, "এ মাসের বিল দেওয়া আছে। ভাউচারটি পরের মাসের জন্য রাখুন"],
  [/^Wrong connection password/i, "সংযোগের পাসওয়ার্ড ভুল"],
  [/^Portal tickets are turned off/i, "আপনার ISP এখানে টিকিট নেওয়া বন্ধ রেখেছে"],
  [/^This connection has no password/i, "এই সংযোগের পাসওয়ার্ড সেট করা নেই। সাপোর্টে কথা বলুন"],
  [/^Session (has expired|is not allowed|not found)/i, "সেশনটির মেয়াদ শেষ"],
  [/^Too many wrong passwords/i, "অনেকবার ভুল পাসওয়ার্ড দেওয়া হয়েছে। কিছুক্ষণ পরে চেষ্টা করুন"],
  [/^Account (permanently )?locked/i, "বারবার ভুল পাসওয়ার্ডের কারণে অ্যাকাউন্ট লক। মালিককে খুলে দিতে বলুন"],
  [/^invalid email or password/i, "ইমেইল বা পাসওয়ার্ড ভুল"],
  [/^Maximum 5 active devices/i, "একসঙ্গে ৫টির বেশি ডিভাইসে সাইন ইন করা যায় না। একটি থেকে সাইন আউট করুন"],
  [/^client not found/i, "ক্লায়েন্ট পাওয়া যায়নি"],
  [/pppoe ?username already/i, "এই PPPoE ইউজারনেম আগেই আছে। অন্য একটি দিন"],
  [/^(user )?email (or username )?already|already used by another/i, "এই ইমেইল বা ইউজারনেম আগেই ব্যবহার হয়েছে"],
  [/^client belongs to another branch/i, "এই ক্লায়েন্ট অন্য ব্রাঞ্চের। দেখতে হলে সব ব্রাঞ্চের পারমিশন লাগবে"],
  [/^missing permission|^forbidden/i, "এই কাজের পারমিশন আপনার নেই"],
  [/phone|mobile number/i, "মোবাইল নম্বর ঠিক নেই। 01 দিয়ে ১১ সংখ্যার নম্বর দিন"],
  [/mac address/i, "MAC ঠিকানা ঠিক নেই বা আগেই আছে"],
  [/^package not found/i, "প্যাকেজ পাওয়া যায়নি"],
  [/cannot exceed monthly package price/i, "ডিসকাউন্ট প্যাকেজের দামের বেশি হতে পারে না"],
  [/already exists$/i, "একই নামের বা নম্বরের একটি আগেই আছে"],
  [/not found$/i, "এটি আর পাওয়া যাচ্ছে না। পাতাটি রিফ্রেশ করুন"],
];

/** Why a router or OLT could not be reached. These arrive as 502 but the fault is not on our side. */
const DEVICE: Record<string, DictKey> = {
  "Connection timed out": "alertReason_connection_timeout",
  "Wrong username or password": "alertReason_bad_credentials",
  "API port closed or API service disabled": "alertReason_api_disabled",
  "Host unreachable": "alertReason_host_unreachable",
};

/** A message in the reader's language; falls back to what the server wrote. */
export function errText(lang: Lang, e: unknown): string {
  if (e instanceof ApiError) {
    const key = `e_${e.code}`;
    if (e.code === "stock_short" && e.info) {
      const { item = "", unit = "pcs", have = 0, need = 0 } = e.info;
      return tf(lang, "e_stock_short", { item, unit: t(lang, `iv_u_${unit}` as DictKey), have: formatNum(have, lang), need: formatNum(need, lang) });
    }
    if (e.code && key in SAAS) return t(lang, key as DictKey);
    if (DEVICE[e.message]) return t(lang, DEVICE[e.message]!);
    const bn = lang === "bn" && BN.find(([re]) => re.test(e.message));
    if (bn) return bn[1];
    if (e.status === 0) return t(lang, "e_offline");
    if (e.status === 429 && lang === "bn") return t(lang, "e_rate");
    if (e.status >= 500) return t(lang, "e_server");
    if (/^[\w.]+: (Invalid|Too (small|big)|expected)/.test(e.message)) return t(lang, "e_form");
    return tf(lang, "e_other", { m: e.message });
  }
  return e instanceof Error ? e.message : String(e);
}

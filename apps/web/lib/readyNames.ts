import type { Lang } from "./i18n";

/** Names the software itself filled in. What the merchant typed is never translated. */
const BN: Record<string, string> = {
  // ticket topics
  "Fiber": "ফাইবার", "Line": "লাইন", "ONU Power": "ONU-এর পাওয়ার", "Slow": "নেট ধীর", "Billing": "বিল", "New Connection": "নতুন সংযোগ",
  // asset categories
  "Router": "রাউটার", "Switch": "সুইচ", "PC/Laptop": "কম্পিউটার/ল্যাপটপ", "Furniture": "আসবাব", "Tools": "যন্ত্রপাতি", "Vehicle": "গাড়ি", "Other": "অন্যান্য",
  // extra services
  "Expire Page setup": "মেয়াদ শেষের পাতা সেটআপ", "Voice Call service": "ভয়েস কল সার্ভিস", "User Limit Pack (+100)": "আরও ১০০ ক্লায়েন্ট", "SMS Masking setup": "নিজের নামে SMS (মাস্কিং) সেটআপ",
  "Assisted Migration": "আগের সফটওয়্যার থেকে তথ্য এনে দেওয়া", "White-Label Branding": "নিজের ব্র্যান্ডে প্যানেল",
  // ticket checklists
  "Inspect drop fiber continuity": "ড্রপ ফাইবার ঠিক আছে কিনা দেখুন", "Check ONU optical RX power": "ONU-এর RX পাওয়ার দেখুন", "Verify splice and speed": "জোড়া ও স্পিড যাচাই করুন",
  "Inspect drop line": "ড্রপ লাইন দেখুন", "Check switch/ONU link LED": "সুইচ বা ONU-এর লিংক লাইট দেখুন", "Verify PPPoE reachability": "PPPoE সংযোগ হয় কিনা দেখুন",
  "Confirm adapter power": "অ্যাডাপ্টারে কারেন্ট আছে কিনা দেখুন", "Verify PON light status": "PON লাইট দেখুন", "Reboot ONU": "ONU রিস্টার্ট করুন",
  "Check bandwidth utilization": "ব্যান্ডউইথ কত ব্যবহার হচ্ছে দেখুন", "Check RX power level": "RX পাওয়ার দেখুন", "Test router throughput": "রাউটারের স্পিড মাপুন",
  "Check invoice and payment history": "বিল ও পেমেন্টের ইতিহাস দেখুন", "Verify discount/advance": "ডিসকাউন্ট ও অগ্রিম যাচাই করুন", "Confirm ledger with client": "ক্লায়েন্টের সাথে হিসাব মিলিয়ে নিন",
  "Site survey": "জায়গা দেখে আসুন", "Pull fiber cable": "ফাইবার কেবল টানুন", "Mount ONU & configure router": "ONU বসিয়ে রাউটার সেট করুন", "Create PPPoE secret": "PPPoE সিক্রেট বানান",
};
export const readyName = (name: string, lang: Lang) => (lang === "bn" ? BN[name] ?? name : name);

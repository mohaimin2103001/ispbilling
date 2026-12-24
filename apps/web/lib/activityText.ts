import type { Lang } from "./i18n";

type Two = readonly [bn: string, en: string];

/** What the record is about: the first part of the action. */
const NOUN: Record<string, Two> = {
  accounts: ["হিসাব", "Accounts"], alert: ["অ্যালার্ট", "Alert"], area_down: ["এলাকার লাইন বন্ধ", "Area down"], asset: ["অ্যাসেট", "Asset"],
  backup: ["ব্যাকআপ", "Backup"], billing: ["বিলিং", "Billing"], branch: ["ব্রাঞ্চ", "Branch"], client: ["ক্লায়েন্ট", "Client"], clients: ["ক্লায়েন্ট", "Clients"],
  command: ["রাউটারের কাজ", "Router job"], cti: ["কল সেন্টার", "Call center"], employee: ["কর্মচারী", "Employee"], expense: ["খরচ", "Expense"],
  expense_category: ["খরচের ক্যাটাগরি", "Expense category"], field_schedule: ["ফিল্ডের কাজ", "Field job"], hierarchy: ["এলাকা", "Places"],
  hotspot: ["হটস্পট", "Hotspot"], inventory: ["ইনভেন্টরি", "Inventory"], iplog: ["IP লগ", "IP log"], network: ["নেটওয়ার্ক", "Network"], olt: ["OLT", "OLT"],
  onu: ["ONU", "ONU"], package: ["প্যাকেজ", "Package"], payment: ["পেমেন্ট", "Payment"], payroll: ["বেতন", "Payroll"], portal: ["কাস্টমার অ্যাপ", "Customer app"],
  portal_claim: ["গ্রাহকের দেওয়া TrxID", "TrxID from a customer"], profile: ["প্রোফাইল", "Profile"], referral: ["রেফারেল", "Referral"],
  remote_router: ["গ্রাহকের রাউটার", "Customer's router"], reseller: ["রিসেলার", "Reseller"], reseller_csv: ["রিসেলারের CSV", "Reseller CSV"], role: ["পদবি", "Role"],
  router: ["MikroTik", "MikroTik"], session: ["সেশন", "Session"], settings: ["সেটিংস", "Settings"], sms: ["SMS", "SMS"], stock: ["স্টক", "Stock"], store: ["স্টোর", "Store"],
  subscription: ["আপনার প্ল্যান", "Your plan"], support: ["AutoNovaQ সাপোর্ট", "AutoNovaQ support"], tenant: ["আপনার অ্যাকাউন্ট", "Your account"], ticket: ["টিকেট", "Ticket"],
  ticket_topic: ["টিকেটের বিষয়", "Ticket topic"], trash: ["ট্র্যাশ", "Trash"], user: ["লগইন", "Sign-in"], vouchers: ["কুপন", "Coupon"], webhook: ["ওয়েবহুক", "Webhook"],
};

/** What was done: the rest of the action. */
const VERB: Record<string, Two> = {
  created: ["যোগ হয়েছে", "added"], updated: ["বদলানো হয়েছে", "changed"], edited: ["বদলানো হয়েছে", "changed"], deleted: ["মোছা হয়েছে", "deleted"], restored: ["ফেরত আনা হয়েছে", "restored"],
  trashed: ["ট্র্যাশে গেছে", "moved to trash"], purged: ["চিরতরে মোছা হয়েছে", "deleted for good"], approved: ["অনুমোদন হয়েছে", "approved"], rejected: ["বাতিল হয়েছে", "rejected"],
  tested: ["পরীক্ষা করা হয়েছে", "tested"], paid: ["টাকা দেওয়া হয়েছে", "paid"], saved: ["সেভ হয়েছে", "saved"], failed: ["ব্যর্থ", "failed"], acknowledged: ["দেখা হয়েছে", "seen"], opened: ["শুরু", "started"],
  recovered: ["ঠিক হয়েছে", "recovered"], synced: ["সিঙ্ক হয়েছে", "synced"], sync_failed: ["সিঙ্ক হয়নি", "sync failed"], deactivated: ["বন্ধ করা হয়েছে", "turned off"], reactivated: ["আবার চালু হয়েছে", "turned on again"],
  suspended: ["বন্ধ করা হয়েছে", "suspended"], linked: ["ক্লায়েন্টের সাথে যুক্ত", "linked to a client"], unlinked: ["ক্লায়েন্ট থেকে আলাদা", "unlinked from the client"], closed: ["বন্ধ হয়েছে", "closed"],
  archived: ["আর্কাইভ হয়েছে", "archived"], moved: ["সরানো হয়েছে", "moved"], disposed: ["বাতিল করা হয়েছে", "disposed"], maintenance: ["মেরামত", "maintenance"], imported: ["ইম্পোর্ট হয়েছে", "imported"], expired: ["মেয়াদ শেষ", "expired"],

  bank_in: ["ব্যাংকে জমা", "put in bank"], bank_out: ["ব্যাংক থেকে তোলা", "taken from bank"], bank_deposit: ["ব্যাংকে জমা", "put in bank"], bank_withdraw: ["ব্যাংক থেকে তোলা", "taken from bank"],
  bank_created: ["ব্যাংক যোগ হয়েছে", "bank added"], bank_updated: ["ব্যাংক বদলানো হয়েছে", "bank changed"], bank_expense_recorded: ["ব্যাংক থেকে খরচ", "expense paid from bank"],
  cash_income: ["আয় লেখা হয়েছে", "income written down"], cash_owner_in: ["মালিক টাকা দিয়েছেন", "owner put in cash"], cash_owner_out: ["মালিক টাকা নিয়েছেন", "owner took cash"], cash_deposit: ["নগদ ব্যাংকে রাখা", "cash put in bank"], cash_withdraw: ["ব্যাংক থেকে নগদ তোলা", "cash taken from bank"],
  deposit_approved: ["কর্মচারীর জমা অনুমোদন", "staff deposit approved"], deposit_rejected: ["কর্মচারীর জমা বাতিল", "staff deposit rejected"], entry_deleted: ["লেনদেন মোছা হয়েছে", "entry deleted"], fund_transferred: ["টাকা সরানো হয়েছে", "money moved"],
  give_cash: ["কর্মচারীকে নগদ দেওয়া", "cash given to staff"], income_recorded: ["আয় লেখা হয়েছে", "income written down"],
  categories_added: ["ক্যাটাগরি যোগ হয়েছে", "categories added"], category_added: ["ক্যাটাগরি যোগ হয়েছে", "category added"], category_deleted: ["ক্যাটাগরি মোছা হয়েছে", "category deleted"], category_edited: ["ক্যাটাগরি বদলানো হয়েছে", "category changed"], renamed: ["নাম বদলানো হয়েছে", "renamed"],
  auto_expire_1159: ["রাতের মেয়াদ শেষের হিসাব", "nightly expiry check"], discount: ["ডিসকাউন্ট", "discount"], run: ["বিল তৈরির কাজ চলেছে", "bill run"], exited_to_all: ["সব ব্রাঞ্চে ফেরা", "back to all branches"], switched: ["ব্রাঞ্চে ঢোকা", "opened a branch"],

  created_full: ["নতুন যোগ (৩ ধাপ)", "added (3 steps)"], created_less_info: ["নতুন যোগ (অল্প তথ্য)", "added (short form)"], blocked: ["ব্লক", "blocked"], unblocked: ["আনব্লক", "unblocked"], locked: ["লক", "locked"], unlocked: ["আনলক", "unlocked"],
  cycle_changed: ["বিলের দিন বদল", "bill day changed"], document_uploaded: ["কাগজপত্র আপলোড", "document uploaded"], due_run: ["বকেয়া নিয়ে লাইন চালু", "line kept on with due"], extend_expire: ["মেয়াদ বাড়ানো", "expiry extended"], made_inactive: ["নিষ্ক্রিয় করা", "made inactive"],
  mikrotik_resync: ["MikroTik-এ আবার পাঠানো", "sent to MikroTik again"], money_adjusted: ["টাকার হিসাব ঠিক করা", "balance corrected"], note_added: ["নোট যোগ", "note added"], package_changed: ["প্যাকেজ বদল", "package changed"], "password.revealed": ["পাসওয়ার্ড দেখা", "password seen"],
  pppoe_password_changed: ["PPPoE পাসওয়ার্ড বদল", "PPPoE password changed"], promise_date: ["টাকা দেওয়ার কথা", "promise to pay"], session_cleared: ["সেশন ক্লিয়ার", "session cleared"], transferred: ["ট্রান্সফার", "transferred"], line_enabled: ["লাইন চালু", "line on"], line_disabled: ["লাইন বন্ধ", "line off"],
  mac_bound: ["MAC বাঁধা হয়েছে", "MAC bound"], mac_unbound: ["MAC খোলা হয়েছে", "MAC released"], bulk_data_update: ["একসাথে তথ্য বদল", "details changed in bulk"], bulk_csv_new: ["CSV দিয়ে যোগ", "added from CSV"], bulk_csv_edit: ["CSV দিয়ে বদল", "changed from CSV"],
  bulk_expire_update: ["একসাথে মেয়াদ বদল", "expiry changed in bulk"], bulk_package_change: ["একসাথে প্যাকেজ বদল", "package changed in bulk"], bulk_line_disable: ["একসাথে লাইন বন্ধ", "lines off in bulk"], bulk_line_enable: ["একসাথে লাইন চালু", "lines on in bulk"],
  bulk_make_inactive: ["একসাথে নিষ্ক্রিয়", "made inactive in bulk"], bulk_sms: ["একসাথে SMS", "SMS in bulk"], bulk_trash: ["একসাথে ট্র্যাশে", "moved to trash in bulk"], bulk_connection_date: ["একসাথে সংযোগের তারিখ", "connection date in bulk"],

  call_originated: ["কল করা হয়েছে", "call made"], call_ringing: ["কল আসছে", "call ringing"], call_answered: ["কল ধরা হয়েছে", "call answered"], call_ended: ["কল শেষ", "call ended"],  call_busy: ["কল ব্যস্ত", "call busy"], call_no_answer: ["কল ধরেনি", "no answer"], call_completed: ["কল শেষ", "call finished"], call_failed: ["কল হয়নি", "call failed"],
  invoice: ["বিল লেখা", "bill added"], payment: ["টাকা জমা", "payment added"], on_the_way: ["পথে আছেন", "on the way"], arrived: ["পৌঁছেছেন", "arrived"], worker_finished: ["কর্মী কাজ শেষ করেছেন", "worker finished"], rescheduled: ["নতুন দিন ঠিক", "moved to another day"],
  call_missed: ["কল ধরা হয়নি", "call missed"],
  extension_deleted: ["এক্সটেনশন মোছা", "extension deleted"], hook_made: ["কলের ঠিকানা বানানো", "call notice address made"], pbx_deleted: ["PBX মোছা", "PBX deleted"], pbx_saved: ["PBX সেভ", "PBX saved"],
  branches_updated: ["ব্রাঞ্চ বদল", "branches changed"], deposit_notified: ["জমা দিতে বলা হয়েছে", "asked to hand in cash"], login_unlocked: ["লগইনের লক খোলা", "sign-in unlocked"], permissions_updated: ["পারমিশন বদল", "permissions changed"],
  area_created: ["এরিয়া যোগ", "area added"], area_updated: ["এরিয়া বদল", "area changed"], area_moved: ["এরিয়া সরানো", "area moved"], area_deleted: ["এরিয়া মোছা", "area deleted"], branch_created: ["ব্রাঞ্চ যোগ", "branch added"],
  pop_created: ["POP যোগ", "POP added"], pop_updated: ["POP বদল", "POP changed"], pop_moved: ["POP সরানো", "POP moved"], pop_deleted: ["POP মোছা", "POP deleted"], zone_created: ["জোন যোগ", "zone added"], zone_updated: ["জোন বদল", "zone changed"], zone_moved: ["জোন সরানো", "zone moved"], zone_deleted: ["জোন মোছা", "zone deleted"],
  "active.kicked": ["অনলাইন থেকে বের করা", "user disconnected"], "client.created": ["মাসিক ক্লায়েন্ট যোগ", "monthly client added"], "client.updated": ["মাসিক ক্লায়েন্ট বদল", "monthly client changed"], "client.expired": ["মাসিক ক্লায়েন্টের মেয়াদ শেষ", "monthly client expired"],
  "client.password_seen": ["ক্লায়েন্টের পাসওয়ার্ড দেখা", "client password seen"], "client.trashed": ["ক্লায়েন্ট ট্র্যাশে", "client moved to trash"], "client.restored": ["ক্লায়েন্ট ফেরত", "client restored"], "client.paid": ["ক্লায়েন্ট টাকা দিয়েছেন", "client paid"],
  "package.created": ["প্যাকেজ যোগ", "package added"], "package.updated": ["প্যাকেজ বদল", "package changed"], "package.deleted": ["প্যাকেজ মোছা", "package deleted"], "vouchers.created": ["ভাউচার তৈরি", "vouchers made"], "vouchers.printed": ["ভাউচার প্রিন্ট", "vouchers printed"],
  "vouchers.enabled": ["ভাউচার চালু", "vouchers on"], "vouchers.disabled": ["ভাউচার বন্ধ", "vouchers off"], "vouchers.sold": ["ভাউচার বিক্রি", "vouchers sold"],
  device_registered: ["ডিভাইস যোগ", "device added"], device_updated: ["ডিভাইস বদল", "device changed"], item_added: ["মাল যোগ", "item added"], item_deleted: ["মাল মোছা", "item deleted"], item_edited: ["মাল বদল", "item changed"], ready_list_added: ["তৈরি তালিকা থেকে যোগ", "added from the ready list"],
  sale_cancelled: ["বিক্রি বাতিল", "sale cancelled"], sold: ["মাল বিক্রি", "item sold"], tj_box_created: ["TJ বক্স যোগ", "TJ box added"], tj_splitter_added: ["স্প্লিটার যোগ", "splitter added"],
  reverse_search: ["IP দিয়ে খোঁজা", "searched by IP"], connections_updated: ["সংযোগের পথ বদল", "connection path changed"], reboot: ["রিস্টার্ট", "restarted"], enable: ["চালু", "turned on"], disable: ["বন্ধ", "turned off"], reboot_failed: ["রিস্টার্ট হয়নি", "restart failed"], enable_failed: ["চালু হয়নি", "could not be turned on"], disable_failed: ["বন্ধ হয়নি", "could not be turned off"],
  mapped_router_profile: ["রাউটারের প্রোফাইলের সাথে মেলানো", "matched with a router profile"],

  advance_applied: ["অগ্রিম থেকে বিল", "bill paid from advance"], advance_auto_recharged: ["অগ্রিম থেকে রিচার্জ", "recharged from advance"], advance_deposited: ["অগ্রিম জমা", "advance added"], collected: ["টাকা তোলা", "collected"], due_collected: ["বকেয়া তোলা", "due collected"], posted: ["জমা হয়েছে", "recorded"],
  recharged: ["রিচার্জ", "recharged"], reference_edited: ["TrxID বদল", "TrxID changed"], refunded: ["টাকা ফেরত", "refunded"], replaced: ["অন্য এন্ট্রি দিয়ে বদল", "replaced"], second_recharge_to_advance: ["দ্বিতীয় রিচার্জ অগ্রিমে", "second recharge kept as advance"],
  suspicious_hold: ["সন্দেহজনক, আটকে রাখা", "held as suspicious"], suspicious_rejected: ["সন্দেহজনক, বাতিল", "rejected as suspicious"],
  package_change_approved: ["প্যাকেজ বদলের অনুরোধ অনুমোদন", "package change approved"], package_change_rejected: ["প্যাকেজ বদলের অনুরোধ বাতিল", "package change rejected"], package_change_requested: ["প্যাকেজ বদলের অনুরোধ", "package change asked"],
  matched: ["পেমেন্টের সাথে মিলেছে", "matched with a payment"], pending: ["মেলানো বাকি", "waiting"], submitted: ["জমা দিয়েছেন", "sent in"],
  email_changed: ["ইমেইল বদল", "email changed"], phone_changed: ["ফোন নম্বর বদল", "phone changed"], business_updated: ["ব্যবসার তথ্য বদল", "business details changed"], password_changed: ["পাসওয়ার্ড বদল", "password changed"], personal_updated: ["নিজের তথ্য বদল", "personal details changed"], bonus_credited: ["বোনাস যোগ", "bonus added"],
  allowed: ["গ্রাহক অনুমতি দিয়েছেন", "customer allowed it"], customer_stopped: ["গ্রাহক বন্ধ করেছেন", "customer stopped it"], denied: ["গ্রাহক না করেছেন", "customer said no"], ended: ["শেষ", "ended"], requested: ["অনুমতি চাওয়া", "permission asked"], verify_failed: ["পাসওয়ার্ড মেলেনি", "password did not match"],
  clients_transferred: ["ক্লায়েন্ট ট্রান্সফার", "clients transferred"], date_extended: ["তারিখ বাড়ানো", "date extended"], impersonated: ["রিসেলার হিসেবে ঢোকা", "opened as the reseller"], impersonate_ended: ["রিসেলার থেকে ফেরা", "back from the reseller"], panel_toggled: ["প্যানেল চালু বা বন্ধ", "panel turned on or off"], payment_collected: ["টাকা তোলা", "payment collected"], pro_rata_invoiced: ["দিনের হিসাবে বিল", "billed by days"],
  topup: ["টাকা যোগ", "money added"], deduct: ["টাকা কাটা", "money taken"], adjustment: ["হিসাব ঠিক করা", "balance corrected"],

  auto_heal_restore: ["নিজে থেকে ঠিক করা", "repaired by itself"], auto_heal_toggled: ["নিজে ঠিক করা চালু বা বন্ধ", "self-repair on or off"], bulk_push: ["একসাথে পাঠানো", "bulk push"], profile_created: ["প্রোফাইল বানানো", "profile made"], select_clients_imported: ["বেছে নেওয়া ক্লায়েন্ট আনা", "chosen clients imported"],
  selective_package_sync: ["বেছে নেওয়া প্যাকেজ আনা", "chosen packages imported"], sync_mac_live: ["MAC আনা", "MAC addresses read"], sync_mac_users: ["MAC ইউজার আনা", "MAC users read"], user_sync: ["ইউজার মেলানো", "users checked"], users_blacklisted: ["ইউজার ব্ল্যাক লিস্টে", "users put on the black list"],
  clear: ["ক্লিয়ার", "cleared"], disconnect: ["বিচ্ছিন্ন", "disconnected"],
  client_id_promise_updated: ["ক্লায়েন্ট আইডি ও সময়ের নিয়ম বদল", "client ID and promise rules changed"], extra_service_toggled: ["অতিরিক্ত সার্ভিস চালু বা বন্ধ", "extra service on or off"], gateway_deleted: ["গেটওয়ে মোছা", "gateway deleted"], gateway_updated: ["গেটওয়ে বদল", "gateway changed"], invoice_updated: ["বিলের কাগজ বদল", "invoice changed"],
  send_money_added: ["সেন্ড মানি নম্বর যোগ", "Send Money number added"], send_money_removed: ["সেন্ড মানি নম্বর মোছা", "Send Money number deleted"], send_money_updated: ["সেন্ড মানি নম্বর বদল", "Send Money number changed"], telegram_updated: ["Telegram বদল", "Telegram changed"], white_label_updated: ["নিজের ব্র্যান্ড বদল", "own branding changed"],
  bulk_queued: ["অনেককে পাঠানো", "sent to many"], gateway_added: ["গেটওয়ে যোগ", "gateway added"], gateway_changed: ["গেটওয়ে বদল", "gateway changed"], gateway_chosen: ["গেটওয়ে বেছে নেওয়া", "gateway chosen"], gateway_tested: ["গেটওয়ে পরীক্ষা", "gateway tested"], queued: ["পাঠানোর লাইনে", "queued"],
  template_added: ["টেমপ্লেট যোগ", "template added"], template_changed: ["টেমপ্লেট বদল", "template changed"], template_deleted: ["টেমপ্লেট মোছা", "template deleted"], voice_config_updated: ["ভয়েসের সেটিংস বদল", "voice settings changed"], voice_queued: ["ভয়েস কল লাইনে", "voice calls queued"], wallet_topped_up: ["SMS ব্যালেন্স রিচার্জ", "SMS balance recharged"],
  purchase: ["মাল কেনা", "bought"], issue: ["মাল দেওয়া", "given out"], return: ["মাল ফেরত", "returned"], sell: ["মাল বিক্রি", "sold"], adjust: ["গুনে ঠিক করা", "corrected after counting"], damage: ["নষ্ট", "damaged"], transfer: ["সরানো", "moved"],
  order_placed: ["গ্রাহকের অর্ডার", "order placed by a customer"], order_confirmed: ["অর্ডার নিশ্চিত", "order confirmed"], order_delivered: ["অর্ডার ডেলিভারি", "order delivered"], order_cancelled: ["অর্ডার বাতিল", "order cancelled"], product_added: ["পণ্য যোগ", "product added"], product_edited: ["পণ্য বদল", "product changed"], product_deleted: ["পণ্য মোছা", "product deleted"],

  changed_by_platform: ["AutoNovaQ বদলেছে", "changed by AutoNovaQ"], payment_approved: ["পেমেন্ট অনুমোদন", "payment approved"], payment_rejected: ["পেমেন্ট বাতিল", "payment rejected"], payment_sent: ["পেমেন্ট পাঠানো", "payment sent"], signed_in: ["আপনার প্যানেলে ঢুকেছে", "signed in to your panel"],
  assigned: ["দায়িত্ব দেওয়া", "assigned"], assigned_to_field: ["ফিল্ড টিমকে দেওয়া", "given to the field team"], client_created: ["ক্লায়েন্ট বানানো", "client made from it"], escalated: ["উপরে পাঠানো", "escalated"], repeat_client_alert: ["একই গ্রাহকের বারবার টিকেট", "same client again and again"], reopened: ["আবার খোলা", "opened again"], solved: ["সমাধান", "solved"], open: ["খোলা", "open"], in_progress: ["কাজ চলছে", "in progress"], scheduled: ["দিন ঠিক", "scheduled"], done: ["শেষ", "done"], completed: ["শেষ", "done"], cancelled: ["বাতিল", "cancelled"],
  password_reset: ["পাসওয়ার্ড নতুন করা", "password reset"], reset_link_created: ["পাসওয়ার্ডের লিংক বানানো", "password link made"], reset_link_created_by_platform: ["AutoNovaQ পাসওয়ার্ডের লিংক বানিয়েছে", "password link made by AutoNovaQ"], unlocked_by_platform: ["AutoNovaQ লক খুলেছে", "unlocked by AutoNovaQ"], enabled_by_platform: ["AutoNovaQ চালু করেছে", "turned on by AutoNovaQ"], disabled_by_platform: ["AutoNovaQ বন্ধ করেছে", "turned off by AutoNovaQ"],
  client_unlocked: ["গ্রাহকের লক খোলা", "client unlocked"], client_locked: ["ভুল কোডে গ্রাহক লক", "client locked after wrong codes"], redeem_failed: ["ভুল কোড", "wrong code"], issued: ["তৈরি", "made"], redeemed: ["ব্যবহার হয়েছে", "used"], secret_rotated: ["গোপন কী বদল", "secret key changed"],
};

/** "Client: line off" in the reader's language. An action nobody has named yet is shown as it was written. */
export function activityText(action: string, lang: Lang): string {
  const at = action.indexOf(".");
  const noun = NOUN[at < 0 ? action : action.slice(0, at)];
  const verb = at < 0 ? undefined : VERB[action.slice(at + 1)];
  const i = lang === "bn" ? 0 : 1;
  if (!noun || !verb) return noun ? noun[i] : action.replace(/[._]/g, " ");
  return `${noun[i]}: ${verb[i]}`;
}
export const knowsAction = (action: string) => {
  const at = action.indexOf(".");
  return at > 0 && action.slice(0, at) in NOUN && action.slice(at + 1) in VERB;
};

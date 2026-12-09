# PROJECT PROMPT — ISP Billing & Management Software (Full Specification, v2)

You are helping build a complete ISP billing and management software for the Bangladesh market. Read this whole document first — it is the single source of truth for the project. Everything below is already decided unless marked as undecided. When you help (writing code, specs, UI copy, database design, or advice), follow these decisions exactly; if something is not covered here, ask instead of inventing.

## 1. What the product is
- A SaaS billing + network management platform for local ISPs (Internet Service Providers).
- The software vendor (us) hosts it; each ISP (called a **Merchant**) gets its own isolated account/panel.
- It manages the ISP's end customers (subscribers), their internet packages, monthly bills, payments, MikroTik routers, OLT/ONU fibre network, resellers, employees, support tickets, SMS, inventory and accounts — in one panel.
- Competing products in this market are inconsistent and unreliable (sync failures, plain-text passwords, weak OLT support). Our edge: reliable MikroTik/OLT sync, strong OLT monitoring, honest accounting with a single source of truth.

## 2. Structure / hierarchy
- Vendor → Merchant (the ISP) → Branch → POP → Area → Sub-area (neighbourhood / পাড়া-মহল্লা).
- Branches are fully isolated: each branch has its own clients, resellers and accounts; the Merchant dashboard rolls up totals across branches.
- Reseller chain: Merchant → Reseller → Sub-Reseller → Retailer. A reseller can create sub-resellers and delegate only a subset of his own permissions.
- A global client search by the Merchant automatically shifts to the branch that client belongs to.

## 3. Build strategy (important)
- The 37 features below are the FULL long-term plan, NOT a one-shot build (building everything at once would take ~1 year).
- **Phase 1 ('Basic Billing') is built first**, tested with a real ISP, launched, then Phase 2 features are added gradually. Each feature row states its phase.
- Build order inside Phase 1: Dashboard → MikroTik Add + OLT Add → POP/Area structure → User Sync (pull users from MikroTik/OLT) → Client Management → Billing Reports → SMS → Employee & Reseller → Bandwidth Monitor → Inventory → Activity Log → Trash → Data Backup & Restore.
- Which ISP gets which feature is controlled from the Vendor Admin Panel (Feature 30) via per-ISP access switches.

## 4. Pricing model (already decided)
- Hybrid: **1–500 active clients = flat ৳1,500/month minimum.** Above 500, per-active-client sliding rate on the WHOLE base (rate slides down smoothly so the bill always grows with client count): ~510 clients ≈ ৳1,530; 1,000 ≈ ৳2,500; 3,000 ≈ ৳6,300; 5,000 ≈ ৳10,000; 10,000+ → ৳1/client.
- **7-day free trial** for new ISPs.
- Paid add-ons (charged separately): Fiber Cut Detection, POP Power Alert, IP Phone Integration; Expire Page setup is a fixed ৳1,000 one-time.
- Sales rule: quote ৳200–500 above the fixed price, settle at the fixed price, never go below it.

## 4A. Business model — how the business works
- **Model:** B2B SaaS. We (the vendor) build, host and maintain the software centrally; ISPs subscribe and use it through their own isolated panels. No per-ISP installation — one platform, many Merchants.
- **Target customers:** local ISPs in Bangladesh of every size — from ~100-subscriber neighbourhood ISPs up to large ISPs with 10,000+ subscribers and multiple branches/resellers.
- **How we earn (revenue streams):**
  1. **Monthly subscription** — the hybrid pricing in Section 4 (flat minimum up to 500 clients, then a sliding per-active-client rate). This is the core recurring revenue.
  2. **Free trial → paid conversion** — every new ISP starts with a 7-day free trial; the trial experience (reliable sync, clean UI) is what converts them.
  3. **SMS credit sales** — ISPs buy SMS balance from us inside the panel; we keep the margin.
  4. **Paid add-ons** — advanced modules (Fiber Cut Detection, POP Power Alert, IP Phone Integration) are charged separately on top of the subscription.
  5. **One-time fees** — e.g. Expire Page setup ৳1,000.
  6. **Enterprise licence (optional, rare)** — a large ISP may buy a source-code licence with use-and-modify rights only, with an initial client cap and paid support. **Ownership of the software and source code always stays with us.**
- **Sales motion:** quote slightly above the fixed price, settle at the fixed price, never go below it. The easiest sale is migration: ISPs switch from competitors whose sync fails and whose support is weak, so one-click migration (Section 7, Feature 23) and reliability are our main sales weapons.
- **Partner channel:** a sales partner may run a dedicated Branch of the platform and sell under it. The partner earns an agreed share of the subscription revenue from every client they bring in, for as long as those clients stay subscribed; if the partner leaves, the share continues only while their clients remain. All partner sales are accounted inside their own branch so the numbers are always separate and auditable.
- **Rollout:** launch with Phase 1 (core billing) and one pilot ISP, prove reliability, then release Phase 2 features gradually — each release is also a reason to upsell add-ons and win more migrations.
- **Support:** we provide software support to Merchants; Merchants support their own end customers. Hosting is our responsibility and is separate from any licence deal.

## 5. Core design decisions (do not change these)
- **Billing is the single source of truth.** Auto-Heal Sync: if a user exists in billing but is missing from the MikroTik, the software recreates them at the next sync with the same package, profile, IP and password. Users deleted to Trash are NOT auto-restored. Every auto-restore writes an Activity Log entry and raises an alert; merchants can switch Auto-Heal off per router.
- **Passwords are always encrypted, never stored or shown in plain text** — anywhere: panel, apps, lists, exports.
- **Billing type:** Phase 1 = Fixed Day billing per client (same date every month; paying late does not move the date). Date-to-Date billing is a Phase 2 per-client option.
- **Packages:** MikroTik enforces the real speed limit; the software only assigns the package. Each package also has a **Display Speed** field (e.g. real 10 Mbps, portal/app shows 15 Mbps).
- **Reseller billing is merchant-first PREPAID, not a recharge/balance system.** Resellers are invoiced in advance on their total active+expired clients, counted **pro-rata by active days** (this closes the snapshot-count loophole). A client's unpaid due is the reseller's own risk. Partial payments carry forward with reminders. Each level of the chain (Sub-Reseller → Reseller → Merchant) is invoiced on its own total.
- **Reseller limits (set per reseller by the merchant):** free lines 1–5; promise/expiry-date extension 0–5 days.
- **Webhook Payment System (Send-Money auto-activation):** incoming mobile payments are matched by (1) reference username, then (2) mobile number, then (3) amount. A match pays the bill and reactivates an expired line automatically; unmatched payments go to an Unmatched Payments list.
- **Migration key:** bulk import/migration is keyed on the PPPoE username.
- **OLT policy:** support many vendors (VSOL, BDCOM, C-Data, CoreLink, HSGQ...), but NO vendor goes live without testing on real hardware first. In practice: VSOL/C-Data/BDCOM connect via Telnet, CoreLink via SNMP.
- Granular per-item permissions for employees and resellers (view/create/edit/delete separately), including maXim-style List Access: without list access, a client can only be found by searching PPPoE name, address or phone.

## 6. UI — build it EXACTLY like this (same-to-same)
A working UI design already exists and is approved. Reproduce its layout, structure and behaviour; do not invent a different design.

### 6.1 Web panel (Merchant/Admin panel)
- **Theme:** emerald / deep-green. Dark-green left sidebar, white content area, green accent buttons and badges.
- **Left sidebar modules (Accordion — one open at a time, auto-opening the current page's group):** Dashboard, Billing & Collection (Total Collection, Due, Free Clients, VIP Clients, Advance Clients, Reseller Due, Employee Deposits, Unmatched Payments), Clients, Network (MikroTik, Packages, OLT, ONU, Network Diagram, Online/Offline, POP/Zone/Area, Bandwidth, Network Alerts, IP Log), Support Tickets, Expiry Calendar, Reseller (All Reseller), Employee, Accounts, Customer App, SMS, Inventory, Activity Log, Settings.
- **Top bar:** page title on the left; on the right a **quick-shortcut bar** with one-tap actions: **Add Client, New Ticket, Collect Bill, Send SMS, Sync MikroTik**.
- **Dashboard:** stat cards (today's collection + target, total clients, active, expired, due amount), 7-day collection chart, expiring-soon list (today/tomorrow), MikroTik/OLT online-offline status.
- **Client list:** search by name / PPPoE username / phone; filters: All / Active / Expired / Due / Offline. Each row shows online/offline status dot; offline clients show a red **Down Cause** label (e.g. "ONU power off", "Fiber cut · LOS", "OLT port down", "Cable unplugged") and how long they have been offline.
- **Client Profile (one page, everything about the client):** name, photo, PPPoE username, password **masked (••••••) with tap-to-show**, package + Display Speed, status (Online/Offline + since when), **Down Cause box** (cause, duration, last seen) when offline, live session info, ONU signal (dBm), balance/due, billing date (Fixed Day), permanent discount, grace expiry, home-router remote-management IP:Port, Google Map home location, documents checklist (NID etc.), payment history, ticket history, per-client activity history, notes. Actions: **Collect Bill, Session Clear** (clears the client's MikroTik session), lock/unlock line (with SMS to client), edit.
- **MikroTik page + Sync Center:** router list with online status; **two-way sync** (Software → Router and Router → Software) with a progress bar and a **live sync log**; Auto-Heal results shown in the log (restored users listed); Sync Now button.
- **OLT / ONU page:** OLT list (vendor, model, status); ONU table with user name, MAC, MAC vendor (from OUI), VLAN, IP, RX power in dBm, online/offline.
- **Tickets page:** ticket board/list with **SLA badges** (remaining time; red when breached), topic, assignee, status.
- **Backup page:** last backup time on the dashboard card, one-click Backup Now and one-click Restore.

### 6.2 Business App (staff mobile app — ONE app, role-based views)
- There is **ONE staff app**. What a user sees depends on their login role and their Feature 13 permissions — do NOT build separate apps per role:
  - **Merchant/Admin view:** full dashboard, all clients, reports.
  - **Employee — Collector view:** own-area collection & due list, offline collection mode.
  - **Employee — Technician view:** own assigned tickets.
  - **Reseller view:** only own clients, own collection, own invoice.
  - **Sub-Reseller view:** a smaller subset of the reseller view.
- **Screens:** (1) **Dashboard** — today's collection + target, client stats, 7-day chart, expiring list, and a **client search box right on the dashboard** (name/PPPoE/phone → tap result opens the profile). (2) **Clients** — search + filters All/Active/Expired/Due/**Offline**; offline rows show the red Down Cause label + offline duration. (3) **Client Profile** — same content as the web profile, incl. Down Cause box (cause, duration, last seen). (4) **Collection** — one-tap collect from the due list; Cash / bKash / Nagad; totals update immediately. (5) **Tickets** — SLA badges. (6) **MikroTik & Sync** — Sync Now runs with a live log + Auto-Heal results. (7) **More** — grid of remaining modules.
- **Offline collection (Phase 2):** a collector can enter a collection with no network; it syncs automatically when the network returns; the ORIGINAL collection time is recorded; double-entry is blocked by server verification + an Activity Log alert.

### 6.3 Client App (customer mobile app — separate from the staff app)
- **Home screen shows:** Bill amount, Due amount, Advance amount, Monthly Fee, **Day Left**, Connection Status (Online/Offline) + ONU signal, and a **Live Bandwidth** graph (own live download/upload).
- **Screens/features:** Payment (bKash/Nagad/gateway), **Payment History with invoice view + Download/Print** (printable invoice: ISP name, client info, package, amount, method, date, invoice number), **FTP / Movie Server** section, Offers, Bulletin, Support Ticket (open + track), Package Change request, Usage History (**real data graph** — daily usage bars + monthly summary, never an empty graph), Notifications, Speed Test, Voucher/Recharge redeem, Profile, Help/FAQ + hotline, New Connection / Refer a Friend.
- **Calling:** an in-app calling feature will exist but comes LATER — show it as **"Coming Soon"**, do not build it now.
- **Password rules (strict):** the client's password is always shown masked (••••••); tap to show, tap again to hide (auto-hide after ~10 seconds). **Password change is admin-controlled:** if the admin setting is ON, the client can change their password in the app; if OFF, the change form is disabled with a notice to open a support ticket instead.

## 7. The 37 features — what each one does
Format: **# Name** (Phase) — What it does / Why / Main actions.

### 1. Dashboard — Phase 1
- **What:** পুরো ব্যবসার ছবি এক পর্দায়: আজকের collection, মোট due, active/expired client সংখ্যা, আজ ও আগামীকাল expire হবে যারা, MikroTik/OLT online-offline অবস্থা, collection chart, শেষ backup-এর সময়। Branch থাকলে সব branch-এর সম্মিলিত হিসাবও এখানে। Dashboard-এ সরাসরি client search-ও থাকবে।
- **Why:** সকালে panel খুলেই যেন বোঝা যায় ব্যবসা কেমন চলছে — আলাদা আলাদা report খুঁজতে না হয়।
- **Main actions:** Stat cards, Collection chart, Expire list (আজ/আগামীকাল), Network status, Branch summary, Client search

### 2. Client Management — Phase 1
- **What:** Client তৈরি ও profile: নাম, mobile, ঠিকানা, PPPoE username/password, package, এলাকা (Branch→POP→Area→পাড়া-মহল্লা), ONU MAC, fiber দৈর্ঘ্য। Profile-এ Online/Offline status + **Down Cause** (offline-এর কারণ: ONU power off, fiber cut/LOS, OLT port down, cable unplugged — কারণ, কতক্ষণ ধরে, শেষ কবে দেখা গেছে), Last Logout-এর সময় ও কারণ (RADIUS Terminate Cause: Hangup/NAS Request/Peer Request + সহজ ভাষায় সম্ভাব্য কারণ), home router-এর remote IP:Port, Google Map location, যোগাযোগের তথ্য, invoice ইতিহাস, ticket ইতিহাস। Profile-এ আরও: customer photo, documents checklist (NID/VAT/Trade License), permanent discount, per-client activity history, password (masked — plain text নয়), live bandwidth graph, grace expiry, status বদলে SMS, notes, subscriber form PDF।
- **Why:** Client-এর সব তথ্য এক জায়গায় থাকলে support দ্রুত হয় — বাসায় লোক পাঠানোর আগে location, router-এ ঢোকার IP সব হাতের কাছে। Down Cause থাকলে "কেন offline" ফোন না করেই বোঝা যায়।
- **Main actions:** Add/Edit Client, Session Clear (এক ক্লিকে MikroTik session ভাঙা), Status বদল (Active/Disabled/Left), Search (PPPoE/Mobile/ঠিকানা), Bulk select

### 3. Package Management — Phase 1
- **What:** Package = নাম + দাম + validity + কোন MikroTik profile/queue-তে বাঁধা। Speed limit আসলে MikroTik করে; software ঠিক করে কোন client কোন package-এ। প্রতি package-এ আসল speed ও Display Speed আলাদা (আসল 10 Mbps, client-এর portal/app-এ দেখাবে 15 Mbps)। BDIX speed package থেকে আলাদা (port speed পর্যন্ত)। Data Quota/FUP: চাইলে মোট/daily/weekly quota বেঁধে দেওয়া যাবে — quota শেষে disconnect বা speed কমানো; না দিলে unlimited। Time-based Speed: দিনের নির্দিষ্ট সময়ে আলাদা speed profile (যেমন রাতে বাড়তি speed)। Burst: শুরুতে কিছুক্ষণ বেশি speed, তারপর মূল limit — on/off করা যাবে।
- **Why:** Package বদলালেই যেন router-এ speed নিজে থেকে বদলে যায়; Display Speed marketing-এর জন্য। Quota/Time-based speed থাকলে package আরও নমনীয় হয়।
- **Main actions:** Create/Edit Package, MikroTik profile mapping, Display Speed set, Package-wise client তালিকা, Data Quota/FUP set, Time-based speed schedule, Burst on/off

### 4. এলাকার কাঠামো (Branch → POP → Area → পাড়া-মহল্লা) — Phase 1
- **What:** কাঠামো: Merchant → Branch → POP → Area → পাড়া-মহল্লা → Client। প্রতিটা client কোন এলাকার তা এই কাঠামোয় বাঁধা থাকে।
- **Why:** এলাকা ধরে client, collection, due আর reseller ভাগ করার ভিত্তি এটাই।
- **Main actions:** Branch/POP/Area/পাড়া-মহল্লা যোগ-বদল, এলাকা-wise client সংখ্যা

### 5. Billing & Invoice — Phase 1
- **What:** প্রতি client-এর cycle অনুযায়ী (Phase 1-এ শুধু Fixed Date — per-client; Date-to-Date Phase 2-তে per-client option) নিজে থেকে bill/invoice তৈরি: package fee + আগের due + connection fee। Advance (আগাম জমা) থাকলে bill থেকে নিজে কেটে যায়। প্রতি payment-এ invoice/receipt।
- **Why:** হাতে bill বানাতে গেলে ভুল ও ফাঁকি হয় — auto bill মানে প্রতি টাকার হিসাব।
- **Main actions:** Auto invoice তৈরি, Invoice দেখা/ছাপা/PDF, Bill / Due / Advance হিসাব, Bill Type (Monthly/Connection)

### 6. Collection & Payment (Gateway সহ) — Phase 1
- **What:** টাকা তোলা: manual cash entry (collector/office), একসাথে কয়েক মাসের, Partial payment, discount। Online-এ bKash/Nagad gateway দিয়ে client নিজে দিলে TrxID মিলিয়ে auto recharge। Gateway settings (bKash Tokenized, Nagad, SSLCommerz) panel থেকেই। **Webhook Payment System:** Send Money এলে (1) reference username → (2) mobile → (3) amount — এই ক্রমে মিলিয়ে bill পরিশোধ + expired line auto-active; না মিললে Unmatched Payments list-এ।
- **Why:** টাকা তোলাই ISP-র প্রাণ; gateway থাকলে মাঠে না গিয়েও টাকা আসে, হিসাবে গরমিল থাকে না।
- **Main actions:** Recharge entry, Partial payment, Multi-month select, Gateway configure + Test Connection, Payment history, Unmatched Payments মেলানো

### 7. Due Management + Auto Disconnect/Reconnect — Phase 1
- **What:** বকেয়া তালিকা (এলাকা/collector ধরে), reminder (SMS → Voice Call), Promise Date দিয়ে নির্দিষ্ট তারিখ পর্যন্ত ছাড়, মেয়াদ শেষে MikroTik-এ auto disconnect, টাকা দিলেই auto reconnect।
- **Why:** Due-ওয়ালা client বিনা পয়সায় নেট চালালে সবার ক্ষতি; auto ব্যবস্থা মানুষের ঝগড়া ছাড়াই নিয়ম চালায়।
- **Main actions:** Due list, Promise Date দেওয়া, Disconnect/Reconnect log, Reminder পাঠানো

### 8. MikroTik Management, RADIUS & PPPoE Sync — Phase 1
- **What:** Router যোগ (API দিয়ে test login), package profile sync, PPPoE user sync — router-এর পুরনো user টেনে আনা (User Sync), client তৈরি হলে router-এ user তৈরি, expire হলে disable, payment হলে enable। Router unreachable হলে dashboard-এ alert, ভুল disconnect হবে না। Built-in RADIUS স্তরও থাকবে — PPPoE/Hotspot authentication RADIUS দিয়েও চলবে; Cisco/Juniper ও অন্য NAS/router-ও চলবে; expire হলে CoA দিয়ে সঙ্গে সঙ্গে disconnect, session accounting RADIUS থেকে আসবে। ছোট ISP চাইলে শুধু MikroTik API ব্যবহার করতে পারবে। Auto-Heal Sync: billing-এ user আছে কিন্তু router-এ নেই → পরের sync-এ software নিজে থেকে user ফিরিয়ে বসাবে (package/profile/IP/password billing-এর data থেকে, password encrypted); Trash-এ যাওয়া user ফিরবে না; প্রতিটা auto-restore Activity Log + alert সহ, merchant চাইলে per-router on/off।
- **Why:** Billing-এর হিসাব router-এর সাথে না মিললে পুরো system-ই মিথ্যা — sync-ই software-এর প্রাণ। RADIUS থাকলে MikroTik-এর বাইরের router-ও চলবে।
- **Main actions:** Add Router, Sync Users, Profile Sync, Session Clear, Router status, RADIUS/NAS যোগ, CoA disconnect, Auto-Heal Sync (on/off per-router)

### 9. OLT & ONU Monitoring — Phase 1
- **What:** OLT যোগ (Telnet/SNMP, বহু vendor), ONU sync: প্রতি ONU-র User Name, MAC, MAC Vendor (OUI থেকে auto), VLAN, IP, dBm (RX power), দূরত্ব, online/offline + offline হলে Down Cause। ONU কোন client-এর তা MAC দিয়ে মেলানো।
- **Why:** Signal দুর্বল হলে client অভিযোগের আগেই ধরা পড়ে; কোন ONU কার — খুঁজতে হয় না।
- **Main actions:** Add OLT, ONU list ও search, dBm দেখা, ONU-client matching, Offline ONU তালিকা

### 10. Bandwidth / Traffic Monitor — Phase 1
- **What:** MikroTik থেকে live bandwidth — মোট ব্যবহার, প্রতি client-এর ব্যবহার, সবচেয়ে বেশি bandwidth খাওয়া user-দের তালিকা (Top Users)। সময় ধরে graph/history।
- **Why:** কে bandwidth টানছে জানা না থাকলে সবার speed কমে; অপব্যবহারও ধরা পড়ে।
- **Main actions:** Live graph, Top Users list, Client-wise ব্যবহারের ইতিহাস

### 11. Network Alert — Phase 2
- **What:** Router down, OLT down, bandwidth অস্বাভাবিক — এসবের alert (panel + SMS/Telegram)। কোন POP/এলাকা আক্রান্ত তাও দেখাবে।
- **Why:** সমস্যা client-এর ফোনে জানার বদলে আগেই জানলে মেরামত দ্রুত হয়, অভিযোগ কমে।
- **Main actions:** Alert নিয়ম set, Alert ইতিহাস, দায়িত্বশীলকে পাঠানো

### 12. Reseller, Sub-Reseller & Retailer — Phase 1
- **What:** শৃঙ্খল: Merchant → Reseller → Sub-Reseller → Client। টাকা: Sub-Reseller দেবে Reseller-কে, Reseller Merchant-কে। হিসাব prepaid pro-rata invoice (active দিন গুনে — expire করে ফাঁকি বন্ধ), invoice হবে অধীনের মোট active+expired client ধরে, partial payment চলবে, বাকি পরের invoice-এ যোগ + reminder, সহনসীমা (tolerance) optional। Merchant-এর দেওয়া permission: free line ১–৫টা, এক user-এর expire বাড়ানো ১–৩ দিন পর্যন্ত। Reseller sub-reseller বানাতে পারবে, কিন্তু নিজের পাওয়া access-এর ভেতর থেকেই শুধু দিতে পারবে। Client-এর due reseller-এর নিজের ঝুঁকি — client active থাকলেই তার bill-এ উঠবে। Sub-Reseller-এর নিচে আরেক ধাপ Retailer (মাঠের ছোট বিক্রেতা/এজেন্ট) — Retailer → Sub-Reseller → Reseller → Merchant টাকার শৃঙ্খল, invoice তার মোট active+expired client ধরে pro-rata; merchant চাইলে Retailer ধাপ off রাখতে পারবে।
- **Why:** Reseller-ই ISP-র বিস্তার; হিসাব পরিষ্কার না হলে merchant-এর লোকসান নিশ্চিত।
- **Main actions:** Reseller/Sub-Reseller তৈরি, Permission দেওয়া, Invoice তৈরি ও payment, Extension limit set, Collection report, Retailer তৈরি, Retailer ধাপ on/off

### 13. Employee, Role, Permission & Payroll (+ Collector Deposit) — Phase 1
- **What:** ৪ ট্যাব (Employees, Roles, Permissions, Payroll): প্রতি employee-র auto-generated `EMP-xxx` ID, নিজের Username/Email ও password (2FA নেই), ৪-গ্রুপ Add/Edit ফর্ম (Personal Details, Login & ID, Job, Salary), কাস্টম Role তৈরি (Copy permissions from, Merchant ভূমিকা fixed), কর্মচারী-ভিত্তিক Permission Override ম্যাট্রিক্স (Custom ব্যাজ সহ), Branch Access ও Specific Assigned Clients সীমাবদ্ধতা (Global Search সহ), মাসিক Payroll (Salary − Advance = Payable, Accounts Cash/Bank থেকে পরিশোধ ও Salary Expense তৈরি, ডাবল-পে ব্লক), এবং Collector Deposit হিসাব।
- **Why:** সবাই সব দেখলে তথ্য চুরি ও টাকা গরমিল হয়; অধিকার, বেতন ও সংগ্রহের হিসাব আলাদা রাখলেই নিরাপত্তা।
- **Main actions:** Employee তৈরি/নিষ্ক্রিয়/সক্রিয়, Role তৈরি/সম্পাদনা, Per-Employee Permission ওভাররাইড, Payroll পরিশোধ, Deposit entry, Login attempts দেখা

### 14. SMS (+ Telegram Alert Channel) — Phase 1 (Telegram Phase 2)
- **What:** Template (bill reminder, expire notice, payment confirmation) ও নিজে থেকে পাঠানোর নিয়ম। SMS credit ISP কিনবে vendor-এর থেকে — panel-এ balance ও খরচের হিসাব, শেষের পথে হলে alert। Masking/non-masking পছন্দমতো। **Phase 2 যোগ: Telegram Alert Channel** — staff alert (POP Power, SLA breach, Auto-Heal, backup fail, SMS low balance) Telegram-এ যাবে — free ও instant; event ধরে on/off; এটা customer SMS-এর বদলি নয়।
- **Why:** Reminder SMS-ই collection বাড়ায়; SMS বিক্রি vendor-এর বাড়তি আয়। Staff alert Telegram-এ গেলে খরচ ছাড়াই সঙ্গে সঙ্গে খবর পৌঁছায়।
- **Main actions:** Template তৈরি, Bulk SMS, Auto-rule set, SMS কেনা, Balance ও delivery report, Telegram alert নিয়ম

### 15. Voice SMS / Voice Call Reminder — Phase 2
- **What:** Due client-কে নিজে থেকে phone call-এ voice message-এ মনে করিয়ে দেওয়া (যেমন 'আপনার বিল বাকি...')। কোন client-কে কবে call গেল তার log।
- **Why:** SMS অনেকে পড়ে না; voice call মনোযোগ পায় — collection-এ সরাসরি লাভ।
- **Main actions:** Voice template, Call schedule/rule, Call log

### 16. Customer Portal ও Client App — Phase 1 (Client App); Portal Phase 2
- **What:** Client নিজে দেখবে: package (Display Speed), Bill / Due / Advance, Day Left, payment history, invoice (দেখা + download/print), online payment, Live Bandwidth, FTP/Movie Server, Offer, Bulletin, নিজের ticket, package বদলের আবেদন। ISP-র contact (hotline/NOC) ওখানেও থাকবে। Quick Pay: login ছাড়াই public link-এ bill payment — username/mobile দিয়ে bill খুঁজে bKash/Nagad-এ pay; নাম আংশিক লুকানো (যেমন Rahim A***)। Password-এর নিয়ম Section 6.3 অনুযায়ী।
- **Why:** Client নিজে দেখতে ও দিতে পারলে office-এ ভিড় ও ফোন কমে, সেবা পেশাদার দেখায়।
- **Main actions:** Login (Mobile/PPPoE + password), Payment করা, Ticket খোলা, Package change আবেদন, Quick Pay link

### 17. Support Ticket System — Phase 1
- **What:** Client/office থেকে ticket খোলা; Topic (Billing, Fiber Down, Internet Slow...) বাছলেই Team ও SLA auto-আসবে — প্রতি Topic-এর SLA (ঘণ্টা) বাধ্যতামূলক, default মানসহ, ফাঁকা রাখা যাবে না। SLA countdown চলবে, ৭৫% পেরোলে reminder, পেরিয়ে গেলে auto-escalation; Resolved ticket ৩ দিনে auto-close। Ticket detail: chat-style reply thread + internal note, close করতে close comment বাধ্যতামূলক। Create করার সময় client-এর গত ৩০ দিনের ticket দেখাবে। Admin-সহ যেকোনো staff-কে assign করা যাবে।
- **Why:** অভিযোগ লিখিত না থাকলে হারিয়ে যায় ও জবাবদিহি থাকে না।
- **Main actions:** Ticket তৈরি/assign, Reply thread, Internal note, SLA countdown ও auto-escalation, Auto-close, Close comment বাধ্যতামূলক, Ticket/SLA report

### 18. Reports — Phase 2
- **What:** Collection report (দিন/মাস, collector-wise, reseller-wise), Due report, Expected vs Collected, Bill report, BTRC/DIS প্রতিবেদন। সব report export/print।
- **Why:** ব্যবসার সিদ্ধান্ত হিসাব দেখেই নিতে হয়; BTRC report আইনি বাধ্যবাধকতা।
- **Main actions:** Report তৈরি, Filter, Export CSV/PDF, Print

### 19. Accounts & Expenditure — Phase 2
- **What:** Office-এর দৈনিক খরচের entry (খাত ধরে)। মাসের মোট খরচ; নতুন মাস শুরু হলে মোট নিজে থেকে ০ থেকে শুরু, আগের মাসগুলো মাস বেছে দেখা যাবে (মুছে যাবে না)।
- **Why:** আয় জানা থাকলেও খরচের হিসাব না থাকলে লাভ বোঝা যায় না।
- **Main actions:** খরচ entry, খাত তৈরি, মাস-wise হিসাব

### 20. Inventory — Phase 1 (Profit Report Phase 2)
- **What:** Type → Sub-type কাঠামো (সর্বোচ্চ ২ ধাপ): Fiber (2-core/4-core...), ONU (vendor ধরে), TJ Box (port ধরে), Splitter (ratio ধরে); Tissue Box, Alcohol Pad, Patch Cord type-এই। Type hard-coded না — admin নিজে type বানাতে পারবে (নাম + unit: pcs/meter/packet/box), পরিচিতগুলো preset থাকবে। প্রতি item-এ +/- ledger: Purchase +, Issue/Sell −, Return +; কার কাছে/কোথায় গেল (ONU-তে user নাম + PPPoE + MAC)। Client তৈরির সময় fiber দৈর্ঘ্য দিলে stock থেকে নিজে কাটবে। Low-stock alert। Profit হিসাব: কেনা দাম ও বেচা দামের তফাত ধরে item/type-ভেদে Profit Report + Supplier Activity (Profit Report Phase 2)।
- **Why:** মাল চুরি ও অপচয় ISP-র নীরব লোকসান; ledger থাকলে প্রতিটা জিনিসের হিসাব মেলে।
- **Main actions:** Type/Sub-type তৈরি, Purchase entry, Issue/Return, Stock ও ledger দেখা, Low-stock alert, Profit report

### 21. HRM & Payroll — Phase 2
- **What:** Employee-দের তথ্য, উপস্থিতি/ছুটি। Salary: প্রতি employee-র profile-এ মাসিক বেতন + increment history; panel থেকে Pay Salary (পুরো/আংশিক, বাকি বকেয়া carry forward), employee-ভেদে salary statement; মাসের মোট বেতন Accounts (Feature 19)-এ auto খরচ; বেতন paid হলেই employee-কে Salary SMS (মাস + পরিমাণ; template Feature 14-এ customize)।
- **Why:** কর্মীদের হিসাবও এক panel-এ থাকলে আলাদা খাতা লাগে না।
- **Main actions:** Employee profile, Salary set/increment, Pay Salary, Salary statement, Salary SMS

### 22. Activity Log — Phase 1
- **What:** কে, কখন, কী করল — client তৈরি, recharge, permission বদল, extension, delete — সব কাজের লিখিত ইতিহাস।
- **Why:** ঝামেলা হলে প্রমাণ থাকে; কর্মীরাও সাবধানে কাজ করে।
- **Main actions:** Log search/filter, User-wise ইতিহাস

### 23. Bulk Import / Migration (অন্য software থেকে data আনা) — Phase 2
- **What:** Excel/CSV দিয়ে বহু client একসাথে input। অন্য software (Silicon, NetFee ইত্যাদি) থেকে export করা data-ও এভাবেই আসবে। প্রতি data-র মূল চাবি (mother key) = PPPoE username — মিলানো ও duplicate ধরা এটা ধরেই। Row ধরে error report।
- **Why:** হাতে একে একে তুলতে গেলে দিন লাগে; Migration সহজ না হলে কোনো ISP software বদলাতে চাইবে না — এটা বিক্রির অস্ত্র।
- **Main actions:** File upload, Column mapping, Duplicate check, Error report, Export/Download (admin permission)

### 24. Settings & Control Panel — Phase 2
- **What:** ISP-র নিজের তথ্য, billing নিয়ম (cycle, disconnect-এর দিন), SMS/Voice নিয়ম, gateway settings, user role — সব central setting। কোন ISP কোন feature পাবে তা vendor Admin Portal থেকে নিয়ন্ত্রিত হবে।
- **Why:** নিয়ম এক জায়গায় থাকলে আচরণ অনুমান করা যায়, ভুল কমে।
- **Main actions:** Setting বদল, Feature on/off (vendor-এর দেওয়া সীমার ভেতরে)

### 25. Fiber Cut Detection — Phase 2
- **What:** OLT-তে প্রতি ONU-র দূরত্ব ও শেষ দেখা সময় জমা থাকে। একই PON-এর অনেক ONU একসাথে offline হলে সন্দেহ ফাইবার কাটা; কাটার আনুমানিক জায়গা = সবচেয়ে দূরের online ONU ও সবচেয়ে কাছের offline ONU-র দূরত্বের মাঝে। Dying gasp দেখে বিদ্যুৎ-কাটা আর ফাইবার-কাটা আলাদা করা যায়। সঙ্গে সঙ্গে ওই POP-এর technician-কে SMS/Telegram alert: PON, আনুমানিক জায়গা, কতজন আক্রান্ত।
- **Why:** ফাইবার কাটলে জায়গা খুঁজতেই ঘণ্টা যায় — এটা আমাদের সবচেয়ে বড় আলাদা সুবিধা (differentiator)।
- **Main actions:** Cut alert, PON-wise আক্রান্ত তালিকা, আনুমানিক অবস্থান দেখা

### 26. Trash — Phase 1
- **What:** কিছু delete করলে সরাসরি মুছবে না — Trash-এ যাবে, সেখান থেকে ফেরত (restore) আনা যাবে; নির্দিষ্ট সময় পর স্থায়ীভাবে মুছবে।
- **Why:** ভুলে delete ISP-তে বড় বিপদ; Trash থাকলে ভুল শুধরানো যায়।
- **Main actions:** Trash দেখা, Restore, স্থায়ী delete

### 27. IP Phone (PBX) Integration — Phase 2
- **What:** ISP-র IP phone server (Asterisk/FreePBX জাতীয়) থাকলে software তার সাথে যুক্ত হবে। Client phone করলে তার নম্বর software-এ থাকলে answer করার আগেই পর্দায় নাম + Client ID + package/due ভেসে উঠবে; অচেনা নম্বরে শুধু নম্বর। একই ব্যবস্থা Voice Call Reminder-এও কাজে লাগবে।
- **Why:** কে phone করেছে জানা থাকলে support ব্যক্তিগত ও দ্রুত হয় — বড় ISP-র মতো অভিজ্ঞতা।
- **Main actions:** Incoming call popup, নম্বর দিয়ে client খোঁজা, Call log

### 28. Live Team Message — Phase 2
- **What:** এক merchant-এর অধীনের সবাই — Admin, Employee, Reseller, Sub-Reseller — panel-এর ভেতরেই live message: কেউ লিখলে সবাই দেখবে ও উত্তর দিতে পারবে। আলোচনা ticket/client থেকে শুরু করা যাবে যাতে প্রসঙ্গ সাথে থাকে। Push notification-এর জন্য Business App লাগবে।
- **Why:** মাঠের সমস্যা (যেমন 'ONU dB পাচ্ছে না') সঙ্গে সঙ্গে NOC-র কাছে পৌঁছায় — WhatsApp-এ ছড়িয়ে থাকে না।
- **Main actions:** Message পাঠানো/উত্তর, Ticket/client-ভিত্তিক আলোচনা, Notification

### 29. Mail — Phase 2
- **What:** Software mail server-এর সাথে যুক্ত থাকবে (পাঠানো SMTP, গ্রহণ IMAP)। Panel-এর ভেতর inbox; invoice, outage notice, ঘোষণা email template দিয়ে পাঠানো।
- **Why:** আনুষ্ঠানিক যোগাযোগ ও বড় client-দের জন্য email দরকার হয়।
- **Main actions:** Inbox দেখা, Template দিয়ে mail পাঠানো

### 30. Vendor Admin Portal — Phase 2
- **What:** বানাতে হবে — vendor (আমরা) সব ISP-কে এখান থেকে নিয়ন্ত্রণ করব: কোন ISP কোন feature পাবে (access), ISP-দের billing, SMS বিক্রি ইত্যাদি। ভেতরে কী কী থাকবে তা পরে আলাদা আলোচনায় ঠিক হবে — এই তালিকায় বিস্তারিত দেওয়া হলো না।
- **Why:** Software ভাড়া/বিক্রির পুরো নিয়ন্ত্রণ এই portal ছাড়া সম্ভব নয়।
- **Main actions:** (বিস্তারিত পরে)

### 31. Branch Management — Phase 2
- **What:** এক merchant-এর একাধিক branch (যেমন Dhaka, Rajshahi) — প্রতিটা সম্পূর্ণ আলাদা: client, reseller, staff, হিসাব; এক branch-এর লোক অন্য branch-এর কিছু দেখবে না। Merchant dashboard-এ সব branch মিলিয়ে: কয়টা branch, কোনটায় কত reseller/sub-reseller, কত active/inactive/expired client। Global search: যেকোনো branch-এর client search করলে panel নিজে ওই branch-এ shift হয়ে client দেখাবে ও action করা যাবে; এই access support employee-কেও দেওয়া যাবে।
- **Why:** ব্যবসা বড় হলে শহর ধরে হিসাব আলাদা না রাখলে গরমিল হয়; তবু মালিকের চোখে পুরো ছবি চাই।
- **Main actions:** Branch তৈরি, Branch-wise হিসাব, Global search + auto shift, Dashboard roll-up

### 32. IP Log Server — Phase 1
- **What:** প্রতি client-এর session log সংরক্ষণ: PPPoE username, বরাদ্দ IP, MAC, session শুরু-শেষের সময়, কোন MikroTik। IP + তারিখ/সময় দিয়ে search করলে ওই IP তখন কোন client ব্যবহার করেছিল তা বের হবে। Log দীর্ঘমেয়াদে archive আকারে থাকবে।
- **Why:** BTRC/আইনগত প্রয়োজনে IP-র হিসাব রাখা বাধ্যতামূলক — বড় ISP নেওয়ার শর্ত।
- **Main actions:** IP+সময় দিয়ে search, Client-wise log ইতিহাস, Archive

### 33. Mobile Apps (Client App + Business App) — Phase 1 (Client App); Business App Phase 2
- **What:** UI-এর পূর্ণ বর্ণনা Section 6.2 ও 6.3-তে। Client App (Android + iOS) আলাদা — customer-দের জন্য। Staff-দের জন্য **একটাই Business App** — login-এর role ও Feature 13 permission অনুযায়ী view বদলায় (Merchant/Admin, Employee/Collector/Technician, Reseller, Sub-Reseller)। Business App-এ push notification (Live Team Message ও alert-এর জন্য) + Collector Offline Collection (Phase 2)।
- **Why:** Client app ছাড়া সেবা অসম্পূর্ণ লাগে; মাঠের কাজ মোবাইলেই হয়; role ভেদে আলাদা app বানালে রক্ষণাবেক্ষণ দ্বিগুণ।
- **Main actions:** App login, Role-wise view, Push notification, Offline collection, মূল কাজগুলো মোবাইলে

### 34. POP Power Alert — Phase 2
- **What:** POP-এর main MikroTik/OLT-এর power report: current গেলেই notification — 'এই POP-এ current নাই, backup-এ চলছে'। শনাক্তকরণ: smart UPS থাকলে MikroTik-এর /system ups থেকে on-battery status (API দিয়ে); UPS smart না হলে সস্তা switch/ONU sensor (শুধু main current-এ লাগানো — ওটা offline কিন্তু MikroTik online মানেই backup চলছে)। Current ফিরলে 'current এসেছে' notification + outage duration log; battery low হলে আগাম warning।
- **Why:** POP-এ ~৩ ঘণ্টার backup থাকে — current গেছে সাথে সাথে জানলে backup শেষ হওয়ার আগেই ব্যবস্থা নেওয়া যায়, এলাকা down হওয়ার আগেই লোক পাঠানো যায়।
- **Main actions:** Power fail/restore notification, Battery-low warning, POP-wise power log/report (daily/monthly outage সময়)

### 35. Voucher & Prepaid Card — Phase 2
- **What:** Voucher card batch তৈরি (package, validity, সংখ্যা, দাম) — unique serial + secret code, PDF-এ ছাপানোর format, দোকান/এজেন্ট ধরে বিক্রির হিসাব। Prepaid card: Activation Card (নতুন connection) ও Recharge Card (মেয়াদ বাড়ানো) — portal/app থেকে code দিলেই সঙ্গে সঙ্গে activation/recharge। Hotspot voucher: time/volume-ভিত্তিক (যেমন ১ দিন unlimited, ৫ GB) — একই system PPPoE ও Hotspot-এ চলবে। Secret code panel-এ plain text-এ দেখানো যাবে না — শুধু তৈরির সময় একবার export/print, পরে masked।
- **Why:** সব client মাসিক PPPoE-তে চলে না — হোটেল/হোস্টেল/মেস/স্বল্পমেয়াদি user-দের জন্য card-ভিত্তিক সার্ভিস মাঠে চল আছে।
- **Main actions:** Card batch তৈরি, Secret code export/print (masked), Redeem ও বিক্রির ইতিহাস, Hotspot voucher login

### 36. Network Diagram — Phase 2
- **What:** Panel-এর ভেতরেই পুরো network-এর ছবি আঁকা ও দেখা — Core Router, MikroTik/NAS, OLT, Splitter, Switch, ONU, Server/UPS, POP drag & drop-এ বসানো, connection line টানা। Live status রঙে: Online সবুজ, Offline লাল, সমস্যা হলুদ; offline device-এর নিচের অংশও নিস্তেজ দেখাবে। Inventory থেকে device import, POP/branch ধরে আলাদা diagram।
- **Why:** নতুন technician এক নজরে পুরো network বুঝবে; Fiber Cut ও POP Power alert ছবির ওপরই দেখা যাবে — কোথায় সমস্যা পরিষ্কার।
- **Main actions:** Diagram তৈরি/edit, Live status দেখা, Inventory থেকে import, POP/branch-wise diagram

### 37. Data Backup & Restore — Phase 1
- **What:** প্রতিদিন নিজে থেকে পুরো database-এর backup + off-site copy (vendor storage / merchant-এর Google Drive)। চাইলে এক ক্লিকে manual backup। **One-click restore** — restore-এর আগে বর্তমান data-র backup নিজে থেকে নেওয়া হবে। Retention: 7 daily + 4 weekly + 6 monthly। Backup fail হলে alert (panel + Telegram)। Dashboard-এ শেষ backup-এর সময় দেখাবে। Restore শুধু Merchant করতে পারবে; সব backup/restore Activity Log-এ উঠবে।
- **Why:** Data-ই ISP-র প্রাণ — server নষ্ট বা ভুলে মুছে গেলে backup ছাড়া ব্যবসাই শেষ। আগে spec-এ backup-ই ছিল না — এটা না হলেই নয়।
- **Main actions:** Auto backup (daily), Manual backup, One-click restore, Off-site copy, Backup-fail alert

## 8. Parked / future (NOT in the current 37-feature scope)
- Lead Management (sales-query tracking) — decided to do later; do not build it now.
- Static Customer, Reseller Cron Settings, Upcoming Disconnect Calendar — parked (Dashboard Target vs Achievement built in Phase 1).
- Client App-এর in-app Calling — future; এখন শুধু "Coming Soon" দেখাবে।
- Date-to-Date billing — Phase 2 per-client option (see core decisions above).

## 9. How to work with this prompt
- Treat sections 1–5 as fixed requirements, section 6 as the UI contract (same-to-same), and section 7 as the feature contract.
- Build/spec Phase 1 first unless told otherwise.
- If a request conflicts with a decision above, point out the conflict instead of silently changing it.
- Amounts are in Bangladeshi Taka (৳/BDT). User-facing text for ISP staff and customers should be in Bangla (Bengali) unless told otherwise.

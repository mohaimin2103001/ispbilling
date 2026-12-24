# AutoNovaQ ISP Billing — Complete Project Logic & AI Handover Guide

> **Purpose of this file:** Complete specification, business rules, architecture map, verified progress, and exact continuation checklist so any developer or AI assistant can pick up work seamlessly right from the exact stopping point without losing context or repeating mistakes.
> **Last updated:** 2026-12-21 (`HEAD` commit `d4b3d81` + uncommitted fixes ready for final check & commit)

---

## 1. Repository, Environment & Localhost Setup

- **Workspace Root:** `e:\isp_billing` (OS: Windows, PowerShell 5.1 — **important:** do not use `&&` or `||` in PowerShell; use `;`).
- **Monorepo Packages (`packages/`):**
  - `packages/authz` (`@isp/authz`) — RBAC roles, permission catalog, `validateGrant`, reseller role helpers
  - `packages/crypto` (`@isp/crypto`) — `scrypt` password hashing, token helpers, AES-GCM router secret encryption
  - `packages/domain` (`@isp/domain`) — shared domain types & math
  - `packages/db` (`@isp/db`) — PostgreSQL helper (`tenantTx`), ledger/billing engines (`billing-v2.ts`, `ledger.ts`, `vouchers.ts`), live RouterOS API client & service (`routeros-api.ts`, `mikrotik-service.ts`), SQL migrations (`packages/db/migrations/0001_init.sql` through `0030_group6_auth_lockout.sql`)
- **Apps (`apps/`):**
  - `apps/api` (`@isp/api`) — Hono REST/SSE backend on **`http://localhost:8787`**
  - `apps/web` (`@isp/web`) — Next.js 15 App Router frontend on **`http://localhost:3000`** (`trailingSlash: true`, routes like `/clients/`, `/collect/`, `/due/`)
- **Demo Credentials & Health Endpoints:**
  - API Health: `GET http://localhost:8787/health` (`{ ok: true }`)
  - Web Login: `http://localhost:3000/login/`
  - Seeded Merchant Login: `owner@demo.test` / `DemoMerchant!2026`
  - Super Admin Unlock Key Header (`x-super-admin-key` in dev): `dev-super-admin-key`
- **Core Commands:**
  - Start Web Dev Server: `pnpm --filter @isp/web dev`
  - Start Local API Server (with PGlite/Postgres + migrations): runs `apps/api` on `:8787` (`start-local-api.mts` in agent scratch or `pnpm --filter @isp/api dev`)
  - Build `@isp/db` after DB/MikroTik edits: `pnpm --filter @isp/db build`
  - Typecheck all packages: `pnpm typecheck` *(Note: run after `next dev` finishes generating `.next/types/` to avoid transient TS6053 race)*

---

## 2. Hard Standing Rules (NEVER VIOLATE)

1. **NO client `"Balance"` field anywhere:**
   - Client money consists strictly of **Bill**, **Due**, and **Advance** (`billPaisa`, `duePaisa`, `advancePaisa`). Never add a client Balance column, card, or export field.
   - Only tenant/operator-level concepts exist: `SMS Balance`, Employee `Cash in Hand`, and `Accounts` cash/bank ledger.
2. **Honesty — Never Fake or Invent Data:**
   - Unavailable telemetry/metrics must show `"—"`, `"Unknown"`, or `"No live data"` — never `0`, dummy GPS coordinates, or fake alert confirmations.
   - A MikroTik that has never completed a sync shows **`Unknown`** (never `Connected` and never `Offline`). `Unknown` never counts as Offline or triggers Area Down alerts.
3. **Strict Language & Formatting Switch (`EN` / `বাংলা`):**
   - Every visible label, title, button, modal, toast, placeholder, badge, table header, and empty state must follow the active toggle (`i18n.ts`).
   - **Never mix two languages in one label** (zero bracketed forms like `"সক্রিয় (Active)"`).
   - **`EN` mode:** 100% English strings + Latin digits (`0–9`).
   - **`বাংলা` mode:** 100% Bangla strings + Bengali digits (`০–৯`) via shared helpers in `apps/web/lib/format.ts` (`formatNum`, `formatMoney`, `formatDisplayDate`, `formatDateTime`, `formatStatusLabel`).
   - **Never translate:** client names, PPPoE usernames, package names, POP/Zone/Area names, employee/reseller names, router names, or technical/brand terms (`PPPoE`, `MikroTik`, `OLT`, `ONU`, `IP`, `API`, `Mbps`, `bKash`, `Nagad`, `SSLCommerz`, `ShurjoPay`, `SMS`, `CSV`, `PDF`).
   - Taka sign `৳` (`U+09F3`) must render properly everywhere using `Noto Sans Bengali` / Bangla-capable fonts (never rendering as `"b"`).
4. **Validation & Security Discipline:**
   - Reject negative prices/time/data and discounts greater than the bill on the **backend** (`Discount` can never create money).
   - Required fields must be marked (`*`); error messages must clearly name the offending/missing field; `"undefined"` must **never** appear in UI or error messages.
   - Permissions must be enforced on backend routes (`requirePermission(...)` / role checks), not just hidden in the UI. Every money/permission action writes to the **Activity Log**.
5. **Theme Support:**
   - Default theme on first load & `/login/` is **Light** (`:root` / `data-theme="light"`). User can toggle Light/Dark (persisted per user in `/v1/auth/preferences`). Every page, modal, pill, table, and dropdown menu must look clean in both Light and Dark themes.
6. **Out of Scope (Do Not Build):**
   - **RADIUS** is explicitly NOT part of this project. (Hotspot is included since 24 Dec 2026, at the owner's request: RouterOS API only, see `packages/db/src/hotspot.ts` and `/hotspot/`.) Do not modify working PPPoE sync logic unless fixing a reported bug.

---

## 3. Confirmed Architectural & Business Logic Across Every Module

### 3.1 Sidebar & Navigation (`apps/web/components/Shell.tsx`)
- **Single-Open Accordion:** Only one expandable module group (`Billing & Collection`, `Network`, `Reseller`) can be open at a time. Opening one closes the others. On page load/navigation, only the group containing the current route auto-opens. Collapsed icon-only mode stays intact.
- **Confirmed Sidebar Structure:**
  - `Dashboard` (`/`)
  - `Billing & Collection` -> `Total Collection` (`/collect/`), `Due` (`/due/`), `Free` (`/due/?tab=free`), `VIP` (`/due/?tab=vip`), `Advance` (`/due/?tab=advance`), `Reseller Due` (`/due/?tab=resellers`), `Employee Collection & Deposit` (`/due/?tab=deposits`), `Unmatched Payments` (`/due/?tab=unmatched`), `VAT Report` (`/due/?tab=vat`), `Refunds Report` (`/due/?tab=refunds`), `Offers & Ranking` (`/vouchers/`), `Expire Pay Portal` (`/portal-expire/`)
  - `Clients` (`/clients/`)
  - `Network` -> `MikroTik` (`/mikrotik/`), `Packages` (`/packages/`), `OLT` (`/olt/`), `OLT Users` (`/olt/?tab=users` / OLT Users view), `Network Diagram` (`/network-diagram/`), `GIS Map` (`/gis-map/`), `Online/Offline` (`/online/`), `POP/Zone/Area` (`/hierarchy/`), `Bandwidth` (`/bandwidth/`), `Network Alerts` (`/alerts/`), `IP Log` (`/ip-logs/`)
  - `Support Tickets` (`/tickets/`), `Field Schedule` (`/field-schedule/`), `Expiry Calendar` (`/expiry-calendar/`)
  - `Reseller` (`/resellers/...`), `Employee` (`/employees/`), `Accounts` (`/accounts/`), `Asset Management` (`/assets/`), `Call Center` (`/call-center/`), `Customer App` (`/customer-app/`), `SMS` (`/sms/`), `Inventory` (`/inventory/`), `Activity Log` (`/activity/`), `Settings` (`/settings/`)
- Top bar also contains: Global Client Search (`Name / PPPoE / Phone`), Quick `+` button (Short Add Client), `EN / বাংলা` switch, Light/Dark toggle, `SMS Balance`, Notification Bell (25-item scrollable history, Read/Unread badges, timestamps, `Mark all read`), Branch Switcher, User Menu (`My Profile ›`, `Settings ›`, `My Package ›` for Merchant only, `Help & Support ›`, Theme toggle, Logout).

### 3.2 Collection Responsibility & Billing Math (`collect/page.tsx`, `due/page.tsx`, `billing.ts`, `cleared-billing.ts`, `reports.ts`, `billing-v2.ts`, `vouchers.ts`)
- **Confirmation 1 (Money Responsibility):** Whoever performs a recharge/collection is auto-recorded as `Received By` (never typed manually).
  - Employee or Branch Manager collection -> enters their personal `Cash in Hand` ledger -> deposited to Merchant via `Employee Collection & Deposit`.
  - Merchant collection -> goes directly into Merchant's own ledger.
- **Confirmation 3 (Unified Billing & Collection UI):**
  - `/collect/` and `/due/` share the **`Billing & Collection`** header and **12-pill sub-navigation bar**: `Total Collection`, `Due`, `Free`, `VIP`, `Advance`, `Reseller Due`, `Employee Collection & Deposit`, `Unmatched Payments`, `Client Report Filter`, `Coupon Management`, `VAT Report`, `Refunds Report`.
  - `/collect/` has a live search bar (`Name / PPPoE / Phone (min 3 chars)`) wired to `GET /v1/merchant/reports/total-collection?q=`.
  - `/due/` renders **Normal Due** and **VIP Due** as two separate tables with separate `Section Subtotal` pills, while summary cards show Normal Due + VIP Due + combined Total Due. `Unmatched Payments` lives inside Billing & Collection.
- **Recharge / Overpayment / Advance / Due Rules:**
  - Partial recharge -> unpaid remainder becomes `Due` (partial due cap default `৳200`).
  - Overpayment -> full month(s) recharge, leftover becomes `Advance`.
  - Advance of any amount auto-calculates months/days and waits until a full bill accumulates before triggering a recharge. Second recharge in the same month goes to `Advance`.
  - Paying **Due** never turns an expired line ON; only current-month recharge activates the line.
  - **Blocked Clients:** `status === "blocked"` (`is_blocked`) **cannot be recharged** (Recharge button disabled on `/clients/`, `/due/`, `/clients/profile/` AND rejected on backend `/billing/recharge` and `/billing/collect-v2`). Merchant must unlock first.
  - Overdue `0` days displays **`Due today`** / **`আজ মেয়াদ`** (never `1-7 days`).
  - Expire-extension cap: **1–3 days** everywhere in specs and backend/UI.
  - Voucher discount: `Payable = Bill - Discount (+ VAT if VAT% > 0)`.
  - Transfer Payment (`POST /v1/merchant/clients/:id/transfer`): rejects blocked/inactive clients and inactive target resellers; carries and logs `dueCarriedPaisa` & `advanceCarriedPaisa`.
  - Coupons (`/v1/merchant/billing/coupons`): labelled form (`Coupon Code *`, `Discount (৳) *`, `Min Bill (৳)`, `Expiry Date`) + Active/Deactivate toggle.
  - Client Ranking (`/vouchers/`): excludes `blocked`, `inactive`, `expired`, `left` clients.
  - Client Report Filter (`/due/?tab=reports`): responsive aligned 4/5-column `.wiz-field` filter grid, `Past Month` (`<input type="month">`), From/To, selectable columns (no `Balance`), Merchant-only CSV / Excel (`.xls`) / PDF Print export (403 enforced for non-Merchant).
  - Expire Pay Portal (`/portal-expire/`, `/v1/public/expire-lookup`, `/v1/public/expire-pay`, `/v1/public/portal-tickets`): reachable from Billing sidebar & Settings White-Label; bilingual EN/বাংলা, lookup by PPPoE + optional tenant slug, Quick Pay (`bkash_personal`, `nagad_personal`, `gateway`), voucher & TrxID support, public ticket creation & reply thread.

### 3.3 Clients Onboarding & Profile (`/clients/`, `/clients/profile/`, `clients-v2.ts`)
- **`+ Add Client`** opens the **3-Step Long Wizard** directly; top-bar **`+`** opens **Quick Add (Less Info)** modal.
- **Step 1 (User Add):**
  - `Connection Type`: `PPPoE` or `MAC`.
    - `PPPoE` requires `MikroTik *` (`routerId` required when routers exist).
    - `MAC` hides `MikroTik` dropdown and **has NO `macAddress` field**; keeps `pppoeUsername` and `pppoePassword` inputs as designed.
  - BD Mobile validation enforced on both frontend (`isValidBdPhoneInput`) and backend (`normalizeBdPhone` / `assertValidBdPhone`).
  - Pressing **Enter** inside wizard inputs does **not** close or submit the wizard accidentally. Closing with unsaved edits triggers `window.confirm` discard prompt.
  - Package Change dropdown on `/clients/profile/` shows **only** packages synced from that client's current MikroTik (or owner-permitted packages if not linked to a MikroTik / MAC).
- **Step 2 (User Details):** `POP / Zone / Area / Sub-area / Address / NID / Email / Photo / NID Doc / Alt Mobile / Google Map Location Link / Latitude (e.g. 24.3745) / Longitude (e.g. 88.6042)`.
- **Step 3 (Remaining):** `Bill Date (1–31)`, `Permanent Discount`, `VIP` / `Free` (mutually exclusive), `Reseller`, `ONU Vendor`, `ONU MAC`, `Fiber Meters Used`, `Notes`.
- **CSV Import:** Merchant direct upload inserts **straight into active Clients** (no pending approval). Pending queue applies **only** to Reseller CSV imports without direct-import permission. Dead routes (`/2fa/*`, `/pending-imports`, `/approve-imports`) were removed.
- **Profile Actions:** Includes **Subscriber Form Print/PDF** button and **Create Ticket** button (`/tickets/?clientId=...&clientName=...&pppoe=...`).

### 3.4 MikroTik, Packages, OLT, Network Diagram, GIS Map, Bandwidth (`/mikrotik/`, `/packages/`, `/olt/`, `/network-diagram/`, `/gis-map/`, `/bandwidth/`, `/alerts/`, `/ip-logs/`, `/online/`, `/hierarchy/`)
- **MikroTik Sync & Delete Safety:**
  - Package Sync & User Sync exist **only inside each router's `⋮` menu**.
  - `GET /v1/merchant/routers/:id/delete-preview` + `DELETE /v1/merchant/routers/:id`: returns `409` if clients are still linked; if only packages are linked, requires `mode=delete_packages | keep_unlinked` (`No MikroTik`).
  - **Live Test & Latency:** `testUnsavedRouterConnection` & `testLiveRouterConnection` (`packages/db/src/mikrotik-service.ts`) measure round-trip `latencyMs` via `performance.now()`. `apps/web/app/mikrotik/page.tsx` renders successful connection tests using green `.success` styling (`Connected. Model: ... , RouterOS: ... · Latency: X ms`).
- **Packages (`/packages/`):** Read-only sync view (no `+ Add Package` button), displays `Real Speed` (`Mbps`) and source router name or `No MikroTik`.
- **OLT / ONU (`/olt/`):** TX + RX power columns, keyed React Fragments (no React key warning), confirmation modal before Reboot/Enable/Disable, `Disable-on-OLT` badge.
- **Network Diagram (`/network-diagram/`):** Left-to-right tree (`MikroTik → OLT → PON → ONU`), dotted theme-aware canvas, two independent search bars (PPPoE username & OLT name), `- / + / Fit` canvas controls.
- **GIS Map (`/gis-map/` & `dec14-modules.ts` `/gis/nodes`):**
  - Uses real client coordinates only (`Clients without coordinates` card + banner permanently visible). Fixed `onu.last_synced_at` SQL bug in `/gis/nodes` so map loads 200 OK cleanly and displays errors visibly if any request fails.
  - Markers use Esri Street / Esri Imagery / OSM DE tiles with MarkerCluster (`globalThis.L` bound cleanly). Client popup shows Name, status pill, PPPoE, Package + Mbps, Expire Date, Due, ONU RX, `tel:` link, Hierarchy path, `View Profile`.
- **Bandwidth & Area Down Alerts:** Real-time SSE/delta updates or honest `No live data`, 12-month history (`availableMonths`), configurable area-down alert thresholds + BotFather setup steps + real Telegram alert integration + Acknowledge/Recover lifecycle.

### 3.5 Support Tickets vs Field Schedule Segregation (`/tickets/`, `/field-schedule/`)
- **Strict Team Isolation:** Support team and Field team cannot see each other's work (enforced in backend SQL/permissions + UI).
- **Support Tickets (`/tickets/`):**
  - Merchant-editable Topics (default SLA: Fiber Cut 4h, Line 8h, ONU Power 12h, Slow 24h, Billing 48h, New Connection 72h).
  - Opening New Ticket from `/clients/` Ticket icon or `/clients/profile/` (`?clientId=...&clientName=...&pppoe=...`) **pre-fills the PPPoE search input (`q`) AND auto-loads `Load Client Info`** (recent 30-day payments & tickets card).
  - Fiber Cut tickets default assignee SMS ON and client SMS OFF; Solved triggers client SMS; Resolved auto-closes after 3 days with SMS; Close requires mandatory Close Comment; Internal Notes hidden from clients.
  - New Connection tickets detect duplicate open applicant phone numbers and prefill client creation + MikroTik secret push.
- **Field Schedule (`/field-schedule/`):**
  - New Connection & Fiber maintenance/cut jobs, Today/Tomorrow/Week schedule, double-booking conflict warning, stock link (`fiber` meters taken out / returned to Inventory), `finished` -> Merchant `Complete` -> delete guard, `Reschedule` when client unavailable.

### 3.6 Other Operational Modules (`sms`, `assets`, `inventory`, `employees`, `resellers`, `accounts`, `call-center`, `activity`, `settings`)
- **SMS (`/sms/`):** Separate `Text` & `Voice` tabs, real per-SMS rate (no fake `৳0.00`), working template loader + Bangla variable legend + sample preview + segment/cost preview; stops all SMS when balance is `৳0`; Voice tab supports audio upload + default recording + call log + separate Voice balance/toggle.
- **Fixed Assets (`/assets/`):** Purchase price stays exact (`৳18,000` never mutates to `৳17,500`), Asset Move UI + history, permission-gated Edit & name-confirmed Delete with Activity Log.
- **Inventory (`/inventory/`):** Fiber, TJ box (`2/4/8/10/12`), splitters (`1:2/1:4/1:8/1:16`, multiple splitters per TJ box), serial/MAC registry, custodian, low-stock alert, Purchase creates Accounts expense, Damaged ONU section.
- **Activity Log (`/activity/`):** 45-day retention window, `?q=` search, `actorName`, human-readable descriptions.
- **Call Center (`/call-center/`):** Simulator phone input starts empty (`""`), screen-pop support.
- **Resellers (`/resellers/`):** Mid-month pro-rata invoice + extendable expiry + Merchant `Login-as-Reseller` impersonation with restore & Activity Log.
- **Profile & Auth Security (`0030_group6_auth_lockout.sql`, `auth.ts`, `employees.ts`, `employees/page.tsx`, `ProfilePanel.tsx`, `lib/api.ts`):**
  - **Login Lockout:** 5 wrong passwords -> 15-minute soft lock (`423`) + `super_admin_notifications` insert; 3 more (8 total) -> hard lock (`423`) until unlocked by **Merchant** (`POST /v1/merchant/employees/:id/unlock-login`) or **Super Admin** (`POST /v1/auth/super/unlock-login` with `x-super-admin-key`). Resets count on successful login.
  - **Merchant 5-Device Cap:** `POST /v1/auth/login` limits `role === "merchant"` to 5 distinct active devices (`device_key` from `x-device-id` header or `ip|ua`), returning `409` on 6th distinct device until a session is signed out.
  - `/profile/` displays Active Sessions & Login History (`2FA` removed).
  - `apps/web/lib/api.ts` includes transient `GET` retry & readable network error handling.

---

## 4. Exact Current State — Where Work Stopped

### 4.1 Verified Work (`HEAD d4b3d81` + Uncommitted Fixes)
- **Groups 1, 2, 3:** Previously verified & pushed (`ad55140`).
- **Groups 4 & 5 (`4.1`–`5.7`):** Previously verified & pushed (`d4b3d81`).
- **Uncommitted Changes Currently on Disk (over `d4b3d81`):**
  - Modified (`19` files): `apps/api/src/app.ts`, `apps/api/src/routes/auth.ts`, `apps/api/src/routes/dec14-modules.ts`, `apps/api/src/routes/employees.ts`, `apps/api/src/routes/reports.ts`, `apps/web/app/collect/page.tsx`, `apps/web/app/due/page.tsx`, `apps/web/app/employees/page.tsx`, `apps/web/app/gis-map/page.tsx`, `apps/web/app/globals.css`, `apps/web/app/mikrotik/page.tsx`, `apps/web/app/page.tsx`, `apps/web/app/portal-expire/page.tsx`, `apps/web/app/settings/page.tsx`, `apps/web/app/tickets/page.tsx`, `apps/web/components/Shell.tsx`, `apps/web/lib/api.ts`, `apps/web/lib/i18n.ts`, `packages/db/src/mikrotik-service.ts`
  - New file (`1` file): `packages/db/migrations/0030_group6_auth_lockout.sql`
- **Latest Observed Checks:**
  - `pnpm --filter @isp/db build` -> **PASS**
  - `pnpm typecheck` (`task-8494`) -> **PASS** (`10/10` tasks succeeded, exit `0`)
  - Playwright `verify-group6.mjs` (`task-8495`):
    - **PASS:** `WEEKLY_CHART` (Sat–Fri / শনি–শুক্র + Custom Range horizontal scroll with sticky Y-axis), `6.1` (Wizard PPPoE/MAC + Enter guard + Step 2 Lat/Lng placeholders + BD phone 400), `6.2` (Router delete guard + temp router delete 200 + zero `"undefined"`), `6.3` (0-day `Due today` + Blocked Recharge disabled in UI & rejected `400` in API), `6.4` (Coupons labelled modal + Ranking excludes blocked/expired on `/vouchers/`), `6.5` (Client Reports aligned grid, Past Month, exports, zero Balance), `6.6` (Packages no Add button + Real Speed), `6.7` (`/gis/nodes` `200`, Esri map + Rajshahi pins + unpinned card + popup fields), `6.8` (Bandwidth 12 months, Activity 45d, Call Center empty input, Settings NID hint, Notification Bell accessible & opens), `6.9` (Settings White-Label link + `/portal-expire/` EN & বাংলা), `TICKET_PREFILL` (opening Ticket from `/clients/` row pre-fills PPPoE username & auto-loads Client Info), **0 unexpected console errors**, **0 JS pageErrors**, **0 server 5xx**!
    - **PASS inside `6.10`:** Merchant 6th distinct device blocked (`6thDevice=409`) & Profile Active Sessions visible (`profileSessions=true`).

### 4.2 Known Unfinished / Unverified Items at Handoff (MUST DO NEXT)
1. **Fix & Re-Verify `6.10` Employee Lockout End-to-End:** In `verify-group6.mjs`, `POST /v1/merchant/employees` returned status `>= 400` so the synthetic test returned early before running the 5-wrong-password (`423`) -> Super Admin notification -> Merchant `Unlock Login` (`200`) -> re-login (`200`) verification. Also inspect the `Employees` table UI lock badge & `Unlock Login` button in Chrome after locking a test employee.
2. **Verify MikroTik Green `.success` Banner + `Latency: X ms` Visually:** Code is implemented in `packages/db/src/mikrotik-service.ts`, `apps/web/app/globals.css`, `apps/web/lib/i18n.ts`, `apps/web/app/mikrotik/page.tsx` and `@isp/db` is built + typechecked, **but has not yet been visually screenshot-verified** against a live RouterOS test response on `/mikrotik/`.
3. **Verify Light & Dark Themes on `/clients/` (and key pages) Visually:** Capture and visually inspect `g6_clients_light.png` & `g6_clients_dark.png` on the current uncommitted code.
4. **Run Full Workspace Test Suite (`pnpm test` across all packages):** Execute backend/domain/authz/crypto/db/api tests and ensure 0 failures & 0 skipped failing assertions (check if any API test in `apps/api/test` hits the 5-device cap or new `normalizeBdPhone` strictness).
5. **Group 7 / Final Full-Panel Polish Sweep:**
   - Visit every sidebar route in **EN** and **বাংলা** and **Light** and **Dark** themes; confirm 0 mixed strings, 0 `"undefined"`, 0 client `"Balance"` labels, 0 overlapping controls, 0 console/5xx errors.
   - Clean up any temporary `qa_*` test records if needed.
6. **Docs Update & GitHub Push:**
   - Update `README.md` / project checklists to match final state (including 1–3 day expire extension, lockout/5-device cap, unified Billing & Collection filter).
   - Commit all uncommitted files + `0030_group6_auth_lockout.sql` + this file and `git push origin main`.

---

## 5. Exact Immediate Checklist for the Next AI Session

1. Read this file (`AUTONOVAQ_AI_HANDOVER.md`) and confirm localhost (`:3000` & `:8787`) is running cleanly.
2. Inspect why `POST /v1/merchant/employees` rejected the synthetic `qa_lock_*` payload in `6.10` (`employees.ts` schema/permission/branch check), fix either the test payload or any real bug, and verify the full lockout -> Super Admin alert -> Merchant UI Unlock -> re-login flow in Chrome with screenshots.
3. Verify MikroTik `.success` green banner + `Latency: X ms` (via live router test or mocked RouterOS socket in test) + capture Light/Dark `/clients/` screenshots.
4. Run `pnpm --filter @isp/authz build; pnpm --filter @isp/domain build; pnpm --filter @isp/db build; pnpm typecheck; pnpm test` and fix any failure without weakening assertions.
5. Run a final whole-panel EN + বাংলা + Light + Dark Playwright sweep (`0` errors), update `README.md` if needed, `git add -A`, commit cleanly, and `git push origin main`.


---

## 6. Recent Completed Updates (Recharge Fix, MAC Clients & Mandatory Branch)

- **Mandatory Branch (`0031_mandatory_branch.sql`):** Backfilled empty-branch clients & MikroTik routers to default branch (`Rajshahi Main Branch`), enforced branch on Add/Edit/Sync, and synced Global Search with client list across branches.
- **Recharge Fix (`0032_recharge_and_mac.sql`, `billing-v2.ts`, `billing.ts`, `RechargeModal.tsx`):**
  - Full client identification header (`code`, `name`, `PPPoE/MAC`, `phone`, `package`) + 5-card money/expiry strip (`Monthly Bill`, `Current Due`, `Advance`, `Current Expiry`, `New Expiry`).
  - Checkbox-driven allocation (`Monthly Bill`, `Collect Due` with editable `Due Amount` & live `New Due` preview, `Advance Payment`), automatic Payment Date (today), and amount-driven expiry extension (overpay extends full months + puts remainder in Advance; subsequent payments auto-draw from Advance when `Paid + Advance >= Bill`; `< Bill` does not extend expiry).
  - Already-paid protection warning, manual discount + mandatory reason, mandatory TrxID & Sender Number for non-cash, `Send SMS` (disabled at `৳0`), `Print Receipt`, 2-step confirmation summary, and detailed success notice.
- **MAC Client Lifecycle (`0032_recharge_and_mac.sql`, `clients-v2.ts`, `mikrotik.ts`, `mikrotik-service.ts`, `online-sessions.ts`, `clients/page.tsx`):**
  - `pppoe_username` nullable for MAC clients; unique partial index on `(tenant_id, router_id, lower(mac_address))`.
  - MAC clients default to `No MikroTik` (`Unknown`) on Add/Edit so they appear in `/mikrotik/` -> `Unknown Client` and can be Bulk Pushed (`/ip/dhcp-server/lease` + `/queue/simple`) to a MikroTik router later.
  - Lock/Unlock/Inactive/Expire toggles disable/enable the DHCP lease & Simple Queue on the assigned MikroTik; `pollRouterActiveSessions` updates MAC online status from `/ip/dhcp-server/lease/print`.
- **Clients Table Compact Bulk Actions (`clients/page.tsx`):** Replaced the full-width bulk banner with a highlighted circular action button next to `+ Add Client` so row selection never shifts the table layout.

### Client Profile Fix Pass (22 December 2026)
- **Header PPPoE + Masked Password:** Added `Pass: ••••••` with Eye reveal (`password:reveal` -> Activity Log `client.password.revealed`) & Copy button in top profile header; kept Edit Client password masked (`type="password"`) by default.
- **Confirmations & Trash:** Added in-app confirmation modal showing client name & PPPoE/MAC for **Move to Trash**, **Lock**, **Inactive**, **Line Off**, and **Session Clear**.
- **Discount Cap & Payable Math:** Merchant discount cap uses client's package price (not `৳0`); `RechargeModal` shows `Payable = (Bill - Discount) + VAT - Advance`.
- **Ticket Topics & Call End:** `GET /v1/merchant/tickets/topics` auto-seeds default SLA topics when empty; CTI Screen Pop adds `End Call` and auto-expires stale `ringing` calls after 45s.
- **Bind MAC, MikroTik Re-sync, Outbox Queue Worker & Packages:** `POST /mac-bind` & `POST /push-secret` log results and report honest `pushed` / `queued_unreachable` / `no_router` status; added 8s background outbox worker loop (`processCommandQueueBatch`); added `speedPriceWarning` in `packages.ts` and fixed `50Mbps` (`৳750`) > `30Mbps` (`৳630`).
- **Labels, Empty States & IP Log:** Humanized `Missing fields` (`Full Address, POP, Area, Location`), clean Connection Path labels, single `No live data` empty state, `open_sessions` included in `GET /ip-logs/client/:clientId`, consistent `Days (1–3)` and `Monthly Bill Day (1–31)`.

### SaaS platform, OLT readers and redesign (23 December 2026)
- **Read first:** [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) (features), [docs/PRODUCTION.md](docs/PRODUCTION.md) (go-live). `pnpm demo` runs everything locally with sample data.
- **Platform (`0037_saas_platform.sql`, `platform.ts`, `routes/platform.ts`, `public-saas.ts`, `subscription.ts`, `lib/entitlements.ts`):** the console uses the `isp_platform` database role and its own cookie `psid`; merchants keep `isp_app` + RLS. New tables need explicit GRANTs for each role. Plan limits and modules are enforced in the API, not only hidden in the panel. An ended plan never deletes data or cuts a customer's line.
- **Customer portal (`0035`, `portal-claims.ts`, `routes/public-portal.ts`):** a TrxID typed by a customer is only a claim. It pays the bill when it matches a received payment, or when the merchant approves it.
- **Remote router (`0034`):** consent needs the connection password; panel cookies never pass through the proxy (tested).
- **OLT (`0036`, `snmp-client.ts`, `olt-drivers.ts`, `olt-sync.ts`):** VSOL, BDCOM, Corelink, C-DATA. Verified with simulated devices only; ONU write actions stay blocked.
- **Added 24 December 2026 (`0042`–`0046`):**
  - Trash per section: call `keepDeleted` (`packages/db/src/deleted.ts`) before a DELETE and put `<SectionTrash section="…">` on the page.
  - A client cannot be added without a **connection date**. In the BTRC report connection_type is always Wired, distribution point NOC and connectivity_type Shared; dates are yyyy-mm-dd.
  - Permission `branches.all`: open a client of any branch. The merchant always can.
  - Bank and cash figures are only what the merchant wrote down (`cash_entries`, `bank_transactions`). The software is not connected to a bank.
  - Money taken for goods lives in `inventory_sales` and counts as income where `cancelled_at IS NULL`.
  - A customer can change the app login password if the merchant allows it, **never** the PPPoE password.
  - Clocks are 12-hour with AM/PM (`lib/format.ts`).
  - The dashboard's month (bill, old due, advance, reseller, connection fee, sales) and `/monthly-report/` both read `apps/api/src/lib/monthly-collection.ts`, so a box always equals its report. The due and advance parts of a payment come from its activity entry: a new way to take money must write `paymentId` with `payDuePaisa` / `advance…` there.
  - SMS and voice are paid from one balance. The top bar shows the voice side as the minutes that balance buys.
- **Design:** tokens in `globals.css` (`--signal`, `--ok`, `--red`, `--amber`, `--chart-1..5`, `--btn`). No fixed colours and no emoji: use `<Icon>`. Row menus use `ref={floatMenu()}`. New text goes in `i18n-saas.ts`; server errors reach the user through `errText()`.

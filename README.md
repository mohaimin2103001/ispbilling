# AutoNovaQ ISP

Multi-tenant ISP billing and network-management platform for the Bangladesh market.
**Stack:** Next.js static export on Cloudflare Pages · Hono (Node) API on VPS · PostgreSQL · Cloudflare in front.

- **Walkthrough of every feature: [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md)**
- Going live: [docs/PRODUCTION.md](docs/PRODUCTION.md)
- Product spec: [isp-billing-full-project-prompt-v2.md](isp-billing-full-project-prompt-v2.md)
- Approved UI: [demo-isp-billing-panel.html](demo-isp-billing-panel.html)
- Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

## Try it

```powershell
pnpm install
pnpm demo           # own database, sample data, http://localhost:3000
```

## Status

The spec has 37 features. This repo implements the **Cleared Modules v1 backend, Live MikroTik RouterOS API (RouterOS API only — no RADIUS), and the Full Web UI**.
Automated tests (unit, embedded PostgreSQL integration, and HTTP e2e including live RouterOS TCP protocol tests) verify all core paths.

### Built and tested

| Feature (spec #) | What exists |
|---|---|
| Client management (2) | PPPoE Clients redesign (+ Add Client, totals/counts cards, inline password reveal, status pills, Last Online, Router MAC & OUI vendor + warn/block MAC binding, sensitive edit permission gates, 23 row/profile actions, 14 bulk actions, BTRC Export CSV, Bulk CSV Data linked by package ID, and permission-gated Reseller CSV Pending Approval); PPPoE passwords encrypted at rest (AES-256-GCM, per-tenant key) |
| Packages (3) | Create/list with Package DB ID, real speed vs Display Speed and MikroTik profile mapping |
| POP / Zone / Area (4) | Fixed `Branch → POP → Zone → Area` hierarchy (`/hierarchy/`): 4 summary cards, real hierarchy strip, branch filter, 3-tab (`POP` / `Zone` / `Sub-Zone / Area`) CRUD + Move + Rename + Delete guards with child/client counts, exact Area → Zone → POP collection/due rollups, and cascading `POP → Zone → Area` selectors across Client Add/Edit/Profile/List/Bulk/Transfer |
| Billing & invoice (5) | Fixed-day nightly billing run (idempotent, bill-day clamping, permanent discount, advance auto-applied) |
| Collection & payment (6) | Cash/bKash/Nagad collection; FIFO allocation; partial/advance; idempotency keys; duplicate TrxID blocked by the database; concurrent payments safe |
| Webhook payment system (6) | HMAC-signed send-money webhook (replay window), match username → mobile → amount, never guesses; Unmatched Payments list + manual assign |
| Due management (7) | Expiry sweep, promise date, auto-reactivation on payment (router commands are queued jobs) |
| Support tickets (17) | Topics with mandatory SLA, 75% reminder, escalation on breach, 3-day auto-close, close comment required, client's last-30-day tickets shown |
| Employees & permissions (13) | 4-tab Employee module (`Employees`, `Roles`, `Permissions`, `Payroll`): auto-generated non-editable `EMP-001` IDs, unique Username + Email panel login, 4-group Add/Edit form (`Personal Details`, `Login & ID`, `Job`, `Salary`), custom Roles with Copy-From & delete employee-count guard (Merchant fixed), per-employee Permission Matrix across 8 modules with `Custom` override badges & backend enforcement, multi-branch + `Specific Clients` + Global Search scoping, Monthly Payroll with Cash/Bank account balance deduction, Salary expense creation under Home Branch, and double-pay protection |
| SMS (14) | Templates (Bangla variables `{paid_amount}`, `{monthly_bill}`, `{due_amount}` with live sample preview), prepaid wallet, exact segment cost (Bangla = UCS-2 70/67), refund-on-failure once, low-balance alert, cannot overdraw under concurrency |
| Inventory (20) | Type → sub-type (max 2 levels, DB-enforced), append-only +/- ledger, no negative stock under concurrency, low-stock alert, profit by type |
| Accounts & expenditure (19) | Expense categories/entries, per-month totals (reset by construction, history kept), income vs expense |
| Activity log (22) | Hash-chained, append-only; `/activity/verify` pinpoints any tampering |
| Trash (26) | Soft delete, restore, permanent delete only when there is no financial history |
| Dashboard (1) | Role-scoped summary, user-chosen date range chart, clickable cards (Expired vs Due), MikroTik router selector, SMS balance, bn/en & dark/light toggles, Less-Info quick add, Global Search |
| MikroTik & Sync (4) | Real RouterOS TCP/TLS binary API only (no RADIUS, plaintext 8728 & API-SSL 8729, pre-6.43 challenge + 6.43+/7.x login, empty password & host:port normalization, saved-password Edit test), CGNAT outbound SSTP Tunnel mode, CPU/RAM/WAN Ping 24h telemetry, Command Queue with 5-retry exponential backoff, Add/Edit with real Test Connection & Sync Time (1/5/10/30 min), Failed test still saves (`connected`/`failed`/`unknown`), router-first selective Package Sync, direct Select Clients import (no pending queue), Bulk Push report, Auto-Heal + alerts + Trash exclusion |
| Bandwidth & Alerts (10, 11) | Bandwidth & Traffic Monitor (`/bandwidth/`) backed by MikroTik delta syncs into `bandwidth_daily_aggregates`: month selector (past months preserved + `Lifetime Total`), 5 summary cards, day-wise `Upload` & `Download` graph + table, Top 10 Ranked Users, searchable/sortable client table with live traffic (`No live data` when unavailable); Unified Network Alert Center (`/alerts/`) with `Active → Acknowledged → Resolved` lifecycle, Area Down hierarchical correlation (`PON → Box → Area → Zone → POP`, Telegram Bot alerts + reseller chat routing), 3× Abnormal Bandwidth detection (>=14d baseline), and Dashboard/Bell parity |
| Branch Isolation (6) | Per-employee branch permissions (`employee_branches`), manual branch entry (`POST /v1/merchant/branches/enter`), no branch switcher on dashboard, Resellers never see Branch |
| Merchant Profile | Separated Personal (masked NID + private doc, OTP mobile/email change, Division/District/Thana) & Business (logo live preview, support info), sessions (no 2FA anywhere) |
| Settings (Merchant-gated) | Profile, My Package, User Limit, Invoice (with VAT enable/rate & 4-line VAT receipts), Payment (Online Gateway masked secrets + Send Money Add/Edit/Delete), Currency, Language & Country, Telegram Bot Alerts (BotFather token + recipient chat IDs + test send), White-Label Branding (`#0f9d58` theme, CNAME, free subdomain), Vendor-configured Extra Services (`white_label` ৳5,000 + free Extra Branch + PDF vendor invoices); NO 2FA anywhere |
| Reports & Tax (in-section) | No standalone Reports menu: Total Collection, VAT Report, Refunds Report, and Due (POP → Zone → `areasWithDue` filter) live in Billing & Collection (`/due/`); BTRC Subscriber CSV Export lives inside Clients (`/clients/`) |
| Brand & Logo UI | Top-left corner logo block (Merchant ISP logo or AutoNovaQ inline SVG fallback + business name) as a Dashboard backlink, large AutoNovaQ mark on login page, SVG+PNG favicons |
| Client Add Wizard | Clients page 3-step Add Wizard (User Add with duplicate PPPoE check, User Details, Remaining Details) + Client Profile completeness view; top-bar `+` stays Less Info |
| Online / Offline (Live) | 30s background RouterOS `/ppp/active/print` poller with `open_sessions`, `ip_sessions` history, `bandwidth_daily_aggregates`, Unknown status on unreachable routers, duplicate login detection, Disconnect & Session Clear with Activity Log |
| Client Section Backend (Parts 1–4) | Less Info & Wizard with router-failure warning, Lock/Unlock rules, Bulk Actions preview/run/jobs, VAT calculation & Payment Refund (collector cash debit + current-month expiry rollback), Bulk Data Excel update, `received_by` snapshots, Advance Apply, Single Client Transfer, Reference Edit (`payment.reference_edit`), Closed-Month Payment Replace validity rollback, Due-only collection never reactivates line |
| Client Section UI (Part 3) | 5 quick row actions on Clients list, full Client Profile (Documents, Bandwidth usage, Last Online 4-case formatter, MikroTik→OLT→PON→ONU + 4-tier optical dBm + Router MAC binding, 3 Money buckets, Payment History + VAT Receipt + Replace + Refund, Typed Notes, Location), Package Change scoped strictly to current MikroTik synced packages, Expiry Extension **1–3 days** cap, Due/Promise Date, Discount, Advance Apply, Transfer, Expiry Calendar |
| OLT & OLT Users (5) | Unified OLT & OLT Users module (`/olt/` & `/olt/?tab=users`, no separate ONU menu item): 30-min auto-sync, Extra Users tab & counter, 27-brand Bangladesh OUI vendor detection, 4-step PPPoE live match, 4-grade RX colors (`-12..-24` green, `-24..-27` yellow, `< -27` red, `> -12` yellow too strong), distance/voltage/temp/model/match source columns, stale sync warning, and unverified-vendor write guard on ONU Reboot/Enable/Disable |
| Network Diagram (Feature 36) | Auto 3-tier topology (`MikroTik → OLT → PON → ONU`) on n8n-style dark dotted canvas with zoom/pan, MikroTik overview cards, offline dimming, Fiber Cut / POP Power alert badges, OLT & PPPoE search, 5-column PON ONU table, and `Edit Connections` uplink port assignment |
| IP Log Server (Feature 32) | BTRC-compliant full-path IP Log (`/ip-logs/`): 4 summary cards, Live Sessions (`user → assigned IP → public IP [Direct/NAT] → MikroTik → OLT+PON` or `—`), Reverse Search (Assigned & Public IP, Activity Log audited, CSV export & print), filtered/paginated Session History across hot & 90-day archived tables (no delete anywhere) |
| Full i18n & DD/MM/YYYY | Central `i18n.ts` dictionary covering all 28 pages & popups in Bangla and English; `<DateInput>` component displays `DD/MM/YYYY` across all date inputs |
| Resellers & Sub-Resellers | Direct reseller table + expandable Sub-Reseller hierarchy (`parent_user_id`), Copyable Database ID, Custom Client ID Prefix & MAC Partner toggle (Bulk CSV only, zero auto-cutoff), Documents checklist, Granular Permission Matrix, Router-first Package Permit & OLT Permit, **1–3 days** expire-extension limit (`max_extend_days`), Reseller Telegram Chat ID routing, Reseller CSV Pending Approval (with mandatory Reject reason), Live Collect Payment (`reseller_ledger`) shared with Billing Reseller Due |
| Dec 10–14 New Modules | GIS Map (`/gis-map/`, Leaflet + OpenStreetMap + MarkerCluster, zero fake pins or fiber route lines, flexible hierarchy breadcrumb); Field Schedule (`/field-schedule/`, technician slots with double-book warning); Asset Management (`/assets/`, 6 categories + book value depreciation + maintenance expense + disposal); Offer Vouchers, 1-yr Printed Bearer Vouchers, 3-wrong-code lock/unlock, 100-pt Client Ranking & Referral Bonus (`/vouchers/`); White-Label Hosted Expire Lookup (`/portal-expire/`); Bilingual BN/EN/Banglish AI Assistant widget (`ai_assistant.use`) |
| Branch, Manager & Limits | Profile Switch Branch (`+ Add Branch` with Name, Address, Optional Manager — no Phone field; direct 1-click toggle for 2 branches, arrow submenu for >2), Home Branch & single Managed Branch per employee, Multi-branch checkbox access & Specific Client scoping (`employee_clients`), Merchant-wide Client Limit across all branches, Super Admin `max_branches` & configurable `partial_due_cap_paisa` (default `৳200`), Merchant-only My Package / User Limit |
| Billing & Collection / Tickets / Payroll / Accounts / Call Center | Single-open Accordion Module→Features sidebar (auto-opens active module; Call Center added; Network holds MikroTik, Packages, OLT, ONU, Network Diagram, POP/Zone/Area, Bandwidth, Network Alerts, IP Log, Online/Offline); Light theme default + per-user Light/Dark toggle & Login password show/hide eye button; 26-column Bulk CSV upload/download (New/Edit modes, Approved/Rejected CSV reports); Client ID series/patterns/PPPoE-as-ID + Owner transfer; Tickets with problem-type checklists, mandatory Resolution Note on Solved & New Connection fiber inventory sync/return; Customer App 15 global switches; Select Clients w/ Custom Calendar (`Cancel`/`OK` only) + Black List + Unknown Client Push; CTI Screen Pop & Click-to-Call; Coupons across all payment methods & Merchant-borne gateway charges; Monthly Profit view & panel Employee Notify |
| SaaS platform | Public site, self sign-up with a 30-day trial, plans with limits and modules enforced by the API, manual bKash/Nagad/bank plan payments, super admin console (`/admin/`) with roles, audit log, support sign-in, announcements and support desk |
| Customer page | `/portal-expire/`: bill lookup, TrxID claims checked against received payments, voucher, history and tickets behind the connection password |
| Multi-tenancy | Postgres Row-Level Security on every tenant table; cross-tenant attack tests over HTTP |

### Not built yet

Live MikroTik RouterOS API polling/sync (`apps/api/src/worker.ts`), UDP SNMPv2c OLT 30-min polling, and Outbox Command Queue retry worker run out of the box. Still intentionally excluded or future-phase: Hotspot / RADIUS, IP Pool, 2FA/OTP, Free/standalone Voice SMS, IP Phone/PBX, Live Team Chat, and Native Mobile Apps. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Run locally

```powershell
pnpm install
docker compose up -d                      # Postgres (+ TimescaleDB) and Valkey (optional for tests)
copy .env.example .env                    # then set MASTER_KEY_B64 (see the file)
pnpm db:migrate                           # as the owner role (DATABASE_ADMIN_URL)
# ALTER ROLE isp_app PASSWORD '...'; ALTER ROLE isp_platform PASSWORD '...'   # then use them in .env
```

Create the first super admin (see [docs/PRODUCTION.md](docs/PRODUCTION.md)), then add ISPs in the console or through sign-up. Or create one ISP by hand:

```powershell
$env:TENANT_SLUG="demo"; $env:TENANT_NAME="Demo ISP"; $env:OWNER_EMAIL="owner@demo.test"; $env:OWNER_PASSWORD="choose-a-long-passphrase"
pnpm --filter @isp/db bootstrap
```

```powershell
pnpm dev:api        # http://localhost:8787
pnpm --filter @isp/api worker   # nightly billing + SLA ticks (Asia/Dhaka)
pnpm dev:web        # http://localhost:3000
pnpm build          # packages, API, and the static web export (apps/web/out)
pnpm test           # the DB tests start an embedded PostgreSQL automatically
```

## Known gaps and decisions to revisit

- The money paths are verified on PostgreSQL 17 (embedded). Re-run `pnpm test` against your production major version (18) before launch.
- Passwords use scrypt (no native build step). Swap to Argon2id once native deps are approved.
- OLT readers (VSOL, BDCOM, Corelink, C-DATA) were tested against simulated devices only.
- `@hono/zod-openapi` / generated OpenAPI is not wired in; routes use `@hono/zod-validator`.
- Pricing follows the 2026-11-28 decision: ৳2/client to 10,000, then ৳1 only for clients beyond 10,000. Spec §4 still carries the old wording.
- Test-only dependency `embedded-postgres` is pinned to PG 17.12 (the package labels all releases "beta").

## CI

A ready-made GitHub Actions workflow is in [docs/ci-workflow.yml.example](docs/ci-workflow.yml.example). It was not pushed as `.github/workflows/ci.yml` because the credential used for the first push lacked GitHub's `workflow` scope. Copy it into place from an account/token that has that scope.

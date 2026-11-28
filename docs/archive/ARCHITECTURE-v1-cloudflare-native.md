# ISP Billing Platform — System Architecture (v1.0)

> **Status:** Proposed · **Date:** 2026-11-28 · **Scope:** All 37 features (Phase 1 is detailed most fully, later phases are designed in so nothing needs re-architecting)
> **Inputs:** `isp-billing-full-project-prompt-v2.md` (product spec, the source of truth) and `demo-isp-billing-panel.html` (the approved UI)
> **Stack (fixed):** Cloudflare-native · Hono API on Workers · D1 · Next.js frontends · pnpm + Turborepo monorepo

---

## 0. Executive summary

The platform is a **multi-tenant SaaS on Cloudflare's edge**. Each tenant is one **Merchant** (ISP). The design follows six principles:

1. **Billing is the source of truth, and the network converges to it.** Routers and RADIUS are treated as *replicas* of the billing state. A reconciliation engine computes a diff and applies it idempotently. It has dry-run previews and a mass-disable circuit breaker, and it never disconnects anyone just because a router is unreachable.
2. **Money is append-only.** All money goes through a double-entry ledger in integer paisa. Every money-moving command is serialized per tenant and protected by an idempotency key. Nothing is edited; mistakes are corrected with reversals.
3. **Cloudflare handles everything it can, and a small on-site Edge Agent handles the rest.** Workers cannot receive UDP, so they cannot run RADIUS, SNMP or syslog, and most routers and OLTs sit behind NAT. A small signed Go binary (the **Edge Agent**) runs at the ISP's POP. It opens an *outbound* WebSocket to a Durable Object, so the ISP never has to open an inbound port. It keeps RADIUS working even when the ISP's internet uplink to the cloud is down.
4. **Hot data and telemetry are stored separately.** Transactional data lives in **sharded D1**. High-volume time series go to **Analytics Engine**, and legally retained session and IP logs go to **R2 (Iceberg) through Pipelines**. This keeps every D1 database well under its 10 GB limit.
5. **One shared rule set.** Permissions, feature entitlements, validation schemas and domain math live in shared packages. The API, web panel and mobile apps all use them, so the UI and backend can never disagree about what a user may do.
6. **Bangla first.** All user-facing text is in Bangla, all business dates use the Asia/Dhaka timezone, amounts use ৳ with lakh grouping, SMS segments are counted correctly for Bangla text, and PDFs are rendered with proper Bangla glyph shaping.

### Key decisions at a glance

| Area | Decision | Why |
|---|---|---|
| Monorepo | pnpm workspaces + Turborepo | Fast cached builds, standard for TS monorepos |
| API | Hono + `@hono/zod-openapi` on Workers | Typed RPC client *and* an OpenAPI spec (needed for the mobile apps and partners) |
| ORM | Drizzle ORM (D1 driver) + drizzle-kit migrations | Type-safe, lightweight, first-class D1 support |
| Tenancy | Control-plane D1 + **pool of tenant shard D1s** (`tenant_id` on every row); large ISPs get a dedicated shard | D1 bindings are static, and each database has a single writer and a 10 GB cap. Sharding scales writes and storage horizontally |
| Serialization | `LedgerWriter` Durable Object per tenant for money commands | D1 has no interactive transactions, so a single-threaded actor makes money commands serializable |
| Network access | **Edge Agent** (Go) ↔ `AgentGateway` DO over outbound WSS. "Direct mode" (RouterOS REST/API-SSL from a Worker, optionally through Cloudflare Tunnel/VPC) is available for trials | NAT/CGNAT, UDP protocols (RADIUS, SNMP), and RADIUS must survive cloud outages |
| Realtime | Durable Objects + WebSocket Hibernation | Live sync log, live bandwidth, dashboards, team chat |
| Background work | Cron Triggers → Queues → consumers; **Workflows** for long multi-step jobs | Durable, retryable, observable |
| Telemetry | Analytics Engine (bandwidth/signal) · Pipelines → R2 Iceberg + R2 SQL (IP logs) | Cheap, unlimited retention for IP logs; D1 stays small |
| Files | R2 (private, signed URLs) | NID scans, photos, invoice PDFs, backups, exports |
| PDF | Browser Rendering (headless Chrome) from HTML templates | **Bangla conjuncts need HarfBuzz shaping.** pdf-lib and similar libraries render Bangla text incorrectly |
| Web | Next.js (App Router) on Workers via `@opennextjs/cloudflare`, service binding to the API | Edge SSR, zero-hop API calls |
| UI | Tailwind v4 + shadcn/ui primitives, re-themed to match the demo's emerald design pixel for pixel | The approved design must be reproduced exactly |
| Mobile | **Expo (React Native)**: one Client App and one Business App sharing `@isp/sdk`, `@isp/authz` and `@isp/i18n` | One codebase for Android and iOS, with shared logic *(needs your confirmation, see §22)* |
| Secrets | Envelope encryption (AES-256-GCM, per-tenant data key wrapped by a KEK held in Secrets Store) | PPPoE passwords must be recoverable for routers and RADIUS but never stored in plain text |

---

## 1. Cloudflare hard constraints and how this design handles them

| Constraint | Impact | Resolution |
|---|---|---|
| Workers make **outbound TCP only**. No UDP sockets, no inbound raw TCP | RADIUS (UDP 1812/1813/3799), SNMP (UDP 161) and syslog cannot run in Workers | The Edge Agent handles them on-site and talks to the cloud over a single outbound WSS connection |
| Routers and OLTs are usually on private or CGNAT addresses | The cloud cannot dial in to them | The agent dials out. Optionally, use a Cloudflare Tunnel + Workers VPC TCP connection for API-only "direct mode" |
| D1: **10 GB per database**, a single writer per database, 1 TB per account (can be raised), 50k databases per account | One shared database would eventually hit its ceiling and become a write bottleneck | Shard pool plus a telemetry lake. Each shard has a soft cap of about 6 GB, and a big tenant is moved to its own shard |
| D1 bindings are **static** (declared in wrangler config) | A database cannot be chosen at runtime by ID through a binding | Bind shards `DB_S00…DB_Snn`. The control plane maps each tenant to a shard. Adding a shard is a config change plus a deploy |
| D1 has **no interactive transactions** (`batch()` is atomic, but you cannot read and then branch inside it) | Read-modify-write races on balances | All money writes go through a per-tenant `LedgerWriter` DO, which is single-threaded. Batches also include a **guard statement** (§7.4) so a stale write aborts the whole batch |
| A Worker request has CPU/time limits; Queue messages are capped at 128 KB | Billing 10k clients in a single request is unsafe | **Workflows** run the job in steps (for example, 500 clients per step) and checkpoint after each one |
| Analytics Engine keeps data for about 3 months and samples it | Not suitable for legal records | Legal IP and session logs go to R2 through Pipelines. Analytics Engine holds only operational metrics |

---

## 2. System context

```mermaid
flowchart LR
  subgraph Users
    V[Vendor staff]:::u
    M[Merchant / Employees / Resellers]:::u
    C[Subscribers]:::u
  end
  subgraph Cloudflare["Cloudflare edge (our platform)"]
    ADM[admin.next<br/>Vendor console]
    WEB[web.next<br/>Merchant panel]
    POR[portal.next<br/>Client portal · Quick Pay · Expire page]
    API[api worker · Hono]
    RT[realtime worker · DOs]
    JOB[jobs worker · cron/queues/workflows]
    ING[ingest worker · webhooks + telemetry]
    D1[(D1: platform + tenant shards)]
    R2[(R2: files, backups, IP-log lake)]
    AE[(Analytics Engine)]
    KV[(KV: sessions, routing, flags)]
  end
  subgraph ISP["ISP premises (per merchant)"]
    AG[Edge Agent<br/>Go · RADIUS · SNMP · Telnet]
    MT[MikroTik / NAS]
    OLT[OLTs: VSOL · BDCOM · C-Data · CoreLink …]
  end
  EXT[bKash · Nagad · SSLCommerz · SMS gateways · Telegram · FCM/APNs · Google Drive]

  V --> ADM --> API
  M --> WEB --> API
  M -->|Business App| API
  C -->|Client App| API
  C --> POR --> API
  API <--> RT
  API --> JOB
  ING --> JOB
  API --- D1 & KV & R2
  JOB --- D1 & R2 & AE
  AG == outbound WSS ==> RT
  AG <-->|API 8728/8729 · RADIUS · CoA| MT
  AG <-->|Telnet / SNMP| OLT
  EXT <--> ING
  JOB --> EXT
```

---

## 3. Monorepo layout

```
isp-billing/
├─ apps/
│  ├─ api/                 # Hono worker — public REST/RPC API (merchant, reseller, client, vendor)
│  ├─ realtime/            # Worker hosting Durable Object classes (AgentGateway, TenantHub, RouterSync, LedgerWriter, OltMonitor)
│  ├─ jobs/                # Cron triggers, Queue consumers, Workflows (billing, sync, backup, import…)
│  ├─ ingest/              # Webhook ingress (payment gateways, send-money, SMS DLR, PBX) + agent telemetry
│  ├─ web/                 # Next.js — Merchant panel (Admin/Employee/Reseller views, role-based)
│  ├─ portal/              # Next.js — Client web portal, Quick Pay public link, Expire/captive page
│  ├─ admin/               # Next.js — Vendor Admin Portal (behind Cloudflare Access)
│  ├─ www/                 # Next.js — Marketing site, pricing calculator, trial signup
│  ├─ mobile-client/       # Expo — Client App (Android/iOS)
│  ├─ mobile-business/     # Expo — Business App (one app, role-based views)
│  └─ agent/               # Go — Edge Agent (RADIUS server, MikroTik/OLT drivers, local outbox)
├─ packages/
│  ├─ domain/              # PURE business logic, zero I/O: billing math, pro-rata, pricing curve,
│  │                       #   payment matching, down-cause rules, SLA math, SMS segment counter
│  ├─ db/                  # Drizzle schema (platform + tenant), migrations, tenant-scoped repositories, shard router
│  ├─ contracts/           # Zod schemas: API DTOs, domain events, agent wire protocol (versioned)
│  ├─ authz/               # Permission catalog, entitlement catalog, policy engine (shared by API/web/mobile)
│  ├─ crypto/              # Envelope encryption, hashing, token signing, hash-chain for audit log
│  ├─ integrations/        # Adapters: bkash, nagad, sslcommerz, sms providers, telegram, fcm, gdrive, mikrotik-rest
│  ├─ sdk/                 # Typed API client (Hono RPC + TanStack Query hooks) for web + mobile
│  ├─ ui/                  # Design tokens extracted from demo HTML + React components (web)
│  ├─ ui-native/           # Same tokens for React Native (mobile)
│  ├─ i18n/                # bn (default) + en messages, number/date/currency formatters (Asia/Dhaka, ৳, lakh)
│  ├─ pdf-templates/       # HTML templates: invoice, receipt, subscriber form, voucher sheet, reports
│  ├─ testing/             # Factories, fixtures, MikroTik/OLT simulators, recorded Telnet transcripts
│  └─ config/              # tsconfig, eslint (incl. custom tenant-scope rule), tailwind preset, vitest presets
├─ infra/
│  ├─ wrangler/            # Per-worker wrangler.jsonc per env (dev/preview/staging/prod)
│  ├─ scripts/             # migrate-all-shards, create-shard, rebalance-tenant, seed
│  └─ chr/                 # MikroTik CHR images/compose for integration tests
├─ docs/                   # ARCHITECTURE.md (this), ADRs/, runbooks/, api/ (generated OpenAPI)
└─ .github/workflows/      # CI/CD
```

**Dependency rule (enforced by an eslint boundaries rule):**
`apps/*` → `packages/{integrations,db,authz,contracts,crypto}` → `packages/domain`. `domain` imports nothing that does I/O. This keeps the riskiest logic (money and sync decisions) 100% unit-testable.

---

## 4. Runtime topology

### 4.1 Workers

| Worker | Routes | Bindings |
|---|---|---|
| `api` | `api.<domain>/v1/*` | D1 platform + shards, KV, R2, Queues (producer), DO namespaces, Rate Limiting, Secrets Store, Analytics Engine |
| `realtime` | `rt.<domain>/*` (WebSockets), `agent.<domain>/*` | DO classes (SQLite-backed), D1, Queues |
| `jobs` | none (cron + queue consumer + workflows) | Everything `api` has, plus Browser Rendering and Workflows |
| `ingest` | `hooks.<domain>/*` | Queues (producer), KV, D1 platform, Pipelines |
| `web` / `portal` / `admin` / `www` | Each on its own host; merchants can use a custom domain through Cloudflare for SaaS (custom hostnames) | Service binding → `api` |

Each Next.js app reaches the API through a **service binding** (in-process call with no public network hop). Only browsers and mobile apps use the public `api.` host.

### 4.2 Durable Objects

| Class | Key | Responsibility |
|---|---|---|
| `AgentGateway` | `agent:<agentId>` | Holds the agent's WSS connection (hibernatable), sends network commands, tracks heartbeat/online status, receives command acks, streams telemetry upward |
| `RouterSync` | `router:<routerId>` | **Sync lock** (one reconcile per router at a time), progress state, live sync log ring buffer, circuit-breaker state |
| `TenantHub` | `tenant:<tenantId>` | Fans realtime events out to connected panels and apps (sync log, payments, alerts, dashboard counters, SLA). Tracks presence. Hosts Phase 2 team chat |
| `LedgerWriter` | `ledger:<tenantId>` | Serializes **every money-moving command** (payment, refund, invoice post, discount, reseller payment, wallet debit) and applies idempotency |
| `OltMonitor` *(P2)* | `olt:<oltId>` | Sliding-window correlation of ONU state changes for Fiber Cut Detection and POP power state |

### 4.3 Queues (all with DLQ + max retries + alert on DLQ depth)

| Queue | Producer → Consumer | Payload |
|---|---|---|
| `domain-events` | outbox relay → jobs | `ClientCreated`, `PaymentPosted`, `ClientExpired`… (fans out to the handlers below) |
| `net-commands` | jobs/api → AgentGateway | `{routerId, cmdId, op, desired, idempotencyKey}` |
| `notify` | jobs → providers | SMS, Telegram, email and push jobs (batched) |
| `ingest-telemetry` | ingest/AgentGateway → jobs | RADIUS accounting batches, ONU snapshots, interface counters |
| `webhooks-in` | ingest → jobs | Raw verified gateway and send-money events |

### 4.4 Workflows (durable, step-checkpointed)

`BillingRun(tenant, date)` · `ResellerInvoiceRun` · `VendorInvoiceRun` · `ReconcileRouter(router, mode)` · `UserImportFromRouter` · `OltOnuSync` · `BulkImport(csv)` · `TenantBackup` · `TenantRestore` · `TrashPurge` · `TrialLifecycle` · `ShardRebalance`

### 4.5 Cron schedule (all business logic runs in Asia/Dhaka, UTC+6, which has no DST)

| Cron (UTC) | BDT | Job |
|---|---|---|
| `* * * * *` | every minute | Outbox sweeper, SLA ticks (75% reminder / breach escalation), agent heartbeat timeout, queued auto-disconnect |
| `*/5 * * * *` | every 5 min | Incremental reconcile for routers with pending drift; webhook retry |
| `5 18 * * *` | 00:05 | `BillingRun` for every tenant (invoices for clients whose bill day is today), expiry sweep, status-interval close-out |
| `0 21 * * *` | 03:00 | `TenantBackup` (staggered per shard), trash purge, retention pruning |
| `0 19 1 * *` | 1st, 01:00 | Reseller invoice run, vendor (SaaS) invoice run |
| `0 20 * * 0` | Mon 02:00 | IEEE OUI database refresh, full (non-incremental) reconcile |

---

## 5. Multi-tenancy and data architecture

### 5.1 Three data planes

```
┌────────────── CONTROL PLANE (D1: platform) ──────────────┐
│ tenants, shard_map, plans, pricing_tiers, entitlements,  │
│ addons, subscriptions, vendor_invoices, sms_wallets,     │
│ partners, vendor_users, global_identities, agents,       │
│ domains, driver_certifications, announcements            │
└──────────────────────────────────────────────────────────┘
┌──────────── TENANT PLANE (D1: tenant_s00 … tenant_sNN) ───┐
│ every table has tenant_id + branch_id (where applicable) │
│ clients, packages, invoices, ledger, payments, routers,  │
│ olts, onus, sessions(hot 30d), tickets, resellers, …     │
└──────────────────────────────────────────────────────────┘
┌──────────── TELEMETRY PLANE ──────────────────────────────┐
│ Analytics Engine: bandwidth samples, ONU dBm, API metrics │
│ R2 + Iceberg (Pipelines, R2 SQL): RADIUS accounting,      │
│   IP/session logs (legal retention), audit archive        │
│ D1 rollups: usage_daily, onu_signal_daily (small)         │
└──────────────────────────────────────────────────────────┘
```

### 5.2 Tenant routing

1. A request arrives. The tenant is resolved from the auth session (staff and clients) or from the hostname (portal and Quick Pay).
2. `shard_map` is looked up in **KV** (cached in the isolate for about 60 s). The lookup falls back to D1 platform.
3. `db.forTenant(ctx)` returns a **tenant-scoped repository**. Every query automatically gets `WHERE tenant_id = ? [AND branch_id IN (…)]` added. Route handlers **cannot write raw SQL**. A custom eslint rule bans `db.prepare` and `drizzle()` outside `packages/db`, and a CI test asserts that every tenant table has a `tenant_id` column and an index that starts with it.

**Rebalancing:** the `ShardRebalance` workflow puts the tenant in *read-only maintenance* (a flag in KV), copies its rows in batches to the target shard, verifies row counts and checksums, flips `shard_map`, and then deletes the source rows. A tenant is promoted to a dedicated shard when it reaches about 15k subscribers or its shard passes the 6 GB soft cap.

**Branch** is a row-level scope *inside* a tenant (not a separate database). That makes merchant-level roll-ups and the Global Search "auto-shift to the client's branch" behaviour simple queries, while authorization enforces branch isolation for everyone below Merchant level.

### 5.3 Schema conventions

- **IDs:** UUIDv7 (time-sortable) stored as `TEXT`. Human-facing numbers (`client_code`, `invoice_no`) come from per-tenant sequences (a `counters` table, incremented inside `LedgerWriter` or a batch).
- **Money:** `INTEGER` paisa (৳1 = 100). Never floating point.
- **Time:** `INTEGER` epoch milliseconds in UTC. *Business dates* (bill day, invoice period) are stored as `TEXT 'YYYY-MM-DD'` in Asia/Dhaka time.
- **Every mutable row has** `version INTEGER`, `created_at/by`, `updated_at/by`, and, where trash applies, `deleted_at/by` and `purge_after`.
- **Secrets** are stored as `*_enc BLOB` (ciphertext + nonce + key version). APIs never return them except through explicit reveal endpoints.
- **Search:** FTS5 virtual table `client_search(name, pppoe, phone, address)` kept in sync by triggers. Phone numbers are normalized to E.164 (`+8801…`).

### 5.4 Core tenant schema by bounded context (abridged)

| Context | Main tables |
|---|---|
| **Org** | `branches`, `pops`, `areas`, `sub_areas`, `settings` (typed key/value per tenant/branch) |
| **Identity & Access** | `staff_users`, `roles`, `role_permissions`, `user_grants` (direct permission overrides), `user_scopes` (branch/POP/area sets), `login_attempts`, `mfa_factors`, `api_keys` |
| **Subscribers** | `clients`, `client_secrets` (pppoe_password_enc), `client_documents`, `client_locations`, `client_notes`, `client_status_intervals` (event-sourced status history used for pro-rata), `client_router_bindings` |
| **Catalog** | `packages` (real_speed, display_speed, bdix_speed, validity, price), `package_router_profiles` (package → MikroTik profile per router), `quota_policies`, `speed_schedules`, `burst_policies` |
| **Billing** | `invoices`, `invoice_lines`, `ledger_accounts`, `journal_entries`, `journal_lines`, `payments`, `payment_allocations`, `discounts`, `promise_dates`, `idempotency_keys`, `counters` |
| **Payments** | `gateway_configs` (creds_enc), `gateway_txns`, `incoming_transfers` (send-money), `unmatched_payments` |
| **Network** | `agents`, `routers` (mode: api / radius / hybrid, auto_heal flag), `nas_clients` (RADIUS secret_enc), `net_commands` (outbox), `sync_runs`, `sync_run_items`, `sessions_hot` (30 days), `auto_heal_events` |
| **Optical** | `olts` (vendor, driver, creds_enc), `pon_ports`, `onus` (mac, oui_vendor, vlan, ip, rx_dbm, distance_m, state, down_cause, down_since, last_seen), `onu_events` |
| **Resellers** | `resellers` (parent_id, `path` materialized like `/r1/r7/`, level: reseller/sub/retailer), `reseller_limits` (free_lines 1–5, extend_days 1–3), `reseller_rates`, `reseller_invoices`, `reseller_payments` |
| **Workforce** | `collector_deposits`, `collector_cash_ledger`; P2: `attendance`, `leaves`, `salaries`, `salary_payments` |
| **Support** | `ticket_topics` (team, sla_hours NOT NULL), `tickets` (sla_due_at, breached_at), `ticket_messages` (kind: reply/internal) |
| **Messaging** | `sms_templates`, `sms_rules`, `sms_messages` (segments, cost, dlr_status), `notification_prefs`, P2: `chat_rooms`, `chat_messages`, `mail_*` |
| **Inventory** | `item_types` (max 2 levels, unit), `items`, `stock_ledger` (+/−, reason, ref: client/employee/onu mac), `suppliers` |
| **Accounts** | `expense_categories`, `expenses` (month is derived, never reset) |
| **Audit/Trash/Backup** | `activity_log` (hash-chained), `trash_index`, `backups` (manifest of R2 keys) |
| **Vouchers** *(P2)* | `voucher_batches`, `vouchers` (code_hash + code_enc, shown once) |

---

## 6. Domain events and the transactional outbox

Every state change writes an `outbox` row **in the same D1 batch** as the change itself. A relay step forwards outbox rows to the `domain-events` queue. It runs immediately after commit (via `ctx.waitUntil`), and a cron sweeper retries any leftovers every minute. Consumers are **idempotent**, keyed by `event_id`.

```
PaymentPosted ──► (1) Reconnect: enqueue net-commands ENABLE if client was expired
              ├─► (2) Notify: payment-confirmation SMS
              ├─► (3) TenantHub: live dashboard counters
              ├─► (4) Collector cash ledger (if cash)
              └─► (5) Activity log projection
```

Core events: `ClientCreated/Updated/Trashed/Restored`, `PackageChanged`, `InvoiceIssued`, `PaymentPosted/Reversed`, `ClientExpired`, `ClientReactivated`, `PromiseDateSet`, `RouterDriftDetected`, `AutoHealPerformed`, `OnuDown/Up`, `TicketBreached`, `BackupFailed`, `SmsBalanceLow`.

---

## 7. Billing and money

### 7.1 Ledger model (double-entry)

Each client, reseller and collector has ledger accounts. Every money event posts a balanced journal entry:

| Event | Debit | Credit |
|---|---|---|
| Invoice issued | Client receivable | Revenue (package / connection fee) |
| Cash collected by collector | Collector cash-in-hand | Client receivable |
| Collector deposits to office | Office cash | Collector cash-in-hand |
| bKash gateway payment | Gateway clearing | Client receivable |
| Advance payment (no open invoice) | Cash/Gateway | Client advance (liability) |
| Discount | Discount expense | Client receivable |
| Reversal | *exact mirror of the original entry* | |

The **balance and due amounts shown in the UI are cached projections** (`clients.balance_paisa`, `due_paisa`, `version`). They are updated in the same batch as the journal entry, and a nightly job re-verifies them against the ledger (drift raises an alert, which should never happen). The **Collector Deposit** feature ("how much collected, how much deposited, how much in hand") falls out of this model for free.

### 7.2 Fixed-day billing engine (Phase 1)

- `clients.bill_day ∈ 1..31`. For short months the bill day is clamped to the month's last day. A late payment **never moves** the bill day.
- `BillingRun` (00:05 BDT) selects clients with `effective_bill_day(today) = bill_day`, status active or expired (not trashed), and no existing invoice for `(client_id, period)`. A UNIQUE constraint makes the run idempotent and safe to re-run.
- Invoice lines are: package fee − permanent discount (+ connection fee on the first invoice) + carried-forward due. Any advance balance is auto-applied (a journal entry from advance to receivable).
- Payments are allocated **FIFO** to the oldest open invoice. Partial payments and multi-month advances are supported.
- **Expiry:** `expires_at = next bill date (23:59 BDT) + grace_days`. A **promise date** overrides the expiry up to that date. When expiry passes, `ClientExpired` triggers a DISABLE (API mode) or CoA disconnect plus a reject at the next auth (RADIUS mode). A payment emits `ClientReactivated`, which triggers an ENABLE.
- Date-to-Date billing *(Phase 2)* is a per-client `billing_mode` handled by a separate strategy in `packages/domain/billing`. Phase 1 code is written against that strategy interface so Date-to-Date drops in later.

### 7.3 Reseller prepaid pro-rata (closes the snapshot loophole)

- `client_status_intervals` records every status change as `(client_id, reseller_id, status, from_ts, to_ts)`. This is exact and cheap to store. **No daily snapshot**, so a reseller gains nothing by expiring clients just before a count.
- On the 1st of each month, `ResellerInvoiceRun` creates a **forecast** invoice for each reseller: billable clients × days in month × rate, in advance. It also adds a **true-up** line for the previous month: actual Σ(billable days per client) × daily rate, minus what was forecast.
- Each level is invoiced on **its own subtree total**: Retailer → Sub-Reseller → Reseller → Merchant. The reseller's `path` makes subtree queries a single indexed prefix scan.
- Partial payments carry forward with reminder SMS. An optional tolerance threshold allows the reseller to keep operating until the shortfall exceeds it.
- The rule for which statuses are billable (active only, or active + expired) is a merchant-level setting, because the spec is ambiguous on this (§22).

### 7.4 Concurrency and idempotency

- Every mutating endpoint accepts an **`Idempotency-Key`** header (required for collections, payments and the offline-sync replay). `idempotency_keys(tenant_id, key) UNIQUE` stores the original response, so a retried request returns the same result.
- Money commands → `LedgerWriter` DO (single-threaded per tenant) → one D1 `batch()`. The batch includes a **guard statement**, for example:
  `INSERT INTO _guard(ok) VALUES ((SELECT version FROM clients WHERE id=?) = ?)`, where the `_guard.ok` column has `CHECK (ok = 1)`. If the version is stale, the CHECK fails and **the whole batch rolls back**. This is a second line of defence behind the actor.
- Gateway transactions use `UNIQUE(gateway, trx_id)`, and offline collections use `UNIQUE(device_id, local_seq)`, so double-posting is physically impossible.

### 7.5 Vendor (SaaS) pricing engine

- `pricing_tiers` in the control plane holds anchor points: `(500, flat ৳1,500) · (510, ৳3.00/client) · (1000, ৳2.50) · (3000, ৳2.10) · (5000, ৳2.00)`. Up to 5,000 the per-client rate is **interpolated linearly** between anchors and applied to the *whole* client base.
- **Decided (2026-11-28):** from 5,000 to 10,000 clients the rate stays **flat at ৳2.00/client** on the whole base. Above 10,000, **only the clients beyond 10,000 are billed at ৳1/client**:
  `bill(n) = ৳20,000 + (n − 10,000) × ৳1` for n > 10,000. Reference points: 5,000 → ৳10,000 · 7,500 → ৳15,000 · 10,000 → ৳20,000 · 12,000 → ৳22,000 · 20,000 → ৳30,000.
- `bill(n) = max(formula(n), bill(n−1))` is kept as a safety floor, and a unit test asserts the bill rises at every client count from 1 to 50,000. The tiers live in config, so later tuning needs no code change.
- The active-client count uses the same interval data (average daily active clients over the month), so the vendor bills ISPs by the same pro-rata logic that resellers are billed by. Add-ons, one-time fees (Expire Page ৳1,000) and SMS credit sales are separate invoice lines. The 7-day trial is handled by `TrialLifecycle` (reminders on days 5 and 6, then read-only, then suspension).

---

## 8. Network layer: Edge Agent, sync engine, RADIUS, OLT

This is the core of the product's competitive advantage, so it gets the most engineering rigour.

### 8.1 Edge Agent

- **What it is:** a single static Go binary (amd64/arm64), installable as a systemd service, a Docker container, or a **RouterOS v7 container** directly on the MikroTik. It is signed, auto-updated with staged rollout, and rolls back if a health check fails.
- **Enrollment:** a one-time token from the panel → the agent generates an Ed25519 keypair → the public key is registered → every later connection authenticates with a signed challenge. Agents can be revoked from the panel.
- **Transport:** an outbound WSS connection to `agent.<domain>`, routed to the `AgentGateway` DO. It uses a versioned protocol (`packages/contracts/agent`, mirrored in Go via generated JSON Schema), heartbeats every 15 s, and reconnects with exponential backoff and jitter.
- **Local durability:** an embedded SQLite stores (a) the RADIUS auth cache (encrypted with an agent key), (b) an **upload outbox** for accounting and telemetry that survives cloud and network outages, and (c) a command journal for exactly-once application.
- **Capabilities (driver plugins):** `mikrotik-api` (8728/8729 API-SSL), `mikrotik-rest` (v7), `radius-server` (PAP/CHAP/MS-CHAPv2 + accounting), `coa-client` (Disconnect-Message/CoA to any NAS: MikroTik, Cisco, Juniper…), `olt-telnet-*`, `olt-snmp-*`, `ups-monitor` (P2), `syslog-in` (optional NAT logs).

**Direct mode (no agent):** for trials and small ISPs with a public-IP RouterOS v7 router, the `jobs` worker calls RouterOS REST or API-SSL over `connect()`, optionally through a Cloudflare Tunnel. This mode is API-only, so it has no RADIUS and no OLT support. The panel says so clearly and recommends the agent.

### 8.2 Sync engine: desired-state reconciliation

```mermaid
sequenceDiagram
  participant B as Billing (D1)
  participant R as ReconcileRouter workflow
  participant L as RouterSync DO (lock)
  participant G as AgentGateway DO
  participant A as Edge Agent
  participant M as MikroTik
  R->>L: acquire lock(router)
  R->>B: load desired state (non-trashed clients bound to router)
  R->>G: request snapshot
  G->>A: SNAPSHOT /ppp/secret + /ppp/active + profiles
  A->>M: API read
  A-->>G: snapshot (paged)
  R->>R: diff = desired ⊖ actual  (pure fn in packages/domain)
  R->>R: circuit breaker: |disable| > max(20, 5%)? → pause, alert, require confirm
  loop each change (batched)
    R->>G: CMD {cmdId, op, payload, idemKey}
    G->>A: CMD
    A->>M: apply
    A-->>G: ACK {cmdId, ok|err}
    G-->>B: update net_commands / sync_run_items
    G-->>TenantHub: live sync log line
  end
  R->>L: release lock
```

- **Managed marker:** every secret the software creates is tagged in its RouterOS `comment` as `isp:<clientCode>:<version>`. Untagged secrets are **never touched**. They are only listed as "unmanaged" so the merchant can import them through User Sync.
- **Diff operations:** `CREATE` (missing), `UPDATE` (profile, password, IP or remote-address drift), `DISABLE`/`ENABLE` (billing status), `REMOVE` (only for clients trashed under a "remove from router" policy).
- **Auto-Heal:** a `CREATE` for a managed client that has disappeared from the router is an *auto-heal* event. It is applied only if the router's `auto_heal` toggle is on. Each one writes an `auto_heal_events` row and an activity-log entry, and raises a panel + Telegram alert. **Trashed clients are excluded from the desired state, so they are never restored.**
- **Router-unreachable safety:** if a snapshot fails, *no* operations are generated. Commands queue with a TTL and the router is shown as **offline**. Nothing is disabled because of an unreachable router.
- **Two directions:** *Software → Router* is the reconcile described above. *Router → Software* is `UserImportFromRouter`: it pulls secrets and profiles, keys on the PPPoE username, maps profiles to packages through a mapping wizard, and creates clients as `imported` (needs review). Passwords are encrypted on arrival.
- **Triggers:** event-driven fast path (a payment triggers ENABLE within seconds), incremental reconcile every 5 minutes for drifted routers, full reconcile weekly, and the manual **Sync Now** button (dry-run preview → confirm → live log with progress bar).
- **Session Clear:** `/ppp/active remove` (API mode) or Disconnect-Message (RADIUS mode).
- **Expire page:** expired clients are moved to an `expired` profile or address-list that a MikroTik rule redirects to `portal.<isp>/expired?u=…`, which offers Quick Pay. Setup is one-click from the panel (the ৳1,000 one-time add-on).

### 8.3 RADIUS mode

- The agent runs the RADIUS server **locally**. The cloud streams the auth cache to it as deltas (client username → password ciphertext, profile attributes such as `Mikrotik-Rate-Limit`, status, IP pool or static IP). **Authentication keeps working when the ISP's cloud link is down.**
- Accounting (Start/Interim/Stop) goes through the agent outbox → `ingest-telemetry` → (a) `sessions_hot` in D1 for live session and last-logout info, including the terminate cause mapped to plain Bangla, (b) Pipelines → R2 Iceberg for the **IP Log Server**, and (c) usage rollups.
- Expiry triggers an immediate **CoA Disconnect**, and the next Access-Request is rejected (or accepted into a redirect pool that shows the expire page).

### 8.4 OLT and ONU

- `OltDriver` interface (Go): `Discover()`, `ListPons()`, `ListOnus(pon)`, `OnuOptics(id)` (RX/TX dBm, distance), `OnuState(id)` (online, LOS, dying-gasp, offline), `RebootOnu(id)`.
- Drivers: VSOL, C-Data and BDCOM over Telnet (expect-style state machines), CoreLink over SNMP. Each driver is tested against **recorded real-hardware transcripts** (golden files in `packages/testing`).
- **Certification gate:** the `driver_certifications` table (vendor, model, firmware range, certified_at, by). The panel **refuses to enable** an uncertified driver for a production tenant, which enforces the "no vendor goes live untested" rule in code.
- **MAC vendor:** the IEEE OUI table is refreshed weekly into KV. ONUs are matched to clients by MAC, with a fuzzy-match review queue for MACs that don't match.
- **Down Cause classifier** (pure function, rules table, editable per tenant):

| Signals | Down Cause |
|---|---|
| ONU last state = dying-gasp | **ONU power off** |
| ONU LOS, and ≥ N ONUs on the same PON went LOS within 60 s | **Fiber cut · LOS** *(P2: estimated cut location)* |
| ONU LOS, isolated | **Drop fiber issue · LOS** |
| PON port down | **OLT port down** |
| ONU online, PPPoE down | **Cable unplugged / router off** |
| ONU online, PPPoE up, no traffic | **Possible router issue** |

- **Fiber Cut Detection *(P2)*:** the `OltMonitor` DO correlates events per PON. The estimated cut lies between the distance of the farthest ONU still online and the nearest ONU now offline. A dying-gasp storm is classified as a **power outage**, not a fiber cut. An alert goes to the POP's technician with the PON, estimated distance and number of affected clients. Optionally, an outage SMS goes to the affected clients, which cuts down support calls.

### 8.5 Bandwidth and telemetry

- **Live:** the agent polls `/interface monitor-traffic` and per-queue counters every 2–5 s, but only while somebody is watching. `TenantHub` reports viewer subscriptions to `AgentGateway`, which starts and stops the stream. This saves bandwidth and CPU.
- **History:** 1-minute samples go to Analytics Engine (top users, per-client graph up to about 90 days). A daily rollup into D1 `usage_daily` keeps the client app's usage graph populated forever ("never an empty graph").

---

## 9. Payments

### 9.1 Gateways (money goes to the ISP's own merchant account)

- Adapters in `packages/integrations`: **bKash Tokenized Checkout**, **Nagad**, **SSLCommerz**. Credentials are stored per tenant, encrypted. A **Test Connection** button calls the gateway's token or init endpoint.
- **We never trust callback bodies.** On a callback or redirect, the server calls the gateway's *query/verify* API, then posts through `LedgerWriter` with `UNIQUE(gateway, trx_id)`.

### 9.2 Send-money webhook (auto-activation)

```
Incoming transfer (bKash/Nagad personal/agent SMS or merchant API)
  └─► ingest: verify HMAC signature (per-tenant secret) → store raw → queue
       └─► Matcher (pure fn):
            1. reference text == PPPoE username (normalized)        → match
            2. sender MSISDN == a client's phone (unique in tenant) → match
            3. amount == exactly one client's due (in scope)        → match
            else / ambiguous (>1 candidate)                         → Unmatched Payments
       └─► match: post payment → PaymentPosted → auto-reconnect + SMS
```

- **Sources:** the gateway's merchant webhook where one is available, *or* an **"SMS Forwarder" mode in the Business App** (Android). The app reads bKash/Nagad confirmation SMS on the ISP's payment phone and posts them signed. This works for ISPs that only have personal or agent wallets (common in Bangladesh), and it is a selling point.
- The Unmatched Payments screen has one-click assign plus a "learn this sender → client" rule.

### 9.3 Quick Pay (public link)

`portal.<isp>/pay` → look up by username or mobile (protected by Turnstile and rate-limited per IP and per identifier) → the client's name is partly masked (e.g. *Rahim A\*\*\**) and the due amount shown → gateway checkout. No login is required, and the page never shows anything beyond the masked name, due amount and package.

---

## 10. Realtime

- Clients (web or mobile) connect to `rt.<domain>/tenant` with a short-lived signed **realtime ticket** that encodes the tenant, user and scopes. `TenantHub` filters every event against the subscriber's scope, so a reseller never receives an event for a client outside their subtree.
- Topics: `dashboard`, `sync:<routerId>`, `bw:<clientId|routerId>`, `tickets`, `alerts`, `payments`, P2 `chat:<roomId>`.
- WebSocket Hibernation keeps idle connections nearly free.

---

## 11. Security architecture

| Concern | Design |
|---|---|
| **PPPoE / RADIUS / router / gateway secrets** | Envelope encryption: per-tenant DEK (AES-256-GCM), wrapped by a KEK in **Secrets Store** with a KEK version for rotation. Ciphertext is stored with its key version. Decryption happens *only* in (a) the sync and command path, (b) the agent auth-cache delta, and (c) the **reveal endpoint** |
| **Password reveal (tap-to-show)** | `POST /clients/:id/secret:reveal` requires the `clients.password.reveal` permission and is rate-limited and **audit-logged**. The UI auto-hides it after 10 s. Passwords are never included in lists, exports, logs, events or error messages (enforced by a redaction layer in logging plus a `Secret<T>` branded type that throws on `toJSON`) |
| **Staff and client login passwords** | Argon2id (WASM) with a PBKDF2-SHA256 (600k iterations, WebCrypto) fallback. Breached-password check (k-anonymity) on set |
| **Sessions** | Web: opaque session token in an HttpOnly/Secure/SameSite=Lax cookie, with the session record in KV (TTL, revocable, IP/UA bound). Mobile: 15-min access JWT (EdDSA) plus a rotating refresh token with reuse detection |
| **2FA *(P2, default ON for Merchant)*** | TOTP plus SMS OTP fallback. Step-up auth for dangerous actions (restore, bulk delete, gateway credential change, permission escalation) |
| **Brute force** | Workers Rate Limiting binding per IP + identifier. `login_attempts` logs IP, UA and result (never the password). Progressive lockout and a merchant alert on a burst of failures |
| **Vendor console** | Behind **Cloudflare Access** (SSO + device posture) *in addition to* app auth. Impersonation ("view as merchant") is read-only by default, time-boxed, and audit-logged with a visible banner to the merchant |
| **Webhooks** | HMAC-SHA256 with timestamps (5-min replay window). Gateway events are verified server-to-server |
| **Agent channel** | TLS plus Ed25519 device identity. Commands carry a monotonically increasing sequence number so replays are rejected |
| **Files (NID etc.)** | Private R2. Short-lived signed URLs after a permission check. Images have EXIF stripped |
| **Audit log** | Append-only and **hash-chained** (each row stores `hash(prev_hash ‖ row)`), so tampering is detectable. A daily anchor hash is written to the control plane. It records before/after diffs with secrets redacted |
| **Edge** | WAF managed rules, bot management on login and Quick Pay, Turnstile, strict CSP, HSTS |
| **Data protection** | Per-tenant encrypted backups. Right-to-export per tenant. All PII access is logged |

---

## 12. Authorization model

**Decision = Entitlement ∧ Permission ∧ Scope**

1. **Entitlement (vendor → tenant):** what the merchant's plan and add-ons unlock (e.g. `feature.fiber_cut`, `feature.radius`, `feature.retailer_level`). It is cached in KV and checked first, and returns a clean "upgrade" response.
2. **Permission (tenant → user):** granular strings from a single catalog in `packages/authz`. Examples: `clients.view`, `clients.list` (**List Access**), `clients.create`, `clients.edit`, `clients.delete`, `clients.password.reveal`, `billing.collect`, `billing.discount`, `billing.discount.over_limit`, `mikrotik.sync`, `mikrotik.session_clear`, `backup.restore` (Merchant only, non-delegable)…
3. **Scope (rows):** `{branchIds, popIds, areaIds, resellerPath}`. The repository layer turns scope into SQL predicates.

- **List Access rule:** a user without `clients.list` can only call `GET /clients?q=` with an exact-ish match on PPPoE, address or phone (minimum query length, capped results). The list and count endpoints return 403.
- **Delegation rule for the reseller chain:** `effective(child) = granted(child) ∩ effective(parent)`. This is checked when permissions are granted *and* when they are evaluated, so a later downgrade of the parent cascades automatically. Limits such as free lines (1–5) and extension days (1–3) work the same way: a child's limit can never exceed its parent's.
- **Roles** (Merchant, Manager, Collector, Technician, Reseller, Sub-Reseller, Retailer, Support) are just **permission presets**. Any role can be customized per user.
- The same catalog drives UI rendering (`<Can perm="billing.collect">`) on web and mobile, so the UI and backend can never disagree.

---

## 13. API design

- `@hono/zod-openapi` routes. Every request and response is a Zod schema from `packages/contracts`. Typed client via `hc<AppType>`. The OpenAPI document is generated in CI, published to `docs/api`, and used for the Expo apps and partner integrations.
- **Surfaces** (same worker, separate routers and middleware stacks): `/v1/merchant/*`, `/v1/reseller/*`, `/v1/client/*` (subscriber app/portal), `/v1/public/*` (Quick Pay, expire page), `/v1/vendor/*`, `/v1/agent/*` (bootstrap only, the rest is WSS).
- **Middleware chain:** request-id → CORS → rate limit → auth → tenant resolve + shard bind → entitlement → permission → scope → idempotency (for mutations) → handler → audit (for mutations) → error mapper.
- **Conventions:** cursor pagination (`?cursor=&limit=`), `Idempotency-Key` on POSTs, RFC 9457 problem+json errors with Bangla `title` fields, ETag/`If-Match` (row `version`) for edits so two admins can't silently overwrite each other.
- **Public API and webhooks *(P2, a new feature)*:** ISPs get API keys (scoped and permission-limited) and outgoing webhooks (`payment.posted`, `client.expired`…) for their own integrations.

---

## 14. Frontend architecture

### 14.1 Merchant panel (`apps/web`)

- Next.js App Router on Workers (OpenNext). Pages are server-rendered for first paint, then **TanStack Query** handles all data, with optimistic updates for collections and live patches from `TenantHub`.
- **The UI contract is the demo HTML.** Its CSS variables (`--green-950…--green-50`, `--radius:14px`, shadows, Hind Siliguri + Plus Jakarta Sans) become `packages/ui/tokens.ts` and a Tailwind preset. Components (sidebar, shortcut bar, stat cards, tables, pills, Down Cause label, SLA badge, sync log) are built to match it pixel for pixel, and **Playwright visual-regression tests compare against screenshots of the demo**.
- **Sidebar order** follows Section 6.1 of the spec, and the **top-bar quick shortcuts** are *Add Client, New Ticket, Collect Bill, Send SMS, Sync MikroTik*. Modules a user lacks entitlement or permission for are hidden; the server enforces this regardless.
- **Global search** (name, PPPoE, phone) in the top bar: for the merchant it searches all branches and auto-switches branch context when a result is opened.
- **Forms:** react-hook-form + the shared Zod schemas, so validation is identical on client and server.
- **i18n:** `next-intl`, Bangla by default, English toggle; Bangla numerals optional per tenant.
- **Dark mode:** the demo already defines dark tokens, and they are carried over.

### 14.2 Client portal (`apps/portal`)

Login (mobile or PPPoE + password), Quick Pay, expire page, invoice view and print. Tenant branding comes from the hostname (custom domain via Cloudflare for SaaS).

### 14.3 Vendor console (`apps/admin`)

Tenants, trials, plans, pricing tiers, entitlements (per-ISP feature switches), add-ons, SaaS invoices, SMS wallet top-ups and margins, partners and revenue share, agent fleet health, driver certification, shard health and rebalancing, platform announcements, impersonation.

### 14.4 Mobile (`apps/mobile-client`, `apps/mobile-business`)

- **Expo + Expo Router**, shared `@isp/sdk`, `@isp/authz`, `@isp/i18n` and `@isp/ui-native`. OTA updates through EAS Update.
- **Client App:** Home (Due, Balance, Monthly Fee, Day Left, Status + ONU dBm, Live Bandwidth), payment, invoice history with download/print (PDF from the API), FTP/Movie server links, offers, bulletin, tickets, package change, usage graph, notifications, speed test, voucher redeem, profile, FAQ/hotline, refer-a-friend, **Calling: "Coming Soon"**. The password is masked with tap-to-show and auto-hides after 10 s. The change-password form is enabled or disabled by the merchant setting.
- **Business App (one app, role-based):** navigation is built from `effective permissions`. Offline collection *(P2)* stores entries in **SQLite with a device id and local sequence number**, recording the original collection time. On reconnect it syncs with `Idempotency-Key = deviceId:seq`. The server rejects duplicates, flags any collection whose original time is suspiciously old, and writes an activity-log alert. It also includes the SMS Forwarder mode (§9.2).
- **Push:** FCM/APNs through Expo push, sent from the `notify` queue.

---

## 15. Notifications and messaging

- **SMS:** a provider abstraction (several Bangladeshi gateways, with failover), masking and non-masking sender IDs, and a **segment counter** (GSM-7 160/153, **UCS-2 70/67 for Bangla**) so the cost preview and wallet debit are exact. The tenant **SMS wallet** lives in the control plane: messages are debited when sent and refunded if delivery reports show failure; low balance triggers an alert. Templates use variables (`{name} {due} {expiry} {pay_link}`), with auto-rules for bill reminder, expiry notice, payment confirmation, lock/unlock and salary.
- **Telegram *(P2)*:** staff alert channel, with each event type toggled on or off.
- **Voice reminders *(P2)*:** provider adapter or PBX (Feature 27), with the call log reusing `notify`.
- **Email *(P2)*:** Cloudflare Email Service or an SMTP adapter for sending; an IMAP bridge for receiving.

---

## 16. Backup, restore and disaster recovery

| Layer | Mechanism | RPO / retention |
|---|---|---|
| Platform-wide | **D1 Time Travel** (point-in-time restore of a whole database) | Minutes; 30 days |
| Per tenant (the product feature) | `TenantBackup` workflow: streams every tenant row to **R2** as compressed NDJSON, **encrypted with the tenant DEK**, plus a manifest with row counts and SHA-256 | Daily + on-demand; **7 daily + 4 weekly + 6 monthly** (manifest-driven pruning) |
| Off-site | Copy to the merchant's own **Google Drive** (OAuth) *and/or* a second R2 bucket in a different jurisdiction | Same |
| Telemetry lake | R2 objects are immutable; versioning and lifecycle rules apply | Per legal policy |

**One-click restore** (Merchant only, step-up auth):
1. Take an automatic pre-restore backup.
2. Put the tenant in **read-only maintenance** (KV flag; the panel shows a banner).
3. Delete the tenant's rows and re-insert from the backup in batches, then verify the checksums.
4. **Do not push to routers automatically.** The restored billing state may differ from the live routers, so a *dry-run reconcile* is shown and the merchant confirms before anything is applied. This avoids a mass disconnect after a restore of old data.
5. Write activity-log entries and send alerts. Backup failure → panel + Telegram alert. The dashboard card shows the time of the last successful backup.

---

## 17. Observability and reliability

- **Logs:** Workers Logs + Logpush to R2, structured JSON with `request_id`, `tenant_id`, `actor_id`, and secrets redacted.
- **Errors:** Sentry (`@sentry/cloudflare`, plus Sentry for Next.js and React Native).
- **Traces:** Workers automatic tracing / OpenTelemetry export.
- **Metrics (Analytics Engine):** API latency per route, queue lag, DLQ depth, agent online %, sync drift count, auto-heal rate, payment-to-reconnect latency, SMS delivery rate, per-shard size.
- **SLOs (initial targets):**

| SLO | Target |
|---|---|
| API availability | 99.95% |
| API p95 latency (read) | < 200 ms |
| Payment posted → line re-enabled (agent mode) | p95 < 10 s |
| Reconcile of a 5k-user router | < 60 s |
| False disconnects caused by the platform | **0** (tracked as an incident class) |
| Daily backup success | 100% (an alert fires on any miss) |

- **Health:** a public status page; a per-tenant "Network Health" widget (agents, routers, OLTs online); synthetic checks with a CHR canary router in production that is reconciled every 5 minutes.

---

## 18. Testing strategy

| Level | Tooling | Focus |
|---|---|---|
| Unit | Vitest | `packages/domain` to **≥ 95% coverage**: billing math, pro-rata, pricing curve, matcher, diff/reconcile planner, down-cause, SLA, SMS segments. **Property-based tests** (fast-check) for ledger invariants: every entry balances, and replaying the same events gives the same balances |
| Worker integration | `@cloudflare/vitest-pool-workers` (real D1/KV/DO/Queues in Miniflare) | Routes, authz matrix, tenant isolation (**a cross-tenant leak test runs for every endpoint**), idempotency, outbox |
| Network | **MikroTik CHR** (RouterOS in Docker/VM) in CI + Go agent tests | Real API reconcile, auto-heal, session clear, RADIUS auth/acct/CoA against CHR |
| OLT | Recorded Telnet/SNMP transcripts (golden tests) + the hardware lab checklist before certification | Parser correctness per vendor and firmware |
| E2E | Playwright against preview deploys | Critical flows: add client → invoice → collect → reconnect; reseller invoicing; restore |
| Visual | Playwright screenshots vs. the approved demo | UI matches the demo exactly |
| Load | k6 against staging | 10k-client billing run, 1k concurrent dashboards, webhook bursts |
| Security | Semgrep, dependency audit, secret scanning, OWASP ZAP baseline on preview | — |

---

## 19. Environments and CI/CD

- **Environments:** `local` (wrangler dev + Miniflare, seeded with a demo ISP and a simulated router), `preview` (per PR: its own Workers versions, preview D1 databases, Next preview URLs), `staging` (production-like, CHR routers, sandbox gateways), `production`.
- **Pipeline (GitHub Actions + Turborepo remote cache):** lint → typecheck → unit → worker integration → build → CHR network tests → deploy preview → E2E + visual → *(main)* deploy staging → smoke → **gradual production deploy** (Workers versions at 10% → 50% → 100%, automatic rollback on error-rate SLO breach).
- **Migrations:** expand/contract only (never a breaking change in one step). `infra/scripts/migrate-all-shards` applies drizzle-kit SQL to every shard **before** code is deployed, and fails closed if any shard fails.
- **Agent releases:** signed and staged by channel (canary → stable), with a minimum-version gate the cloud can enforce.
- **Feature flags:** entitlements (commercial) plus ops kill switches (for example, disabling auto-heal platform-wide).

---

## 20. Additional features proposed (beyond the 37)

These come out of the architecture almost for free and strengthen the "reliable, honest" positioning:

| # | Feature | Phase | Value |
|---|---|---|---|
| A1 | **Sync dry-run + mass-disable circuit breaker** | 1 | No competitor can promise "the software will never mass-disconnect you by mistake" |
| A2 | **Edge Agent with offline RADIUS** | 1 | Internet keeps working for subscribers even when the cloud or uplink is down. A strong argument for migrating from competitors |
| A3 | **Tamper-evident (hash-chained) activity log** | 1 | Cheating by staff or resellers is provably detectable |
| A4 | **Verifiable receipts**: every receipt SMS carries a short link/QR that opens the official receipt on the portal | 1 | Stops fake receipts from collectors |
| A5 | **Collector GPS + time stamp on collection** (Business App) | 2 | Field accountability |
| A6 | **SMS Forwarder mode** for send-money matching on personal/agent wallets | 1–2 | Auto-activation without a merchant API account |
| A7 | **Known-outage auto broadcast**: fiber cut or POP power alert → SMS + app banner to affected clients | 2 | Large drop in support calls |
| A8 | **Maker–checker approvals** for big discounts, bulk deletes, restore, gateway changes | 2 | Fraud control for large ISPs |
| A9 | **Collection forecast and churn risk** (expected vs collected, late-payer likelihood from promise-date history) | 2 | Better cash planning |
| A10 | **Competitor importers** (Silicon, NetFee… column presets on top of Bulk Import) | 2 | Faster migrations, which are the main sales channel |
| A11 | **Public API keys + outgoing webhooks** for ISPs | 2 | Enterprise readiness |
| A12 | **Bangla natural-language search/assistant** (e.g. "মিরপুরে আজ কাদের মেয়াদ শেষ?") built on Claude, permission-aware | 3 | Differentiating UX; optional add-on |
| A13 | **Onboarding wizard**: agent install → router add → user sync → package mapping → first billing preview | 1 | Trial-to-paid conversion inside 7 days |
| A14 | **Per-ISP status page** (network health for subscribers) | 2 | Professional image |

---

## 21. Delivery roadmap

Phase 1 follows the spec's build order exactly. M0 is added up front because every module depends on it.

| Milestone | Contents | Exit criteria |
|---|---|---|
| **M0 Foundation** | Monorepo, CI/CD, envs; platform + shard D1s, shard router, tenant-scoped repos; auth, sessions, authz engine, permission catalog; activity log (hash-chained); outbox, queues, workflows skeleton; design system ported from the demo; i18n; **minimal vendor console** (create tenant, trial, entitlements) | Cross-tenant isolation tests green; the demo-matching shell renders |
| **M1 Dashboard shell** | Layout, sidebar, shortcut bar, stat cards wired to live projections (filled in as modules land) | Visual-regression match |
| **M2 MikroTik + OLT add** | Edge Agent v1 (enroll, WSS, heartbeat, MikroTik API driver), direct mode, router CRUD + test login; OLT add with the first certified driver | Agent connects from behind NAT; router status live |
| **M3 POP/Area structure** | Branch → POP → Area → Sub-area CRUD, scoped counts | — |
| **M4 User Sync** | `UserImportFromRouter` + profile → package mapping; ONU sync + MAC matching | Imports a real ISP's router losslessly |
| **M5 Client Management + Packages** | Full profile (encrypted password + reveal, Down Cause, sessions, documents, map), packages with display speed, reconcile engine + auto-heal + circuit breaker, session clear, lock/unlock | Reconcile on CHR + the pilot router with zero false disconnects |
| **M6 Billing, Collection, Due** | Ledger, fixed-day BillingRun, collection (cash/bKash/Nagad), gateways, send-money matcher, unmatched list, due list, promise date, auto disconnect/reconnect, invoices/receipts (Bangla PDF), billing reports | Ledger property tests; payment → reconnect < 10 s |
| **M7 SMS** | Providers, wallet, templates, auto-rules, DLR | — |
| **M8 Employee & Reseller** | Roles/permissions UI, List Access, collector deposit; reseller chain, delegation, limits, pro-rata invoicing | Delegation-cascade tests |
| **M9 Bandwidth** | Live (on-demand) + history + Top Users | — |
| **M10 Inventory** | Types/sub-types, stock ledger, fiber auto-deduct, low-stock | — |
| **M11 Activity Log UI, Trash, Backup/Restore** | Search/filter, trash + purge, `TenantBackup/Restore` + Drive | Restore drill passes on staging |
| **M12 Client App + Tickets + IP Log** | Expo Client App, ticketing with SLA engine, RADIUS mode + IP Log Server (Pipelines/R2 SQL) | **Pilot ISP go-live** |
| **Phase 2** | Business App (+ offline collection, SMS forwarder), Reports/BTRC, Accounts, HRM & Payroll, Network Alerts, Telegram, 2FA, Bulk Import/Migration, Settings center, full Vendor Portal, Branch management UI, Fiber Cut, POP Power, Voucher/Hotspot, Network Diagram, Team Chat, Mail, Voice, PBX, Date-to-Date billing, Customer Portal | Released gradually, gated by entitlements |

---

## 22. Conflicts found in the spec, and open questions

Per §9 of the prompt ("point out the conflict instead of silently changing it"):

1. ~~**Pricing curve is not monotonic.**~~ **Resolved 2026-11-28:** the rate stays ৳2.00/client up to 10,000 clients, and only clients above 10,000 are billed at ৳1. This reinterprets the spec's "10,000+ → ৳1/client" as applying to the extra clients, not the whole base. See §7.5. *The spec (§4) should be updated to match.*
2. **Sidebar mismatch.** §6.1 lists 20 modules in a fixed order. The demo HTML groups them differently (Overview/Network/Billing/Support & Comms/Manage) and has items such as "POP / Zone / Area", "Payment Gateway" and "Customer App / Portal" that aren't in §6.1. **Which one is canonical?** This plan assumes §6.1 order with the demo's visual style.
3. **Phase inconsistencies:**
   - Reports (F18) are Phase 2, but "Billing Reports" is in the Phase 1 build order. *Plan: basic billing reports in P1; full Reports/BTRC in P2.*
   - Settings (F24) is Phase 2, but gateway settings (F6) and the client password-change toggle (§6.3) are needed in P1. *Plan: a minimal settings module in P1.*
   - The Vendor Portal (F30) is Phase 2, but trials, per-ISP feature switches and SaaS billing are needed at launch. *Plan: a minimal vendor console in M0.*
   - Branch Management (F31) is Phase 2, but §2 says branches are isolated. *Plan: `branch_id` in the data model from day 1, with the UI in P2.*
4. **Reseller billable statuses.** §5 says reseller invoices count "active+expired clients, pro-rata by active days", while F12 says "if the client is active it goes on his bill". Should expired days count? *Plan: a merchant setting, defaulting to active days only.*
5. **Mobile stack** is not specified. *Proposed: Expo (React Native).* Confirm, or say if you'd prefer Flutter or native apps.
6. **IP log retention.** What is the legal retention period you need for BTRC (it drives R2 lifecycle and cost)?
7. **SMS gateway(s).** Which Bangladeshi provider(s) do you already have contracts with?
8. **Edge Agent hosting.** Is it acceptable to ask ISPs to run the agent (on a RouterOS v7 container, a small VM, or a mini-PC)? RADIUS mode and OLT monitoring are **not possible** without something on-site, because Cloudflare cannot receive UDP.
9. **GitHub repository.** The prompt mentioned a repository to clone, but no URL was included. Share it and this plan will be aligned with any existing code.

---

## Appendix A — Facts verified for this design

- D1 limits (10 GB per database, 50k databases per account, 1 TB per account, raisable): https://developers.cloudflare.com/d1/platform/limits
- Workers `connect()` is outbound TCP; Workers VPC TCP connections: https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/ · https://developers.cloudflare.com/changelog/post/2026-06-16-tcp-connect-vpc-networks/
- UDP from Workers is not yet available (announced as coming next): https://infoq.com/news/2026/08/workers-inbound-tcp-grpc
- Cloudflare's guidance on SaaS data isolation (per-tenant vs row-level): https://developers.cloudflare.com/use-cases/saas/data-isolation

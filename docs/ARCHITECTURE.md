# ISP Billing Platform — System Architecture (v2.0 · VPS + Cloudflare)

> **Status:** Proposed · **Date:** 2026-11-28 · **Supersedes:** [v1 Cloudflare-native](archive/ARCHITECTURE-v1-cloudflare-native.md)
> **Inputs:** `isp-billing-full-project-prompt-v2.md` (product spec, the source of truth) and `demo-isp-billing-panel.html` (the approved UI)
> **Fixed stack:** Frontend = **Next.js static export on Cloudflare Pages** · Backend = **Hono (Node.js) on VPS** · Database = **PostgreSQL** · Cloudflare in front of everything
> **MikroTik Decision Update:** As of Dec 2026, MikroTik integration uses **RouterOS TCP/TLS Binary API only**. Built-in FreeRADIUS / NAS tables & endpoints were removed (`0016_mikrotik_api_only.sql`); billing is the single source of truth with per-router configurable polling intervals (`1 / 5 / 10 / 30 min`) and Auto-Heal.

---

## 0. Executive summary

**Cloudflare serves and protects; the VPS computes and stores.**

- **Cloudflare** hosts the four static frontends on Pages and provides DNS, WAF, DDoS protection, Turnstile and Access. It hides the API origin behind a **Tunnel** (no open web ports on any server) and stores files, PDFs and off-site backups in **R2**.
- **The VPS** runs the Hono API, background workers, the network daemon (MikroTik/OLT), **FreeRADIUS**, the **router VPN gateway** (WireGuard + SSTP/L2TP) and **PostgreSQL** with TimescaleDB.
- **ISP routers connect to us over their built-in VPN.** In Phase 1 there is no software to install at the ISP: the panel generates a RouterOS script and the merchant pastes it into their router. RADIUS and router API traffic only ever travel *inside* that tunnel and are never exposed to the internet.
- **PostgreSQL does the heavy lifting.** It provides real ACID transactions for money, Row-Level Security for tenant isolation, `ltree` for reseller chains, `pg_trgm` for client search, and TimescaleDB for IP logs and bandwidth. Background jobs are queued in the same transaction as the data change (pg-boss), so jobs are never lost or duplicated.
- **One language everywhere:** TypeScript for the API, workers, network daemon, web and mobile, sharing one monorepo of domain packages.

### Technology choices

| Layer | Choice | Why this one |
|---|---|---|
| Monorepo | **pnpm workspaces + Turborepo** | Industry standard, cached builds |
| Language | **TypeScript 5.x (strict)** everywhere | One team, shared types end to end |
| Runtime | **Node.js 24 LTS** | Most stable and best-supported server JS runtime; native modules (argon2, ssh2) |
| HTTP framework | **Hono** + `@hono/node-server` + `@hono/zod-openapi` | Fast and typed. Generates both a typed RPC client and an OpenAPI 3.1 spec |
| Validation | **Zod 4** (shared schemas) | One schema used by API, web forms and mobile |
| Database | **PostgreSQL 18** (17 is acceptable) | Native `uuidv7()`, async I/O, mature replication |
| PG extensions | **TimescaleDB**, `ltree`, `pg_trgm`, `citext`, `btree_gist`, `pg_stat_statements` | Time series (IP logs, bandwidth), reseller tree, fuzzy search, case-insensitive usernames, range exclusion, query insight |
| ORM / migrations | **Drizzle ORM** (`postgres.js` driver) + drizzle-kit (SQL reviewed in PRs) | Type-safe and SQL-transparent, with no runtime overhead |
| Connection pooling | **PgBouncer** (transaction mode) | Many worker processes share few connections. `SET LOCAL` keeps RLS safe in transaction mode |
| Jobs / scheduling | **pg-boss** | **Transactional enqueue** (the job commits atomically with the data change), cron, retries, dead-letter, singleton jobs. Nothing extra to run |
| Cache / pub-sub / rate limits | **Valkey 8** (open-source Redis fork) | Sessions cache, permission cache, rate limiting, realtime fan-out across nodes |
| Realtime | **WebSockets** (`ws` via `@hono/node-ws`) + Valkey pub/sub | Live sync log, live bandwidth, dashboard counters, SLA timers, Phase 2 chat |
| RADIUS | **FreeRADIUS 3.2**: auth via `rlm_rest` → internal Hono endpoint; accounting via `rlm_sql` → TimescaleDB | The industry-standard RADIUS server. Passwords stay encrypted in the database and are decrypted only at auth time |
| Router VPN | **WireGuard** (RouterOS v7) + **accel-ppp** (SSTP/L2TP for RouterOS v6) | Native on MikroTik, so no extra software at the ISP. Supports v6 routers, which are still common in Bangladesh |
| MikroTik | `node-routeros` (API 8728 / API-SSL 8729) + RouterOS v7 REST | Supports both v6 and v7 |
| OLT | `telnet-client` (VSOL/BDCOM/C-Data) + `net-snmp` (CoreLink) | Behind a driver interface with a certification gate |
| PDF | **Gotenberg 8** (Chromium HTML→PDF service) + Noto Sans Bengali / Hind Siliguri | Bangla conjunct letters render correctly; standard Docker service |
| Auth | Own session auth: `@node-rs/argon2`, `@oslojs/otp` (TOTP), opaque sessions | Full control over the many user types (vendor, staff, reseller, subscriber); no vendor lock-in |
| Frontend | **Next.js 15+ `output: 'export'`** · Tailwind v4 · shadcn/ui · TanStack Query/Table/Virtual · react-hook-form · ECharts · next-intl | Pure static files on Pages: fastest possible delivery and no server to run |
| Mobile | **Expo (React Native)**, EAS Build/Update | Shares the SDK, permissions and i18n code with the web |
| Deploy | **Docker** images + **Kamal 2** (zero-downtime deploys to VPS) · GitHub Actions | Simple, repeatable and auditable. No Kubernetes overhead |
| Observability | **OpenTelemetry** + **pino** logs → **Grafana Cloud** (metrics, logs, traces) · **Sentry** (errors) · node/postgres exporters | Industry standard without running the monitoring stack yourself |
| Backups | **pgBackRest → R2** (point-in-time recovery) + per-tenant logical backups → R2 | Disaster recovery for the whole platform plus the one-click per-ISP restore feature |
| Secrets | **SOPS + age** (encrypted in repo) → Kamal secrets; KEK for envelope encryption | No plaintext secrets anywhere |

---

## 1. System context

```mermaid
flowchart LR
  subgraph CF["Cloudflare"]
    PG1[Pages: app.<br/>Merchant panel]
    PG2[Pages: my. / pay.<br/>Client portal · Quick Pay · Expire page]
    PG3[Pages: admin.<br/>Vendor console + Access]
    PG4[Pages: www.<br/>Marketing + signup]
    WAF[DNS · WAF · DDoS · Turnstile · Rate rules]
    TUN[Tunnel → api.]
    R2[(R2: files · PDFs · backups · log archive)]
  end
  subgraph VPS["VPS cluster (Singapore or BD datacenter)"]
    API[api · Hono + WebSocket]
    WRK[worker · pg-boss jobs]
    NET[netd · MikroTik/OLT/CoA/polling]
    RAD[FreeRADIUS]
    GW[VPN gateway · WireGuard + accel-ppp]
    PGB[PgBouncer]
    DB[(PostgreSQL 18 + TimescaleDB)]
    VK[(Valkey)]
    GOT[Gotenberg PDF]
  end
  subgraph ISP["ISP premises"]
    MT[MikroTik / NAS]
    OLT[OLTs]
  end
  Browser((Staff / Clients)) --> PG1 & PG2 & PG3 & PG4
  Browser -->|HTTPS + WSS| WAF --> TUN --> API
  Apps((Client App / Business App)) --> WAF
  API --> PGB --> DB
  WRK --> PGB
  NET --> PGB
  API & WRK & NET --- VK
  WRK --> GOT
  WRK --> R2
  MT ==>|"WireGuard / SSTP to gateway public IP"| GW
  GW --- RAD & NET
  MT -.-|"RADIUS auth/acct, API, CoA: inside tunnel only"| RAD
  NET -.-|"Telnet/SNMP via MikroTik routing"| OLT
  EXT[bKash · Nagad · SSLCommerz · SMS · Telegram · FCM] <--> WAF
  WRK --> EXT
```

**Traffic rules:**
- Web and API traffic enters **only through Cloudflare** (Tunnel), so no server has an open HTTP or SSH port.
- The **only public ports** on the platform are on the VPN gateway: UDP 51820 (WireGuard), TCP 443 (SSTP) and UDP 1701/500/4500 (L2TP/IPsec). Cloudflare can't proxy these UDP tunnels on standard plans, so the gateway has a direct public IP and hardened nftables rules.
- **RADIUS (1812/1813/3799) and the MikroTik API listen only on tunnel interfaces.**

---

## 2. Monorepo layout

```
isp-billing/
├─ apps/
│  ├─ api/               # Hono HTTP + WebSocket server (merchant, reseller, client, public, vendor, internal)
│  ├─ worker/            # pg-boss consumers + cron: billing, notifications, backups, imports, reports
│  ├─ netd/              # Network daemon: reconcile/sync, MikroTik API, OLT Telnet/SNMP, CoA, bandwidth polling
│  ├─ web/               # Next.js static export → Pages (Merchant panel: Admin/Employee/Reseller views)
│  ├─ portal/            # Next.js static export → Pages (Client portal, Quick Pay, Expire page)
│  ├─ admin/             # Next.js static export → Pages (Vendor console, behind Cloudflare Access)
│  ├─ www/               # Next.js static export → Pages (marketing, pricing calculator, trial signup)
│  ├─ mobile-client/     # Expo — Client App
│  └─ mobile-business/   # Expo — Business App (one app, role-based)
├─ packages/
│  ├─ domain/            # PURE logic, zero I/O: billing, pro-rata, pricing, ledger rules, matcher,
│  │                     #   reconcile planner, down-cause, SLA, SMS segment counter
│  ├─ db/                # Drizzle schema, migrations, RLS policies, tenant-scoped tx helper, seeds
│  ├─ contracts/         # Zod: API DTOs, events, job payloads, realtime messages
│  ├─ authz/             # Permission + entitlement catalog, policy engine (shared API/web/mobile)
│  ├─ crypto/            # Envelope encryption, Secret<T> type, argon2 wrappers, audit hash-chain
│  ├─ network/           # MikroTik (API + REST) clients, OLT drivers, RADIUS CoA client, RouterOS script generator
│  ├─ integrations/      # bKash, Nagad, SSLCommerz, SMS providers, Telegram, FCM, Google Drive, Gotenberg
│  ├─ sdk/               # Typed API client (Hono RPC) + TanStack Query hooks + WS client
│  ├─ ui/                # Design tokens (from demo HTML) + React components
│  ├─ ui-native/         # Same tokens for React Native
│  ├─ i18n/              # bn (default) / en messages; ৳ + lakh formatting; Asia/Dhaka dates
│  ├─ pdf-templates/     # HTML templates: invoice, receipt, subscriber form, voucher sheet, reports
│  ├─ testing/           # Testcontainers helpers, factories, MikroTik/OLT simulators, golden transcripts
│  └─ config/            # tsconfig, eslint (incl. boundary + no-raw-sql rules), prettier, tailwind preset
├─ infra/
│  ├─ docker/            # Dockerfiles (api, worker, netd), freeradius/, gateway/ (wireguard + accel-ppp)
│  ├─ kamal/             # deploy.yml per environment, accessories (postgres, valkey, pgbouncer, gotenberg)
│  ├─ postgres/          # postgresql.conf tuning, pgBackRest config, init extensions
│  ├─ nftables/          # Firewall rule sets (gateway tenant isolation, default deny)
│  ├─ cloudflare/        # Terraform: DNS, Pages projects, Tunnel, WAF, Access, R2 buckets, rate rules
│  └─ chr/               # MikroTik CHR for CI integration tests
├─ docs/                 # ARCHITECTURE.md, adr/, runbooks/, api/ (generated OpenAPI)
└─ .github/workflows/
```

**Dependency rule (enforced by eslint):** `apps/*` → `packages/{db,network,integrations,authz,contracts,crypto}` → `packages/domain`. `domain` never performs I/O, so money and sync decisions are fully unit-testable.

**Cloudflare is configured with Terraform** (`infra/cloudflare`), so DNS, WAF, Access and Tunnel settings are code-reviewed and reproducible. Nobody makes manual dashboard changes.

---

## 3. Frontend on Cloudflare Pages (Next.js static export)

### 3.1 How a static Next.js app works here

- `output: 'export'` produces plain HTML/JS/CSS. Pages serves it from the edge, including Cloudflare's Dhaka locations. No Next server runs anywhere.
- **Every page is a client-rendered app shell.** Data comes from the API through **TanStack Query** (caching, background refresh, optimistic updates for Collect Bill) and live updates arrive over WebSocket.
- **Dynamic routes** (`/clients/[id]`) use the standard placeholder pattern. `generateStaticParams` returns one `_` shell, and Pages `_redirects` rewrites `/clients/*` to that shell (`/clients/:id  /clients/_/  200`). The page reads the id from the URL on the client. URLs stay clean, such as `/clients/C-10234`.
- Static export doesn't support Next.js server features (middleware, Server Actions, ISR, image optimization). None are needed: auth, redirects and data access all live in the API.
- **i18n:** `next-intl` with locale segments (`/bn/...` default, `/en/...`) generated statically. Bangla numerals are optional per tenant.
- **Performance:** route-level code splitting, TanStack Virtual for 10k-row client tables, ECharts loaded lazily, fonts self-hosted (subset Hind Siliguri + Plus Jakarta Sans), immutable caching of hashed assets at the edge.
- **Cloudflare Pages vs Workers static assets:** Cloudflare now steers new projects toward Workers static assets. Both serve identical static files; this plan uses Pages as requested, and moving later is a config change.

### 3.2 UI contract

The approved demo's CSS variables become `packages/ui/tokens.ts` and a Tailwind v4 theme. Components are rebuilt to match the demo exactly: sidebar, quick-shortcut bar (*Add Client, New Ticket, Collect Bill, Send SMS, Sync MikroTik*), stat cards, tables, pills, Down Cause label, SLA badge, sync log, masked password. **Playwright visual-regression tests compare against screenshots of the demo HTML.** The demo's dark-mode tokens carry over.

### 3.3 Domains and auth across origins

| Host | Served by | Notes |
|---|---|---|
| `app.<domain>` | Pages (`web`) | Merchant panel |
| `my.<domain>/<isp-slug>` and `pay.<domain>/<isp-slug>` | Pages (`portal`) | Client portal and Quick Pay; ISP branding loaded by slug. *Phase 2: ISPs' own domains via Cloudflare for SaaS* |
| `admin.<domain>` | Pages (`admin`) + **Cloudflare Access** | Vendor staff only (SSO, device posture) |
| `www.<domain>` | Pages (`www`) | Marketing, pricing, signup |
| `api.<domain>` | Tunnel → VPS | REST + WebSocket |

- **Web sessions:** `app.` and `api.` are the *same site*, so the API sets an `HttpOnly; Secure; SameSite=Lax; Domain=.<domain>` session cookie. CORS is a strict allowlist with credentials. Mutations also require an `Origin` check plus a custom header, which provides CSRF protection.
- **Mobile apps:** bearer tokens (a 15-minute access token plus a rotating refresh token with reuse detection), stored in the device's secure storage.

---

## 4. Backend services on VPS

### 4.1 Processes (one image per app, scaled independently)

| Service | Responsibility | Scaling |
|---|---|---|
| `api` | REST + OpenAPI, WebSocket gateway, internal endpoints for FreeRADIUS (`/internal/radius/authorize`, localhost/tunnel only) | Stateless; N replicas behind Tunnel replicas |
| `worker` | pg-boss queues: `billing`, `notify`, `payments`, `backup`, `import`, `reports`, `pdf`; cron schedules | N replicas; each queue has its own concurrency setting |
| `netd` | Router reconcile, User Sync, OLT/ONU sync, CoA/Disconnect, live bandwidth polling, router health checks | Routers are split across replicas by **Postgres advisory locks** (one owner per router, automatic takeover if a replica dies) |
| `freeradius` | PAP/CHAP/MS-CHAPv2 auth (`rlm_rest` → api, with keepalive), accounting (`rlm_sql` → `radacct` hypertable) | 2 instances; NASes are configured with primary/secondary |
| `gateway` | WireGuard + accel-ppp (SSTP/L2TP), per-tenant address plans, nftables isolation | 1 in Phase 1 → 2 for HA |
| `postgres` | PostgreSQL 18 + TimescaleDB, pgBackRest | Primary + streaming standby (Patroni) |
| `pgbouncer` | Transaction pooling | 1 per app node |
| `valkey` | Cache, rate limits, pub/sub | Single instance with persistence → Sentinel in Phase 2 |
| `gotenberg` | HTML → PDF | 1–2 |
| `cloudflared` | Tunnel connector | 1 per app node (Cloudflare balances across them, which gives HA) |

### 4.2 Deployment topology

**Phase 1 (pilot ISP):** one VPS (4 vCPU / 8 GB / NVMe) runs everything with Docker. pgBackRest streams WAL to R2 continuously.

**Production (from the 2nd–3rd ISP onwards):**

```
                 Cloudflare (Pages · WAF · Tunnel · R2 · Access)
                        │ tunnel (replicated)
        ┌───────────────┴───────────────┐
   app-1: api·worker·netd·cloudflared   app-2: (same)
        │                               │
        └──────────► PgBouncer ◄────────┘
                        │
        db-1: Postgres primary ──streaming──► db-2: standby (+ Patroni/etcd quorum on app nodes)
        Valkey (db-1)          pgBackRest → R2 (WAL + full/diff)

   gw-1 / gw-2: WireGuard + accel-ppp + FreeRADIUS (public IP, UDP)  ← ISP routers (dual tunnels)
```

- **Region:** Singapore (about 40–60 ms from Dhaka) at a reputable VPS provider, *or* a Bangladesh datacenter if BTRC data-locality rules or latency require it (§22).
- **Private network:** all nodes talk over the provider's private network or a WireGuard mesh. Postgres and Valkey are never exposed publicly.
- **SSH:** only through Cloudflare Access for Infrastructure (`cloudflared` SSH). Port 22 is closed to the internet.

### 4.3 Hono API structure

- **Route groups:** `/v1/merchant/*`, `/v1/reseller/*`, `/v1/client/*`, `/v1/public/*` (Quick Pay, expire page lookup), `/v1/vendor/*`, `/v1/hooks/*` (payment gateways, send-money, SMS delivery reports), `/internal/*` (RADIUS, accessible only from private networks).
- **Middleware chain:** request-id → OpenTelemetry span → CORS/CSRF → rate limit (Valkey) → auth → tenant resolve → entitlement → permission → **open a tenant-scoped transaction** (`SET LOCAL app.tenant_id`, `app.user_id`, `app.scope`) → idempotency (for mutations) → handler → audit → problem+json error mapper.
- **Transaction rule:** handlers never call external services (gateways, SMS, routers) inside the database transaction. Those calls happen in jobs enqueued by the transaction, which keeps transactions short and PgBouncer connections free.
- **Conventions:** OpenAPI 3.1 generated from Zod, with a Scalar docs UI; cursor pagination; required `Idempotency-Key` on payments and collections; ETag/`If-Match` on row `version` so two admins can't silently overwrite each other; RFC 9457 errors with Bangla `title`.
- **Typed client:** `hc<AppType>` in `packages/sdk`, split per route group to keep TypeScript fast, plus generated OpenAPI types for anything outside TypeScript.

---

## 5. Data architecture (PostgreSQL)

### 5.1 Multi-tenancy: shared schema with Row-Level Security

- A single database. Every tenant table has `tenant_id uuid NOT NULL` (and `branch_id` where relevant). Composite indexes start with `tenant_id`.
- **RLS on every tenant table:** `USING (tenant_id = current_setting('app.tenant_id')::uuid)`. The application connects as `app_rw`, a role that is **not** the table owner and has no `BYPASSRLS`. **Even a bug in a query cannot read another ISP's data.**
- Branch isolation and reseller-subtree scope are enforced by the repository layer, with an optional second RLS policy for branch-restricted users.
- Vendor-wide reporting uses a separate `app_vendor` role and read-only views.
- **Why not a database or schema per tenant?** Migrations across hundreds of schemas are slow and fragile, connection pools fragment, and cross-tenant vendor reports become painful. Shared schema + RLS is the standard choice for this scale (up to millions of subscribers on one well-tuned primary). A very large ISP can later be moved to a dedicated database with the same schema.

### 5.2 Conventions

- **IDs:** `uuid DEFAULT uuidv7()`, which is time-ordered and keeps indexes compact. Human-facing numbers (`client_code`, `invoice_no`) come from per-tenant sequence rows locked with `FOR UPDATE`.
- **Money:** `bigint` paisa (৳1 = 100). Never `float`.
- **Time:** `timestamptz` everywhere. Business dates (bill day, invoice period) are `date`, computed in **Asia/Dhaka**.
- **Usernames:** PPPoE usernames are `citext` and unique per tenant, because they are the migration key.
- **Concurrency:** `version int` on mutable rows. `created_at/by`, `updated_at/by`; trash rows also have `deleted_at/by` and `purge_after`.
- **Secrets:** `bytea` ciphertext with a key version (§11). Never returned by list or export endpoints.
- **Search:** `pg_trgm` GIN indexes on name, PPPoE, phone and address, giving fuzzy "search as you type" across 10k+ clients in milliseconds. Phone numbers are normalized to E.164.
- **Hierarchy:** `resellers.path ltree` (for example `r1.r7.r19`) with a GiST index. A subtree query is simply `path <@ 'r1.r7'`.
- **No overlapping status intervals:** `EXCLUDE USING gist (client_id WITH =, period WITH &&)` on `client_status_intervals`, so the database itself guarantees pro-rata correctness.

### 5.3 Schema by bounded context (abridged)

| Context | Main tables |
|---|---|
| **Platform (vendor)** | `tenants`, `plans`, `pricing_tiers`, `entitlements`, `addons`, `tenant_subscriptions`, `vendor_invoices`, `sms_wallets`, `sms_wallet_txns`, `partners`, `partner_shares`, `vendor_users`, `driver_certifications`, `announcements` |
| **Org** | `branches`, `pops`, `areas`, `sub_areas`, `settings` |
| **Identity & Access** | `users` (staff/reseller), `sessions`, `roles`, `role_permissions`, `user_grants`, `user_scopes`, `mfa_factors`, `login_attempts`, `api_keys` |
| **Subscribers** | `clients`, `client_secrets`, `client_documents`, `client_locations`, `client_notes`, `client_status_intervals`, `client_auth` (portal/app login) |
| **Catalog** | `packages` (real/display/BDIX speed, validity, price), `package_router_profiles`, `quota_policies`, `speed_schedules`, `burst_policies` |
| **Billing & Ledger** | `invoices`, `invoice_lines`, `ledger_accounts`, `journal_entries`, `journal_lines`, `payments`, `payment_allocations`, `discounts`, `promise_dates`, `idempotency_keys`, `counters` |
| **Payments** | `gateway_configs`, `gateway_txns`, `incoming_transfers`, `unmatched_payments`, `sender_rules` |
| **Network** | `routers` (mode api/radius/hybrid, auto_heal, tunnel_ip, ros_version), `vpn_peers`, `nas_clients`, `net_commands`, `sync_runs`, `sync_run_items`, `auto_heal_events` |
| **Optical** | `olts`, `pon_ports`, `onus` (mac, oui_vendor, vlan, ip, rx_dbm, distance_m, state, down_cause, down_since, last_seen), `onu_events` |
| **Telemetry (TimescaleDB hypertables)** | `radacct` (sessions/IP log), `bw_samples` (per interface/queue/client), `onu_signal_samples`; continuous aggregates `bw_1h`, `bw_1d`, `usage_daily` |
| **Resellers** | `resellers` (path ltree, level), `reseller_limits` (free lines 1–5, promise/extend days 0–5), `reseller_rates`, `reseller_invoices`, `reseller_payments` |
| **Workforce** | `collector_cash_ledger`, `collector_deposits`; P2: `attendance`, `leaves`, `salaries`, `salary_payments` |
| **Support** | `ticket_topics` (team, `sla_hours NOT NULL`), `tickets`, `ticket_messages` (reply / internal) |
| **Messaging** | `sms_templates`, `sms_rules`, `sms_messages` (segments, cost, delivery status), `push_tokens`; P2: `chat_*`, `mail_*` |
| **Inventory** | `item_types` (max 2 levels, unit), `items`, `stock_ledger`, `suppliers` |
| **Accounts** | `expense_categories`, `expenses` |
| **Audit/Trash/Backup** | `activity_log` (hash-chained, monthly partitions), `trash_index`, `tenant_backups` |
| **Vouchers (P2)** | `voucher_batches`, `vouchers` (code_hash + code_enc, shown once) |

### 5.4 Telemetry and the IP Log Server (TimescaleDB)

- **`radacct`** follows the standard FreeRADIUS accounting schema plus `tenant_id`. It is a hypertable chunked by day, compressed after 7 days (roughly 10–20× smaller), with a retention policy set by the legal period (§22).
- **IP lookup ("who had this IP at this time?")** uses an index on `(tenant_id, framed_ip, acct_start_time)` plus a time-range predicate. It answers in milliseconds even over years of compressed data.
- **Cold archive:** chunks older than N months are exported to **R2 as Parquet** (a monthly job) and kept for as long as the law requires. Hot data stays in Postgres.
- **Bandwidth:** `bw_samples` every 30–60 s, rolled up by continuous aggregates into 1 h and 1 d tables. The client app's usage graph reads `usage_daily`, so it never shows empty, and it powers the Top Users list.
- **Live bandwidth** (2–5 s refresh) never touches the database: netd polls only while someone is watching and streams through Valkey to WebSockets.

### 5.5 Postgres operations

- Tuning baked into `infra/postgres`: `shared_buffers` around 25% of RAM, `effective_cache_size` around 70%, `random_page_cost=1.1` (NVMe), `wal_compression=on`, `pg_stat_statements` enabled, autovacuum tuned for hot tables.
- **pgBackRest → R2:** continuous WAL archiving, weekly full and daily differential backups, encryption, point-in-time recovery to any second. **A restore drill runs monthly** in staging.
- **HA:** Patroni-managed streaming standby with automatic failover. PgBouncer follows the leader.
- **Migrations:** expand/contract only, reviewed SQL, run as a release step before new code goes live. Long index builds use `CREATE INDEX CONCURRENTLY`.

---

## 6. Jobs, events and scheduling (pg-boss)

### 6.1 Transactional enqueue (built-in outbox)

The state change and the job that follows it commit **in the same Postgres transaction**:

```ts
await db.tenantTx(ctx, async (tx) => {
  const payment = await ledger.postPayment(tx, cmd);           // journal + allocations + balances
  await jobs.send(tx, 'net.reconnect', { clientId: cmd.clientId }, { singletonKey: cmd.clientId });
  await jobs.send(tx, 'notify.sms', { template: 'payment_confirmation', paymentId: payment.id });
});
// committed → jobs exist · rolled back → jobs never existed
```

There is no separate outbox table, no relay and no lost or ghost events. After commit, a lightweight `publish()` sends a realtime event to Valkey (best-effort, UI only).

### 6.2 Queues

| Queue | Examples | Notes |
|---|---|---|
| `billing.*` | `billing.run(tenant, date)`, `billing.invoice(clientId)`, `reseller.invoice-run`, `vendor.invoice-run` | Fan-out: one parent job per tenant → batches of 500 clients |
| `net.*` | `net.reconcile(router)`, `net.enable/disable/kick(client)`, `net.user-import(router)`, `olt.sync(olt)` | `singletonKey` per router/client prevents duplicates; consumed by `netd` |
| `payments.*` | `payments.verify(gatewayTxn)`, `payments.match(transfer)` | Gateway verification is server-to-server |
| `notify.*` | `notify.sms`, `notify.push`, `notify.telegram`, `notify.email` | Throttled per provider; refunds on delivery failure |
| `backup.*` | `backup.tenant`, `restore.tenant`, `trash.purge`, `logs.archive` | Long-running, low concurrency |
| `import.*` | `import.csv`, `import.competitor` | Errors reported per row |
| `reports.*`, `pdf.*` | BTRC, collection reports, invoice PDFs | Results stored in R2 |

Every queue has retries with exponential backoff, a **dead-letter queue**, and an alert when a job lands in it.

### 6.3 Cron (Asia/Dhaka; pg-boss schedules with `tz`)

| When (BDT) | Job |
|---|---|
| every minute | SLA tick (75% reminder, breach escalation), queued auto-disconnects, router health checks |
| every 5 min | Incremental reconcile for routers with pending drift; payment-gateway retry |
| 00:05 daily | Billing run (clients whose bill day is today), expiry sweep, interval close-out, Collector cash snapshot |
| 03:00 daily | Per-tenant logical backups (staggered), trash purge, telemetry compression |
| 1st of month 01:00 | Reseller invoice run, vendor SaaS invoice run, log archive to R2 |
| Mon 02:00 | IEEE OUI refresh, full reconcile, ledger-vs-balance verification |

---

## 7. Billing and money

### 7.1 Double-entry ledger

| Event | Debit | Credit |
|---|---|---|
| Invoice issued | Client receivable | Revenue (package / connection fee) |
| Cash collected by collector | Collector cash-in-hand | Client receivable |
| Collector deposits to office | Office cash | Collector cash-in-hand |
| bKash / Nagad gateway payment | Gateway clearing | Client receivable |
| Advance (no open invoice) | Cash / Gateway | Client advance (liability) |
| Discount | Discount expense | Client receivable |
| Correction | *mirror reversal of the original entry; ledger rows are never edited* | |

- **The database enforces balance:** a `DEFERRABLE INITIALLY DEFERRED` constraint trigger checks Σdebit = Σcredit for each journal entry at commit. An unbalanced entry **cannot be committed**.
- **The ledger is append-only:** `UPDATE` and `DELETE` on journal tables are revoked from `app_rw`.
- **Concurrency:** the client's balance row is locked with `SELECT … FOR UPDATE` (or a per-client advisory lock) inside the transaction. **Two collectors collecting from the same client at the same moment cannot double-post.**
- **Idempotency:** `idempotency_keys(tenant_id, key) UNIQUE` stores the original response, so a retry returns the same result. `UNIQUE(gateway, trx_id)` blocks double gateway posts, and `UNIQUE(device_id, local_seq)` blocks double offline-collection posts.
- **Projections:** `clients.balance_paisa`, `due_paisa` and `expires_at` are updated in the same transaction. The weekly verification job recomputes them from the ledger and alerts on any drift, which should never happen.
- **Collector Deposit** ("how much collected, deposited and still in hand") falls out of the ledger directly.

### 7.2 Fixed-day billing (Phase 1)

- `bill_day ∈ 1..31`. For short months it is clamped to the month's last day. A late payment **never moves** the bill day.
- `billing.run` at 00:05 BDT selects due clients (active or expired, not trashed). `UNIQUE(client_id, period)` makes it idempotent and safe to re-run.
- Invoice lines: package fee − permanent discount (+ connection fee on the first invoice) + carried-forward due. The advance balance is auto-applied.
- Payments are allocated **FIFO** to the oldest open invoice. Partial payments and multi-month advances are supported.
- **Expiry** = next bill date at 23:59 BDT + grace days. A **promise date** extends it. Expiry enqueues `net.disable` (API mode) or a CoA disconnect plus auth reject (RADIUS mode). A payment enqueues `net.enable`, so the line comes back within seconds.
- **Date-to-Date billing (Phase 2)** plugs in as a second strategy behind the same `BillingStrategy` interface in `packages/domain`.

### 7.3 Reseller prepaid pro-rata

- `client_status_intervals` stores the exact period during which each client was active and under which reseller. The `EXCLUDE` constraint prevents overlapping intervals.
- **Reading of the spec:** a reseller's clients include both active and expired ones, but each client is billed **only for its active days** (§5 of the spec). Expired days cost ৳0. Because intervals are exact, a reseller gains nothing by expiring clients just before a count (the "snapshot loophole").
- On the 1st of each month: a **forecast** invoice is billed in advance (current billable clients × days × rate) together with a **true-up** line for last month (actual active days × daily rate − last month's forecast).
- Each level of the chain (Retailer → Sub-Reseller → Reseller → Merchant) is invoiced on its own `ltree` subtree. Partial payments carry forward with reminders, and an optional tolerance lets a reseller keep operating while a small shortfall is outstanding.

### 7.4 Vendor (SaaS) pricing, decided 2026-11-28

- 1–500 active clients: flat **৳1,500**.
- 500–5,000 clients: the per-client rate slides linearly through the anchor points (510 → ৳3.00, 1,000 → ৳2.50, 3,000 → ৳2.10, 5,000 → ৳2.00) and applies to the **whole** base.
- 5,000–10,000 clients: flat **৳2.00 per client** on the whole base.
- Above 10,000 clients: **৳20,000 + ৳1 for each client beyond 10,000** (12,000 → ৳22,000; 20,000 → ৳30,000).
- Tiers live in `pricing_tiers` (config, not code). A unit test asserts the bill rises at every client count from 1 to 50,000.
- The active-client count is the monthly average of daily active clients, using the same interval data as reseller billing. Add-ons, one-time fees (Expire Page ৳1,000) and SMS credit are separate invoice lines. The 7-day trial job sends reminders on days 5 and 6, switches the account to read-only, then suspends it.

---

## 8. Network layer

### 8.1 Router onboarding (zero install at the ISP)

1. The merchant clicks **Add Router** and selects its RouterOS version (v6 or v7).
2. The platform allocates a tunnel IP from the tenant's private subnet (each tenant gets its own `/24` inside `10.64.0.0/10`), creates the VPN peer (WireGuard keypair, or SSTP credentials for v6) and a RADIUS NAS secret.
3. The panel shows a **one-paste RouterOS script**. It creates the tunnel, adds the RADIUS client (pointing at the tunnel IP), creates an API user with least privilege, restricts API access to the tunnel subnet, and sets up the expire-page redirect rules.
4. netd verifies the setup: tunnel up → API login → RADIUS test → profile import. Each check shows green or red in the panel.

**Tenant isolation at the gateway:** nftables drops all forwarding between tenant subnets. Routers can reach only the platform's RADIUS and API addresses, never another tenant's routers. The router's API service listens only on the tunnel interface.

### 8.2 Sync engine: desired-state reconciliation

```mermaid
sequenceDiagram
  participant Q as pg-boss (net.reconcile)
  participant N as netd (holds advisory lock for router)
  participant DB as PostgreSQL (billing = truth)
  participant M as MikroTik (via tunnel)
  participant UI as Panel (WebSocket)
  Q->>N: job(routerId)
  N->>N: pg_try_advisory_lock(router) — one sync per router
  N->>DB: desired = non-trashed clients bound to router
  N->>M: read /ppp/secret, /ppp/active, /ppp/profile
  N->>N: plan = diff(desired, actual)  [pure fn, packages/domain]
  N->>N: circuit breaker: disables > max(20, 5%)? → pause + alert + require confirm
  loop batched changes
    N->>M: apply (create / set / disable / enable)
    N->>DB: sync_run_items + activity_log (+ auto_heal_events)
    N-->>UI: live log line + progress (Valkey → WS)
  end
  N->>N: release lock
```

- **Managed marker:** every secret the software creates carries the RouterOS comment `isp:<clientCode>:<version>`. Secrets without it are never modified; they are only listed as "unmanaged", ready for import.
- **Auto-Heal:** if a managed client is missing from the router and is not in Trash, it is recreated with the same package, profile, IP and password. This happens only if the router's `auto_heal` toggle is on, and each restore writes an activity-log entry plus an alert. **Trashed clients are never restored.**
- **Router unreachable:** no plan is computed and no client status changes. Commands stay queued with a TTL and the router shows as **offline** in the panel. **Zero false disconnects.**
- **Router → Software (User Sync):** `net.user-import` pulls secrets and profiles, keys on the PPPoE username, offers a profile→package mapping wizard, creates clients in `imported` (review) state, and encrypts passwords on arrival.
- **Triggers:** event-driven fast path (a payment triggers enable within seconds), incremental reconcile every 5 minutes for drifted routers, full reconcile weekly, and **Sync Now** (dry-run preview → confirm → live log + progress bar).
- **Session Clear:** `/ppp/active remove` (API mode) or a RADIUS Disconnect-Request (RADIUS mode).
- **Expire page:** expired users are moved into an `expired` address-list. MikroTik redirects their HTTP traffic to `pay.<domain>/<slug>/expired` and allows only a **walled garden** (portal, API, bKash/Nagad domains) through DNS-resolved address-lists.

### 8.3 RADIUS mode

- **Auth:** FreeRADIUS `rlm_rest` calls `POST /internal/radius/authorize` on the api over the private network, using a keepalive connection. The api checks status and expiry, decrypts the password in memory (AES-GCM decryption takes microseconds) and returns Cleartext-Password plus reply attributes (`Mikrotik-Rate-Limit`, `Framed-IP-Address`, pool, session timeout). A short-lived Valkey cache holds **non-secret** attributes only.
- **Accounting:** `rlm_sql` writes Start/Interim/Stop directly into the `radacct` hypertable. This is fast, standard, and feeds the IP Log Server, live sessions, last-logout cause (mapped to plain Bangla), and usage.
- **Expiry:** an immediate CoA Disconnect-Request from netd to the NAS over the tunnel. The next login attempt is rejected or placed in the redirect pool that shows the expire page.
- **Works with any NAS:** MikroTik, Cisco, Juniper and others, as the spec requires.

### 8.4 OLT and ONU

- `OltDriver` interface: `listPons`, `listOnus`, `onuOptics` (RX/TX dBm, distance), `onuState` (online / LOS / dying-gasp / offline), `rebootOnu`.
- VSOL, C-Data and BDCOM over Telnet (expect-style state machines); CoreLink over SNMP. OLTs are reached through the ISP router's routing over the tunnel.
- **Certification gate:** a driver can't be enabled for a production tenant unless a `driver_certifications` row exists for that vendor, model and firmware range, recorded after testing on real hardware. Golden-file tests run against recorded transcripts.
- **MAC vendor** comes from the IEEE OUI table, refreshed weekly. ONUs are matched to clients by MAC, with a review queue for MACs that don't match.
- **Down Cause classifier** (pure function; rules are editable per tenant):

| Signals | Down Cause |
|---|---|
| Dying-gasp | **ONU power off** |
| LOS, and ≥ N ONUs on the same PON went LOS within 60 s | **Fiber cut · LOS** |
| LOS, isolated | **Drop fiber issue · LOS** |
| PON port down | **OLT port down** |
| ONU online, PPPoE down | **Cable unplugged / router off** |

- **Fiber Cut Detection (P2):** correlation over a sliding window per PON. The estimated cut point lies between the distance of the farthest ONU still online and the nearest ONU now offline. A dying-gasp storm means a power outage, not a fiber cut. Alerts go to the POP technician, and optionally an outage SMS goes to the affected clients.

### 8.5 Phase 2: optional Edge Agent

For ISPs that want subscriber logins to keep working **even if their link to our server is down**, add an optional on-site agent (RouterOS container or mini-PC) running a local RADIUS cache. It can also be sold as a pre-configured **"agent box"** hardware add-on. The core platform never requires it.

---

## 9. Payments

- **Gateways:** bKash Tokenized Checkout, Nagad and SSLCommerz, with per-tenant credentials (encrypted). Money goes to the ISP's own merchant account. A **Test Connection** button checks the credentials.
- **Callbacks are never trusted.** Every callback triggers a server-to-server verify/query call, then a ledger post guarded by `UNIQUE(gateway, trx_id)`.
- **Send-money webhook:** an HMAC-signed, timestamped webhook (replay window 5 minutes). The **matcher** (a pure function) tries, in order: (1) reference text = PPPoE username, (2) sender number = a client's phone (unique within the tenant), (3) amount = exactly one in-scope client's due. Anything ambiguous goes to **Unmatched Payments**, where staff can assign it in one click and "remember this sender" for the future.
- **Sources** are the gateway merchant webhook *or* the **SMS Forwarder mode** in the Business App. That mode reads bKash/Nagad confirmation SMS on the ISP's payment phone, which supports personal and agent wallets.
- **Quick Pay** (`pay.<domain>/<slug>`) requires no login. It is protected by Turnstile and rate-limited per IP and per identifier, and shows only the masked name (e.g. *Rahim A\*\*\**), due amount and package.

---

## 10. Realtime

- WebSocket at `wss://api.<domain>/v1/rt`, authenticated by the session cookie (web) or a token (mobile). Cloudflare proxies WebSockets natively.
- **Fan-out:** workers and netd publish to Valkey channels (`t:<tenantId>:<topic>`). Every api replica subscribes and delivers to its connected sockets **after filtering by the user's scope**, so a reseller never receives another subtree's events.
- **Topics:** `dashboard`, `sync:<routerId>`, `bw:<clientId|routerId>`, `tickets`, `alerts`, `payments`; P2 `chat:<roomId>`.
- **Live bandwidth is on demand:** netd polls a router only while at least one viewer is subscribed (tracked as a viewer count in Valkey).

---

## 11. Security

| Concern | Design |
|---|---|
| **PPPoE / RADIUS / router / gateway secrets** | **Envelope encryption.** Each tenant has a data key (AES-256-GCM). That key is wrapped by a master key (KEK) that lives only in server secrets, with a version number for rotation. Secrets are decrypted only in: RADIUS authorize, router sync, and the reveal endpoint. The `Secret<T>` type throws if it is ever serialized (JSON, logs, errors) |
| **Tap-to-show password** | `POST /clients/:id/secret:reveal` requires the `clients.password.reveal` permission and is rate-limited and **audit-logged**. The UI auto-hides it after 10 s. Passwords never appear in lists, exports, logs or events |
| **Login passwords** | Argon2id (`@node-rs/argon2`, OWASP parameters) plus a breached-password check |
| **Sessions** | Opaque 256-bit tokens; the database stores only a SHA-256 hash, cached in Valkey. Idle and absolute timeouts, revoke-all, IP/UA shown in "active sessions" |
| **2FA (P2, default ON for Merchant)** | TOTP plus SMS OTP fallback. **Step-up re-authentication** for restore, bulk delete, gateway credential changes and permission escalation |
| **Brute force** | Cloudflare rate-limit rules at the edge plus Valkey sliding windows per identifier. `login_attempts` records IP and UA, never the password. Progressive lockout and a merchant alert on a burst of failures |
| **Tenant isolation** | Postgres RLS (app role without BYPASSRLS), plus a **cross-tenant leak test for every endpoint** in CI, plus nftables isolation between tenant subnets at the VPN gateway |
| **Network exposure** | Web and API reachable only through Cloudflare Tunnel; SSH only through Access; Postgres and Valkey private; RADIUS and router API only on tunnel interfaces; nftables default-deny |
| **Vendor console** | Cloudflare Access (SSO + device posture) *and* app auth. Impersonation is read-only by default, time-boxed, audit-logged and shown to the merchant with a banner |
| **Webhooks** | HMAC-SHA256 with timestamps; gateway events verified server-to-server |
| **Files** | Private R2 bucket; short-lived presigned URLs after a permission check; EXIF stripped from images |
| **Activity log** | Append-only, **hash-chained** (`hash(prev ‖ row)`) so tampering is detectable. A daily anchor hash is stored separately. Before/after diffs are recorded with secrets redacted |
| **Supply chain and ops** | Dependabot/Renovate, `pnpm audit`, Semgrep, Trivy image scanning, secret scanning, signed images, SOPS-encrypted secrets, automatic OS security updates |

---

## 12. Authorization model

**Decision = Entitlement ∧ Permission ∧ Scope**

1. **Entitlement (vendor → tenant):** what the merchant's plan and add-ons unlock (`feature.fiber_cut`, `feature.radius`, `feature.retailer_level`…). It is cached in Valkey and checked first; if it fails, the API returns an "upgrade" response.
2. **Permission (tenant → user):** granular strings from a single catalog: `clients.view`, `clients.list` (**List Access**), `clients.create`, `clients.edit`, `clients.delete`, `clients.password.reveal`, `billing.collect`, `billing.discount`, `mikrotik.sync`, `mikrotik.session_clear`, `backup.restore` (Merchant only, cannot be delegated)…
3. **Scope (which rows):** `{branchIds, popIds, areaIds, resellerPath}`, applied as SQL predicates (and RLS).

- **List Access:** without `clients.list`, a user can only find a client by searching PPPoE name, address or phone (minimum query length, capped results). The list and count endpoints return 403.
- **Delegation down the reseller chain:** `effective(child) = granted(child) ∩ effective(parent)`. This is enforced when permissions are granted *and* when they are checked, so a parent's downgrade cascades automatically. Limits (free lines 1–5, promise/extension days 0–5) can never exceed the parent's.
- **Roles** (Merchant, Manager, Collector, Technician, Support, Reseller, Sub-Reseller, Retailer) are editable **permission presets**.
- The same catalog drives `<Can perm="…">` in the web panel and mobile apps, so the UI and API always agree.

---

## 13. Mobile apps (Expo)

- **Shared code:** `@isp/sdk`, `@isp/authz`, `@isp/i18n`, `@isp/ui-native`. Builds via EAS Build; over-the-air updates via EAS Update; push via Expo Notifications (FCM/APNs).
- **Client App:** Home (Due, Balance, Monthly Fee, Day Left, connection status + ONU dBm, Live Bandwidth), payment, payment history with invoice view and download/print, FTP/Movie server, offers, bulletin, tickets, package change, usage graph, notifications, speed test, voucher redeem, profile, FAQ/hotline, refer a friend, and **Calling: "Coming Soon"**. The password is masked with tap-to-show and auto-hides after 10 s. Password change is controlled by the merchant's setting.
- **Business App (one app, role-based):** the navigation is built from the user's effective permissions. **Offline collection (P2)** stores entries in local SQLite with `deviceId + localSeq + originalTimestamp` and syncs with `Idempotency-Key = deviceId:seq`. The server rejects duplicates and flags suspiciously old entries in the activity log. The app also includes the SMS Forwarder mode (§9).

---

## 14. Notifications

- **SMS:** a provider abstraction (primary plus failover gateway), masking and non-masking sender IDs. A **segment counter** handles GSM-7 (160/153 characters) and **UCS-2 for Bangla (70/67)**, so cost previews and wallet debits are exact. The tenant SMS wallet is debited on send and refunded on failed delivery; low balance triggers an alert. Templates use `{name} {due} {expiry} {pay_link}`, with auto-rules for reminders, expiry, payment confirmation, lock/unlock and salary.
- **Telegram (P2):** staff alerts, toggled per event type.
- **Voice / PBX (P2):** a provider or Asterisk AMI adapter; incoming-call popup over WebSocket.
- **Email (P2):** SMTP send (a transactional provider) and an IMAP inbox bridge.

---

## 15. Backup, restore and disaster recovery

| Layer | Mechanism | Recovery point / retention |
|---|---|---|
| Whole platform | **pgBackRest → R2**: continuous WAL archiving plus full/differential backups, encrypted | Any second; 35 days |
| Per ISP (product feature) | `backup.tenant`: `COPY (… WHERE tenant_id = $1)` of every table → compressed NDJSON → **encrypted with the tenant's data key** → R2, plus a manifest (row counts, SHA-256) | Daily + on demand; **7 daily / 4 weekly / 6 monthly** |
| Off-site | Copy to the merchant's **Google Drive** (OAuth) and/or a second R2 bucket | Same |
| Telemetry | Compressed hypertables plus a monthly Parquet archive in R2 | Legal period |

**One-click restore** (Merchant only, step-up auth):
1. Take an automatic pre-restore backup.
2. Put the tenant in read-only maintenance (a Valkey flag; the panel shows a banner).
3. Delete the tenant's rows and re-insert from the backup in a **single Postgres transaction**, so it is all-or-nothing. Verify the checksums.
4. **Never push the restored state to routers automatically.** Show a dry-run reconcile diff, and apply it only after the merchant confirms, so a restore of old data can't cause a mass disconnect.
5. Write activity-log entries and send alerts. Backup failure → panel + Telegram alert. The dashboard shows the time of the last successful backup.

---

## 16. Observability and SLOs

- **Telemetry:** OpenTelemetry SDK in api, worker and netd → Grafana Cloud (Tempo traces, Prometheus metrics, Loki logs). Structured pino logs carry `request_id`, `tenant_id` and `actor_id`, with secrets redacted.
- **Errors:** Sentry for Node, the Next.js static apps and React Native.
- **Infrastructure metrics:** node_exporter, postgres_exporter, pgBackRest status, FreeRADIUS stats, WireGuard peer handshake age.
- **Business metrics:** router online %, sync drift count, auto-heal rate, payment→reconnect latency, unmatched payments, SMS delivery rate, queue lag and dead-letter depth.
- **Uptime:** external checks (for example Better Stack) and a public status page. A **canary CHR router** in production is reconciled every 5 minutes.

| SLO | Target |
|---|---|
| API availability | 99.9% (Phase 1) → 99.95% (HA) |
| API p95 read latency | < 150 ms (from Dhaka, via Cloudflare) |
| Payment posted → line re-enabled | p95 < 10 s |
| RADIUS auth p99 | < 50 ms in the server (excluding tunnel latency) |
| Reconcile of a 5k-user router | < 60 s |
| False disconnects caused by the platform | **0** (treated as an incident) |
| Backup success | 100% (an alert fires on any miss) |

---

## 17. Testing strategy

| Level | Tooling | Focus |
|---|---|---|
| Unit | Vitest + fast-check | `packages/domain` ≥ 95% coverage. Property tests for ledger invariants (every entry balances; replaying events gives the same balances) |
| Integration | Vitest + **Testcontainers** (real Postgres 18 + TimescaleDB + Valkey) | Routes, RLS isolation (cross-tenant leak test per endpoint), idempotency, transactional jobs, migrations |
| Network | **MikroTik CHR** in CI (v6 + v7) + FreeRADIUS container | Tunnel onboarding script, reconcile, auto-heal, session clear, RADIUS auth/accounting/CoA |
| OLT | Golden Telnet/SNMP transcripts + hardware certification checklist | Driver parser correctness |
| E2E | Playwright against preview deploys (Pages preview + staging API) | Add client → invoice → collect → reconnect; reseller invoicing; restore |
| Visual | Playwright screenshots vs the approved demo | UI matches the demo exactly |
| Load | k6 | Billing run for 10k clients, 1k concurrent dashboards, RADIUS burst (radperf), webhook storms |
| Security | Semgrep, Trivy, ZAP baseline, dependency audit | — |

---

## 18. Environments and CI/CD

- **Local:** `docker compose up` brings up Postgres + TimescaleDB, Valkey, PgBouncer, FreeRADIUS, Gotenberg and a CHR router. `pnpm dev` runs the api, worker, netd and the Next apps. The database is seeded with a demo ISP.
- **Preview:** every PR gets Cloudflare Pages preview URLs. They talk to a shared staging API or a per-PR API instance (optional).
- **Staging:** production-like servers, CHR routers, payment sandboxes.
- **Production:** HA topology (§4.2).
- **Pipeline (GitHub Actions + Turborepo remote cache):** lint → typecheck → unit → integration (Testcontainers) → build images → Trivy scan → CHR network tests → deploy previews → E2E + visual → *(main)* deploy staging → smoke → **Kamal zero-downtime deploy to production** (migrations run as a pre-deploy hook) → Pages production deploy.
- **Rollback:** `kamal rollback` to the previous image. Migrations are always backward-compatible (expand/contract), so rolling back code is always safe.
- **Feature flags:** commercial entitlements plus ops kill switches (e.g. disable auto-heal platform-wide).

---

## 19. Cloudflare services used, and why

| Service | Used for |
|---|---|
| **Pages** | The four static Next.js frontends at the edge, with PR previews |
| **DNS + WAF + DDoS** | Every hostname; OWASP managed rules; bot protection on login and Quick Pay |
| **Tunnel** | API origin hidden; no open web ports; replicated connectors for HA |
| **Access (Zero Trust)** | Vendor console, Grafana, SSH to servers (no public port 22) |
| **Turnstile** | Login, Quick Pay, signup |
| **Rate limiting rules** | First line of defence before traffic reaches the VPS |
| **R2** | Documents/photos, invoice PDFs, exports, per-tenant backups, pgBackRest repository, telemetry archive (no egress fees) |
| **Cloudflare for SaaS (P2)** | ISPs' own custom domains for the portal and Quick Pay |
| **Email Routing (optional)** | Inbound support mail for the vendor |

---

## 20. Additional features (beyond the 37)

| # | Feature | Phase | Value |
|---|---|---|---|
| A1 | **Sync dry-run + mass-disable circuit breaker** | 1 | "The software will never mass-disconnect you by mistake" |
| A2 | **Zero-install router onboarding** (one-paste RouterOS script + green/red checks) | 1 | Trial-to-paid conversion inside 7 days |
| A3 | **Tamper-evident activity log** | 1 | Cheating by staff or resellers is provably detectable |
| A4 | **Verifiable receipts** (QR/short link to the official receipt) | 1 | Stops fake collector receipts |
| A5 | **SMS Forwarder mode** for send-money matching | 1–2 | Auto-activation with personal or agent wallets |
| A6 | **Collector GPS + time stamp** on every collection | 2 | Field accountability |
| A7 | **Known-outage broadcast** (fiber cut / POP power → SMS + app banner to affected clients) | 2 | Big drop in support calls |
| A8 | **Maker–checker approvals** (large discounts, bulk delete, restore, gateway changes) | 2 | Fraud control for large ISPs |
| A9 | **Collection forecast and churn risk** | 2 | Better cash planning |
| A10 | **Competitor importers** (Silicon, NetFee presets) | 2 | Faster migrations, which are the main sales channel |
| A11 | **Public API keys + outgoing webhooks** for ISPs | 2 | Enterprise readiness |
| A12 | **Edge Agent / "agent box"** with offline RADIUS | 2 | Reliability upsell and hardware revenue |
| A13 | **Per-ISP public status page** | 2 | Professional image |
| A14 | **Bangla natural-language search/assistant** (permission-aware) | 3 | Differentiating UX add-on |

---

## 21. Delivery roadmap

Phase 1 follows the spec's build order exactly. M0 is added first because every module depends on it.

| Milestone | Contents | Exit criteria |
|---|---|---|
| **M0 Foundation** | Monorepo, CI/CD, Terraform for Cloudflare, Kamal + Docker, Postgres + RLS + extensions, pgBackRest → R2, auth/sessions, authz engine, activity log, pg-boss, WebSocket gateway, design system ported from the demo, i18n, **minimal vendor console** (tenants, trial, entitlements) | RLS leak tests green; shell matches the demo |
| **M1 Dashboard shell** | Layout, sidebar, shortcut bar, stat cards wired to projections | Visual-regression match |
| **M2 MikroTik + OLT add** | VPN gateway, one-paste onboarding script, router CRUD + checks, first certified OLT driver | v6 and v7 CHR onboard end to end |
| **M3 POP/Area structure** | Branch → POP → Area → Sub-area | — |
| **M4 User Sync** | Router → software import + profile mapping; ONU sync + MAC matching | Lossless import from the pilot router |
| **M5 Client Management + Packages** | Full profile, encrypted password + reveal, Down Cause, reconcile engine + auto-heal + circuit breaker, session clear, lock/unlock | Zero false disconnects on CHR and pilot |
| **M6 Billing, Collection, Due** | Ledger, billing run, collection, gateways, send-money matcher, unmatched list, due list, promise date, auto disconnect/reconnect, Bangla PDFs, billing reports | Ledger property tests; payment → reconnect < 10 s |
| **M7 SMS** | Providers, wallet, templates, rules, delivery reports | — |
| **M8 Employee & Reseller** | Roles/permissions UI, List Access, collector deposit; reseller chain, delegation, pro-rata invoicing | Delegation-cascade tests |
| **M9 Bandwidth** | Live (on demand) + history + Top Users | — |
| **M10 Inventory** | Types, stock ledger, fiber auto-deduct, low-stock alert | — |
| **M11 Activity Log UI, Trash, Backup/Restore** | Search, trash + purge, tenant backup/restore + Google Drive | Restore drill passes |
| **M12 Client App + Tickets + IP Log** | Expo Client App, tickets + SLA, RADIUS mode, IP Log Server | **Pilot ISP go-live** |
| **Phase 2** | Business App (offline collection, SMS forwarder), Reports/BTRC, Accounts, HRM & Payroll, Network Alerts, Telegram, 2FA, Bulk Import, Settings center, full Vendor Portal, Branch UI, Fiber Cut, POP Power, Vouchers/Hotspot, Network Diagram, Team Chat, Mail, Voice, PBX, Date-to-Date billing, Customer Portal, Edge Agent | Released gradually, gated by entitlements |

---

## 22. Spec conflicts and open questions

| # | Item | Status |
|---|---|---|
| 1 | Pricing curve between 5,000 and 10,000 clients | **Resolved 2026-11-28:** ৳2/client up to 10,000, then ৳1 only for clients above 10,000 (§7.4). *The spec's §4 should be updated to match.* |
| 2 | Sidebar order: §6.1 list vs the demo's grouped layout | **Recommended:** the demo's grouped layout (it is the approved design) containing all §6.1 modules. Then update the spec. *Needs your confirmation.* |
| 3 | Phase labels (Reports, Settings, Vendor Portal and Branches are marked P2 but Phase 1 depends on them) | **Recommended:** minimal versions in Phase 1, full versions in Phase 2; `branch_id` in the schema from day 1 |
| 4 | Reseller billable statuses | **No conflict on re-reading the spec:** expired clients are in the count, but only active days are billed (§7.3) |
| 5 | Mobile stack | **Recommended:** Expo (React Native) |
| 6 | IP log retention (BTRC) | **Open.** Storage is cheap with compression and the R2 archive. Confirm the legal period |
| 7 | SMS provider(s) | **Open.** Which Bangladeshi gateway contracts do you have? |
| 8 | Hosting region | **Open.** Singapore VPS vs a Bangladesh datacenter (BTRC data-locality, latency) |
| 9 | RouterOS versions at your pilot ISP | **Open.** v6 routers need the SSTP/L2TP path; v7 can use WireGuard |
| 10 | GitHub repository | **Open.** No URL has been shared yet |

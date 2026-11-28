# ISP Billing

Multi-tenant ISP billing and network-management platform for the Bangladesh market.
**Stack:** Next.js static export on Cloudflare Pages · Hono (Node) API on VPS · PostgreSQL · Cloudflare in front.

- Product spec: [isp-billing-full-project-prompt-v2.md](isp-billing-full-project-prompt-v2.md)
- Approved UI: [demo-isp-billing-panel.html](demo-isp-billing-panel.html)
- Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

## Status — this is a foundation, not the finished product

The full spec has 37 features. What exists today:

| Area | State |
|---|---|
| `@isp/domain` — fixed-day billing, FIFO payment allocation, vendor pricing, send-money matcher, router reconcile planner (auto-heal + circuit breaker), SMS segments (Bangla UCS-2), Down Cause, SLA | **Done, 24 tests** |
| `@isp/authz` — permission catalog, roles, reseller delegation (∩ parent), List Access | **Done, 5 tests** |
| `@isp/crypto` — AES-256-GCM envelope encryption, `Secret<T>`, scrypt, hash-chained audit log | **Done, 9 tests** |
| `@isp/db` — schema with Row-Level Security, append-only balanced ledger, migrations, `collectPayment` | **Written, typechecks — NOT yet run against a real Postgres** |
| `@isp/api` — login/sessions, clients (encrypted password + audited reveal), packages, collection, dashboard | **Written, 4 guard tests; DB-backed routes untested** |
| `@isp/web` — login, dashboard, client list in the demo's emerald theme (static export) | **Builds; not exercised against a live API** |
| MikroTik/OLT daemon, FreeRADIUS, VPN gateway, SMS, tickets, resellers, inventory, reports, backup/restore, mobile apps, … | **Not started** (see roadmap in the architecture doc) |

Before trusting the money path, run the migration and write integration tests against Postgres
(Testcontainers is the planned approach). Until then treat `packages/db` as unverified.

## Run locally

```powershell
pnpm install
docker compose up -d                      # Postgres (+ TimescaleDB) and Valkey
copy .env.example .env                    # then set MASTER_KEY_B64 (see the file)
pnpm db:migrate                           # as the owner role (DATABASE_ADMIN_URL)
# set a password for the app role:  ALTER ROLE isp_app PASSWORD '...'
pnpm dev:api                              # http://localhost:8787
pnpm dev:web                              # http://localhost:3000
```

There is no seed or signup yet — create the first tenant and user directly in SQL.

```powershell
pnpm build   # turbo: builds packages, api, and the static web export (apps/web/out)
pnpm test
```

## Known gaps and decisions to revisit

- Passwords use scrypt (no native build step). Swap to Argon2id once native deps are approved.
- Follow-up jobs go to an `outbox` table in the same transaction; the pg-boss consumer is not written yet.
- `@hono/zod-openapi` / generated OpenAPI is not wired in; routes use `@hono/zod-validator`.
- Pricing follows the 2026-11-28 decision: ৳2/client to 10,000, then ৳1 only for clients beyond 10,000.
  Spec §4 still carries the old wording and should be updated.

## CI

A ready-made GitHub Actions workflow is in [docs/ci-workflow.yml.example](docs/ci-workflow.yml.example). It was not pushed as `.github/workflows/ci.yml` because the credential used for the first push lacked GitHub's `workflow` scope. Copy it into place from an account/token that has that scope.

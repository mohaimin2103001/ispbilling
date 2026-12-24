# Going live

Three processes: the **API**, the **worker** (nightly bills, expiry, router and OLT checks) and the **static web site**
(`apps/web/out`, any static host). One PostgreSQL 17 database.

## 1. Database

```powershell
pnpm db:migrate
```

Run it as the owner role (`DATABASE_ADMIN_URL`). It creates two limited roles. Give each a long password of its own, in `psql`:

```sql
ALTER ROLE isp_app PASSWORD '...';
ALTER ROLE isp_platform PASSWORD '...';
```

Never run the API as the owner role: that role skips the separation between merchants.

## 2. Settings

Copy [.env.example](../.env.example) and fill it in. The ones that matter most:

| Name | Why |
|---|---|
| `MASTER_KEY_B64` | Encrypts customer and router passwords. **Keep a copy somewhere safe: without it they cannot be read again.** |
| `DATABASE_PLATFORM_URL` | Without it sign-up and the console are off |
| `WEB_ORIGIN` | The exact address of the site, with `https://` |
| `COOKIE_DOMAIN` | Shared parent domain when the site and the API have different host names |
| `NODE_ENV=production` | Secure cookies, and refuses device addresses inside the server |
| `TRUST_PROXY` | `cloudflare` or `proxy`. Set it only when that really stands in front, or anyone can fake their address |
| `PAY_SYSTEM_SECRET` | Same value as in the Pay System server's Settings. Without it automatic Send Money recharge is off |
| `ADMIN_IP_ALLOW` | Optional: only these addresses may open the console |
| `TUNNEL_ORIGIN` | Optional: a separate host for customers' router pages |

## 3. First super admin

```powershell
pnpm --filter "./packages/*" build
```

Set `DATABASE_ADMIN_URL`, `SUPER_ADMIN_EMAIL` and `SUPER_ADMIN_PASSWORD` (12 characters or more) in the environment, then:

```powershell
pnpm --filter @isp/db platform-admin
```

Sign in at `/admin/login/`. In *Settings and system* put in your own bKash and Nagad numbers and support phone: merchants pay
to these.

## 4. Web build

`NEXT_PUBLIC_API_URL` is fixed at build time:

```powershell
$env:NEXT_PUBLIC_API_URL="https://api.example.com"; pnpm --filter @isp/web build
```

## 5. Before the first real merchant

- [ ] Terms and privacy pages read by a lawyer
- [ ] HTTPS on the site and the API
- [ ] Nightly database backup, kept on another machine, and one restore tried out
- [ ] API and worker restart by themselves after a crash
- [ ] Email service set, and a reset email received
- [ ] SMS service set, and a real SMS received
- [ ] One real MikroTik and one real OLT of each brand connected and compared with the device's own screen
- [ ] One full cycle by hand: sign up, pay, approve, add a customer, collect a bill

# AutoNovaQ ISP: walkthrough

Four kinds of people use the product. Each has their own way in.

| Who | Opens | Can do |
|---|---|---|
| Visitor | `/` | Read about the product, see prices, open an account |
| Merchant (an ISP) and its staff and resellers | `/login/` | Run the ISP |
| The ISP's customer | `/portal-expire/` | See the bill, pay, open a ticket |
| Super admin (AutoNovaQ) | `/admin/login/` | Control and watch every merchant |

## Try it on your computer

```powershell
pnpm install
```

```powershell
pnpm demo
```

This needs no Docker and no setup. It starts its own database in `.demo/`, fills it with sample data, and opens on
<http://localhost:3000>. The sign-ins are listed at the top of [packages/db/scripts/demo.ts](../packages/db/scripts/demo.ts).
Delete `.demo/` to start again. The demo routers and OLTs use reserved addresses, so they always show as down.

## 1. Public site and sign-up

- **`/`, `/features/`, `/pricing/`**: Bangla and English, light and dark. The price slider uses the same prices the server charges.
- **`/signup/`**: ISP name, owner, mobile, email, password. The account opens at once on a 30-day trial for up to 500 customers. One account per email and per mobile number.
- **`/forgot-password/`**: sends a reset link by email once a mail service is set up. Until then it creates a notice in the console, and a super admin can hand out the link.

### Plans

| Plan | Price per month | Customers | Notes |
|---|---|---|---|
| Free | ৳0 | 50 | 2 staff, 1 router |
| Growth | ৳1,500 | 500 | 10 staff, 5 routers, 20 resellers |
| Business | from ৳2,500 | from 1,000 | Price follows the number of customers |
| Enterprise | by agreement | no limit | |

Yearly payment gives 12 months for the price of 10. When a plan ends, everything keeps working for 7 days, with a notice on
every page. After that the merchant drops to the Free limits: **nothing is deleted and no customer line is cut**, but new
customers cannot be added above the limit and locked modules show what plan opens them.

Prices, limits and included modules are data. A super admin changes them in the console, with no new release.

## 2. Super admin console (`/admin/`)

- **Overview**: merchants, monthly recurring money, payments waiting, customers of all merchants, routers and OLTs that are down, background jobs, and a "Needs attention" list.
- **Merchants**: search and filter, create one by hand (you get a link for the owner to set a password).
- **One merchant**:
  - *Plan and permissions*: change the plan or end date, set a custom customer limit, switch single modules on or off for this merchant only.
  - *Staff and resellers*: unlock a sign-in, switch a person off, make a password link.
  - *Customers*, *Activity*, *Sign-ins*: see what the merchant's people and customers are doing.
  - *Our actions*: what the AutoNovaQ team did to this merchant.
  - *Suspend*: signs everybody out at once. Reactivate brings the account back as it was.
  - *Open account*: opens the merchant's own screens, read-only by default. Changing anything needs a reason, and the visit is written in the merchant's own activity log too.
- **Payments**: merchants send a bKash, Nagad or bank TrxID. Approve switches the plan on; reject needs a note. A TrxID works once.
- **Search**: find a merchant, staff member or customer across all ISPs.
- **Announcements**, **Support**, **Plans**, **Team**, **Settings and system**, **Audit log**.

Console roles: *Owner* (everything), *Admin* (everything except the team), *Billing*, *Support*. The server checks the role on every call.

## 3. Merchant panel

| Area | What it does |
|---|---|
| Dashboard | Today's money, active and expired customers, target against collection, alerts, router status. Click a number to open the report behind it |
| Clients | Add (short form or 3 steps), CSV import and export, bulk actions, profile with bill, line, documents, live bandwidth and history |
| Billing | Collect, due, advance, free and VIP lists, VAT report, refunds, reseller due, staff deposits, vouchers and coupons |
| Payments | Money that matched no customer, and TrxIDs that customers sent in |
| MikroTik | RouterOS API over TCP or TLS: package sync, import, bulk push, auto-heal, online users |
| OLT | Reads ONU state, light level, distance and MAC by SNMP; links each ONU to a customer |
| Network | Diagram, map, POP/zone/area, alerts for cut fibre and power, bandwidth, IP log for BTRC |
| Support | Tickets with deadlines, field schedule, call centre |
| Resellers | Reseller, sub-reseller, retailer: own customers, own balance, own permissions |
| Staff | Roles, per-person permissions, branches, payroll, ID card number and photo, a profile page for each person |
| Accounts | Income, expense and net profit by month; your own expense categories; what is in each bank and in hand, from what you write down |
| Inventory | Categories and sub-categories with a ready ISP list, sales report (who bought what), cable metres and goods per customer |
| Assets | Category and condition first, then the asset |
| Store | Products for the customer app and page, and the orders customers place |
| SMS and voice | One customer, or whole POPs, zones and areas; AutoNovaQ's gateway with a wallet, or your own company's gateway |
| Documents | Picture and both sides of the NID: see, upload and download on the customer's profile |
| BTRC report | The 15 columns BTRC asks for, as CSV |
| Trash | Every section has its own trash; `/trash/` shows all of them |
| My plan | Usage, change or renew, extra services, payment history |
| AutoNovaQ support | Write to the AutoNovaQ team |

### OLT brands

VSOL, BDCOM, Corelink and C-DATA each have their own reader, chosen from what the device says about itself. **They were tested
against simulated devices only.** Check one real OLT of each brand before you rely on the numbers. Restarting or switching off an
ONU from the panel stays blocked until a brand has been confirmed on real hardware.

## 4. Customer page (`/portal-expire/`)

- The router can send an expired customer here with their username already filled in.
- Without a password it shows only the name, bill, due and expiry date.
- The customer pays to the ISP's bKash or Nagad number and enters the TrxID. If the payment message has already arrived and the amount fits, the line comes back at once. If not, it waits for the merchant. **A made-up TrxID never turns a line on.**
- With the connection password the customer also sees past payments and can open and answer tickets.
- If the ISP asks to open the customer's router, only the customer can allow it, with their password, and can stop it at any time.

## 5. How it protects people

- **Merchants are separated by the database itself** (row-level security), not only by the program. The console uses a separate, limited database role.
- Five wrong passwords lock a sign-in. Suspending a merchant or switching a person off ends open sessions at once.
- Money is counted in whole paisa. Every money or permission change goes into an append-only activity log that shows if anything was altered.
- Customers' connection passwords are stored encrypted, with a different key for each ISP.
- Router and OLT addresses that point at the server itself are refused.

## 6. Checked, and not checked

Checked: automated tests (`pnpm test`), the production build, every merchant and console page at phone width in a browser, and
a full run of sign-up, plan payment, approval, support visit, staff lockout, suspension and customer payment.

Not checked, because it needs things outside this repository:

- real OLTs, and real MikroTik routers in this round;
- sending email, SMS and voice through a live service, and a real PBX company;
- bKash, Nagad, SSLCommerz, ShurjoPay and aamarPay as automatic payment pages: their keys can be saved, but no payment page is connected yet;
- a real server with a domain and HTTPS;
- how it behaves with many thousands of customers at once.

The Hotspot module (packages, printed vouchers, monthly clients, active users) talks to the MikroTik over the RouterOS API. It was tested against a simulated router, not a real one. There is no RADIUS.

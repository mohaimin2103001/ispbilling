import { generateKey, hashPassword, signWebhook } from "@isp/crypto";
import { createTenantWithOwner, runBilling, tenantTx } from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
const PASS = "owner-passphrase-123";

beforeAll(async () => {
  db = await startTestDb();
  app = createApp({ sql: db.sql, kek: generateKey(), webOrigin: "http://localhost:3000", secureCookies: false });
}, 180_000);
afterAll(async () => {
  await db?.stop();
});

type Json = Record<string, any>;
async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.raw !== undefined) body = opts.raw;
  else if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await app.request(path, { method, headers, ...(body !== undefined ? { body } : {}) });
  const text = await res.text();
  let json: Json = {};
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json };
}

async function setup(slug: string, email: string) {
  const t = await createTenantWithOwner(db.admin, { slug, name: slug, ownerEmail: email, ownerName: "Owner", ownerPassword: PASS });
  const login = await call("POST", "/v1/auth/login", { body: { email, password: PASS } });
  expect(login.status).toBe(200);
  return { ...t, token: login.json.token as string };
}

describe("auth", () => {
  it("rejects wrong password and unknown email identically", async () => {
    await setup("auth-a", "a@auth.test");
    const wrong = await call("POST", "/v1/auth/login", { body: { email: "a@auth.test", password: "nope-nope-nope" } });
    const unknown = await call("POST", "/v1/auth/login", { body: { email: "ghost@auth.test", password: "nope-nope-nope" } });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.json.title).toBe(unknown.json.title);
    const attempts = await db.admin`SELECT ok FROM login_attempts WHERE email IN ('a@auth.test','ghost@auth.test')`;
    expect(attempts.filter((a) => !a.ok).length).toBe(2);
  });

  it("logout invalidates the session", async () => {
    const s = await setup("auth-b", "b@auth.test");
    expect((await call("GET", "/v1/auth/me", { token: s.token })).status).toBe(200);
    expect((await call("POST", "/v1/auth/logout", { token: s.token })).status).toBe(200);
    expect((await call("GET", "/v1/auth/me", { token: s.token })).status).toBe(401);
  });
});

describe("full merchant workflow over HTTP", () => {
  it("package → client → reveal → bill → collect → dashboard, with secrets never leaking", async () => {
    const s = await setup("flow-a", "owner@flow-a.test");
    const pkg = await call("POST", "/v1/merchant/packages", { token: s.token, body: { name: "10 Mbps", priceTaka: 800, realSpeedMbps: 10, displaySpeedMbps: 15, mikrotikProfile: "p10" } });
    expect(pkg.status).toBe(201);

    const created = await call("POST", "/v1/merchant/clients", { token: s.token, body: {
      name: "Rahim Uddin", phone: "01711111111", pppoeUsername: "rahim01", pppoePassword: "S3cretPass!", connectionDate: "2026-11-01", packageId: pkg.json.id, billDay: 10 } });
    expect(created.status).toBe(201);
    expect(created.json.code).toBe("1001");
    const clientId = created.json.id as string;

    const dup = await call("POST", "/v1/merchant/clients", { token: s.token, body: {
      name: "Dup", phone: "01711111112", pppoeUsername: "rahim01", pppoePassword: "S3cretPass!", connectionDate: "2026-11-01", packageId: pkg.json.id, billDay: 10 } });
    expect(dup.status).toBe(409);

    // password is encrypted at rest and never in lists/profile
    const [secret] = await db.admin`SELECT pppoe_password_enc FROM client_secrets WHERE client_id = ${clientId}`;
    expect(Buffer.from(secret!.pppoe_password_enc).toString("utf8")).not.toContain("S3cretPass!");
    const list = await call("GET", "/v1/merchant/clients", { token: s.token });
    expect(JSON.stringify(list.json)).not.toContain("S3cretPass!");
    expect(JSON.stringify((await call("GET", `/v1/merchant/clients/${clientId}`, { token: s.token })).json)).not.toContain("S3cretPass!");

    const reveal = await call("POST", `/v1/merchant/clients/${clientId}/password:reveal`, { token: s.token });
    expect(reveal.json).toMatchObject({ password: "S3cretPass!", hideAfterSeconds: 10 });
    const audited = await db.admin`SELECT 1 FROM activity_log WHERE tenant_id = ${s.tenantId} AND action = 'client.password.revealed'`;
    expect(audited).toHaveLength(1);

    await tenantTx(db.sql, { tenantId: s.tenantId }, (tx) => runBilling(tx, s.tenantId, "2026-12-10"));

    const noKey = await call("POST", "/v1/merchant/billing/collect", { token: s.token, body: { clientId, amountTaka: 800, method: "cash" } });
    expect(noKey.status).toBe(400);
    const pay = () => call("POST", "/v1/merchant/billing/collect", { token: s.token, headers: { "idempotency-key": "flow-a-pay-1" }, body: { clientId, amountTaka: 800, method: "cash" } });
    const p1 = await pay();
    const p2 = await pay();
    expect(p1.status).toBe(201);
    expect(p2.json).toEqual(p1.json);
    expect(p1.json).toMatchObject({ allocated: 80000, duePaisa: 0 });
    expect((await call("POST", "/v1/merchant/billing/collect", { token: s.token, headers: { "idempotency-key": "flow-a-pay-2" }, body: { clientId, amountTaka: 800, method: "bkash" } })).status).toBe(400); // trxId required

    const dash = await call("GET", "/v1/merchant/billing/dashboard", { token: s.token });
    expect(dash.json).toMatchObject({ totalClients: 1, activeClients: 1, totalDuePaisa: 0 });
    expect(dash.json.todayCollectionPaisa).toBe(80000);
    expect(dash.json.last7Days).toHaveLength(7);

    const verify = await call("GET", "/v1/merchant/activity/verify", { token: s.token });
    expect(verify.json).toMatchObject({ ok: true });
    expect(verify.json.entries).toBeGreaterThanOrEqual(4);
  });

  it("trash: delete → list → financial history blocks purge → restore", async () => {
    const s = await setup("flow-b", "owner@flow-b.test");
    const pkg = await call("POST", "/v1/merchant/packages", { token: s.token, body: { name: "5", priceTaka: 500, realSpeedMbps: 5, mikrotikProfile: "p5" } });
    const c = await call("POST", "/v1/merchant/clients", { token: s.token, body: { name: "T", phone: "01722222222", pppoeUsername: "trashme", pppoePassword: "abcdef12", connectionDate: "2026-11-01", packageId: pkg.json.id, billDay: 5 } });
    const id = c.json.id as string;
    await tenantTx(db.sql, { tenantId: s.tenantId }, (tx) => runBilling(tx, s.tenantId, "2026-12-05"));

    expect((await call("DELETE", `/v1/merchant/clients/${id}`, { token: s.token })).status).toBe(200);
    expect((await call("GET", `/v1/merchant/clients/${id}`, { token: s.token })).status).toBe(404);
    expect((await call("GET", "/v1/merchant/trash/clients", { token: s.token })).json.items).toHaveLength(1);
    expect((await call("DELETE", `/v1/merchant/trash/clients/${id}`, { token: s.token })).status).toBe(409);
    expect((await call("POST", `/v1/merchant/trash/clients/${id}/restore`, { token: s.token })).status).toBe(200);
    expect((await call("GET", `/v1/merchant/clients/${id}`, { token: s.token })).status).toBe(200);
  });
});

describe("tenant isolation and permissions over HTTP", () => {
  it("another tenant cannot read, collect from or trash someone else's client", async () => {
    const a = await setup("iso-a", "owner@iso-a.test");
    const b = await setup("iso-b", "owner@iso-b.test");
    const pkg = await call("POST", "/v1/merchant/packages", { token: a.token, body: { name: "p", priceTaka: 500, realSpeedMbps: 5, mikrotikProfile: "p" } });
    const c = await call("POST", "/v1/merchant/clients", { token: a.token, body: { name: "Victim", phone: "01733333333", pppoeUsername: "victim", pppoePassword: "abcdef12", connectionDate: "2026-11-01", packageId: pkg.json.id, billDay: 1 } });
    const id = c.json.id as string;
    expect((await call("GET", `/v1/merchant/clients/${id}`, { token: b.token })).status).toBe(404);
    expect((await call("POST", `/v1/merchant/clients/${id}/password:reveal`, { token: b.token })).status).toBe(404);
    expect((await call("DELETE", `/v1/merchant/clients/${id}`, { token: b.token })).status).toBe(404);
    const col = await call("POST", "/v1/merchant/billing/collect", { token: b.token, headers: { "idempotency-key": "iso-attack-1" }, body: { clientId: id, amountTaka: 1, method: "cash" } });
    expect(col.status).toBeGreaterThanOrEqual(400);
    expect((await call("GET", "/v1/merchant/clients", { token: b.token })).json.items).toHaveLength(0);
  });

  it("a collector can collect but cannot create clients or reveal passwords", async () => {
    const s = await setup("perm-a", "owner@perm-a.test");
    await db.admin`INSERT INTO users (tenant_id, email, name, role, password_hash) VALUES (${s.tenantId}, 'col@perm-a.test', 'Col', 'collector', ${await hashPassword("collector-pass-1")})`;
    const login = await call("POST", "/v1/auth/login", { body: { email: "col@perm-a.test", password: "collector-pass-1" } });
    const t = login.json.token as string;
    expect((await call("POST", "/v1/merchant/clients", { token: t, body: {} })).status).toBe(403);
    expect((await call("POST", "/v1/merchant/clients/00000000-0000-0000-0000-000000000000/password:reveal", { token: t })).status).toBe(403);
    expect((await call("GET", "/v1/merchant/activity", { token: t })).status).toBe(403);
    // List Access: a collector has no clients.list, so listing needs a search term
    expect((await call("GET", "/v1/merchant/clients", { token: t })).status).toBe(403);
    expect((await call("GET", "/v1/merchant/clients?q=ab", { token: t })).status).toBe(403);
    expect((await call("GET", "/v1/merchant/clients?q=abcd", { token: t })).status).toBe(200);
  });
});

describe("send-money webhook", () => {
  it("verifies HMAC signatures, matches a payment, ignores replays, and lists unmatched", async () => {
    const s = await setup("hook-a", "owner@hook-a.test");
    const pkg = await call("POST", "/v1/merchant/packages", { token: s.token, body: { name: "p", priceTaka: 800, realSpeedMbps: 5, mikrotikProfile: "p" } });
    const c = await call("POST", "/v1/merchant/clients", { token: s.token, body: { name: "H", phone: "01744444444", pppoeUsername: "hook01", pppoePassword: "abcdef12", connectionDate: "2026-11-01", packageId: pkg.json.id, billDay: 10 } });
    await tenantTx(db.sql, { tenantId: s.tenantId }, (tx) => runBilling(tx, s.tenantId, "2026-12-10"));

    const sec = await call("POST", "/v1/merchant/payments/webhook-secret", { token: s.token });
    expect(sec.status).toBe(201);
    const secret = sec.json.secret as string;
    const [stored] = await db.admin`SELECT secret_enc FROM webhook_secrets WHERE tenant_id = ${s.tenantId}`;
    expect(Buffer.from(stored!.secret_enc).toString("utf8")).not.toContain(secret);

    const send = (payload: object, opts: { secret?: string; ts?: number; sig?: string } = {}) => {
      const raw = JSON.stringify(payload);
      const ts = opts.ts ?? Math.floor(Date.now() / 1000);
      return call("POST", "/v1/hooks/send-money/hook-a", { raw, headers: { "content-type": "application/json", "x-timestamp": String(ts), "x-signature": opts.sig ?? signWebhook(opts.secret ?? secret, ts, raw) } });
    };
    const good = { provider: "bkash", trxId: "HOOK-TRX-1", reference: "hook01", amountTaka: 800 };

    expect((await send(good, { secret: "wrong" })).status).toBe(401);
    expect((await send(good, { ts: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(401);
    expect((await call("POST", "/v1/hooks/send-money/no-such-isp", { raw: "{}", headers: { "x-timestamp": "1", "x-signature": "00" } })).status).toBe(401);

    const ok = await send(good);
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ status: "matched", by: "username", clientId: c.json.id });
    expect((await send(good)).json).toEqual({ status: "duplicate" });

    const orphan = await send({ provider: "nagad", trxId: "HOOK-TRX-2", amountTaka: 123 });
    expect(orphan.json.status).toBe("unmatched");
    const un = await call("GET", "/v1/merchant/payments/unmatched", { token: s.token });
    expect(un.json.items).toHaveLength(1);

    const assign = await call("POST", `/v1/merchant/payments/unmatched/${un.json.items[0].id}/assign`, { token: s.token, body: { clientId: c.json.id } });
    expect(assign.status).toBe(200);
    expect((await call("GET", "/v1/merchant/payments/unmatched", { token: s.token })).json.items).toHaveLength(0);
    expect((await call("GET", "/v1/merchant/activity/verify", { token: s.token })).json).toMatchObject({ ok: true });
  });
});

describe("employees and delegation", () => {
  it("a manager cannot grant what they lack or non-delegable permissions; deactivation logs the user out", async () => {
    const s = await setup("emp-a", "owner@emp-a.test");
    const mk = (token: string, body: object) => call("POST", "/v1/merchant/employees", { token, body });

    const mgr = await mk(s.token, { email: "mgr@emp-a.test", name: "Mgr", role: "manager", password: "manager-pass-123" });
    expect(mgr.status).toBe(201);
    const mgrToken = (await call("POST", "/v1/auth/login", { body: { email: "mgr@emp-a.test", password: "manager-pass-123" } })).json.token as string;

    const ok = await mk(mgrToken, { email: "col@emp-a.test", name: "Col", role: "collector", password: "collector-pass-123" });
    expect(ok.status).toBe(201);
    expect((await mk(mgrToken, { email: "x@emp-a.test", name: "X", role: "collector", permissions: ["settings.manage"], password: "collector-pass-123" })).status).toBe(403);
    expect((await mk(mgrToken, { email: "y@emp-a.test", name: "Y", role: "collector", permissions: ["backup.restore"], password: "collector-pass-123" })).status).toBe(403);
    expect((await mk(mgrToken, { email: "z@emp-a.test", name: "Z", role: "merchant", password: "collector-pass-123" })).status).toBe(400); // owner role is not assignable
    expect((await mk(s.token, { email: "col@emp-a.test", name: "Dup", role: "collector", password: "collector-pass-123" })).status).toBe(409);
    expect((await mk(s.token, { email: "weak@emp-a.test", name: "W", role: "collector", password: "short" })).status).toBe(400);

    const colToken = (await call("POST", "/v1/auth/login", { body: { email: "col@emp-a.test", password: "collector-pass-123" } })).json.token as string;
    expect((await call("GET", "/v1/merchant/employees", { token: colToken })).status).toBe(403);
    expect((await call("POST", `/v1/merchant/employees/${ok.json.id}/deactivate`, { token: s.token })).status).toBe(200);
    expect((await call("GET", "/v1/auth/me", { token: colToken })).status).toBe(401); // session gone
    expect((await call("POST", "/v1/auth/login", { body: { email: "col@emp-a.test", password: "collector-pass-123" } })).status).toBe(401);
    expect((await call("POST", `/v1/merchant/employees/${s.ownerId}/deactivate`, { token: s.token })).status).toBe(422); // cannot lock yourself out
  });
});

describe("inventory, accounts and SMS over HTTP", () => {
  it("stock ledger via API refuses overselling and reports profit", async () => {
    const s = await setup("ops-a", "owner@ops-a.test");
    const type = await call("POST", "/v1/merchant/inventory/types", { token: s.token, body: { name: "ONU", unit: "pcs", lowStockAt: 2 } });
    expect(type.status).toBe(201);
    const id = type.json.id as string;
    expect((await call("POST", "/v1/merchant/inventory/types", { token: s.token, body: { name: "ONU", unit: "pcs" } })).status).toBe(409);
    expect((await call("POST", "/v1/merchant/inventory/types", { token: s.token, body: { name: "VSOL", unit: "pcs", parentId: id } })).status).toBe(201);

    expect((await call("POST", "/v1/merchant/inventory/move", { token: s.token, body: { itemTypeId: id, qty: 5, reason: "purchase", unitCostTaka: 1000 } })).json.balance).toBe(5);
    const over = await call("POST", "/v1/merchant/inventory/move", { token: s.token, body: { itemTypeId: id, qty: 9, reason: "issue" } });
    expect(over.status).toBe(422);
    expect((await call("POST", "/v1/merchant/inventory/move", { token: s.token, body: { itemTypeId: id, qty: 2, reason: "sell", sellPriceTaka: 1500 } })).json.balance).toBe(3);
    const profit = await call("GET", "/v1/merchant/inventory/profit", { token: s.token });
    expect(profit.json.items[0]).toMatchObject({ profitPaisa: "100000" });
    const stock = await call("GET", "/v1/merchant/inventory/stock", { token: s.token });
    expect(stock.json.items.map((i: Json) => i.name)).toEqual(["ONU", "VSOL"]);
  });

  it("expenses roll up per month and net against collections", async () => {
    const s = await setup("ops-b", "owner@ops-b.test");
    const cat = await call("POST", "/v1/merchant/accounts/categories", { token: s.token, body: { name: "Rent" } });
    const add = (amountTaka: number, spentOn: string) => call("POST", "/v1/merchant/accounts/expenses", { token: s.token, body: { categoryId: cat.json.id, amountTaka, spentOn } });
    expect((await add(5000, "2026-11-10")).status).toBe(201);
    expect((await add(3000, "2026-12-02")).status).toBe(201);
    expect((await add(-5, "2026-12-02")).status).toBe(400);
    expect((await call("GET", "/v1/merchant/accounts/expenses?month=2026-11", { token: s.token })).json).toMatchObject({ totalPaisa: 500000 });
    expect((await call("GET", "/v1/merchant/accounts/expenses?month=2026-12", { token: s.token })).json).toMatchObject({ totalPaisa: 300000 });
    expect((await call("GET", "/v1/merchant/accounts/expenses?month=bad", { token: s.token })).status).toBe(400);
    expect((await call("GET", "/v1/merchant/accounts/summary?month=2027-02", { token: s.token })).json).toMatchObject({ incomePaisa: 0, expensePaisa: 0, netPaisa: 0 });
  });

  it("SMS: wallet-gated sends with exact Bangla segment cost and templates", async () => {
    const s = await setup("ops-c", "owner@ops-c.test");
    expect((await call("POST", "/v1/merchant/sms/send", { token: s.token, body: { to: "01712345678", body: "hello" } })).status).toBe(422); // no credit yet
    await db.admin`INSERT INTO platform_message_gateways (channel, name, config_enc) VALUES ('sms', 'Test', '\\x00')`;
    await db.admin`INSERT INTO sms_wallets (tenant_id, balance_paisa) VALUES (${s.tenantId}, 500)`;
    const r = await call("POST", "/v1/merchant/sms/send", { token: s.token, body: { to: "+8801712345678", body: "আপনার বিল বাকি" } });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ encoding: "UCS-2", segments: 1, costPaisa: 40, balancePaisa: 460 });
    expect((await call("POST", "/v1/merchant/sms/send", { token: s.token, body: { to: "999", body: "x" } })).status).toBe(422);
    expect((await call("GET", "/v1/merchant/sms/wallet", { token: s.token })).json).toEqual({ balancePaisa: 460, ratePaisa: 40 });

    expect((await call("PUT", "/v1/merchant/sms/templates/bad key!", { token: s.token, body: { body: "x" } })).status).toBe(400);
    expect((await call("PUT", "/v1/merchant/sms/templates/bill_reminder", { token: s.token, body: { body: "{name}, বিল {due} টাকা" } })).status).toBe(200);
    const pkg = await call("POST", "/v1/merchant/packages", { token: s.token, body: { name: "p", priceTaka: 800, realSpeedMbps: 5, mikrotikProfile: "p" } });
    const c = await call("POST", "/v1/merchant/clients", { token: s.token, body: { name: "রহিম", phone: "01712345678", pppoeUsername: "sms01", pppoePassword: "abcdef12", connectionDate: "2026-11-01", packageId: pkg.json.id, billDay: 10 } });
    const t = await call("POST", "/v1/merchant/sms/send-template", { token: s.token, body: { key: "bill_reminder", clientId: c.json.id, vars: { due: 800 } } });
    expect(t.status).toBe(201);
    const msgs = await call("GET", "/v1/merchant/sms/messages", { token: s.token });
    expect(msgs.json.items[0].body).toBe("রহিম, বিল 800 টাকা");
  });
});

describe("tickets over HTTP", () => {
  it("enforces mandatory SLA, close comment, and reports SLA state", async () => {
    const s = await setup("tkt-a", "owner@tkt-a.test");
    const pkg = await call("POST", "/v1/merchant/packages", { token: s.token, body: { name: "p", priceTaka: 800, realSpeedMbps: 5, mikrotikProfile: "p" } });
    const c = await call("POST", "/v1/merchant/clients", { token: s.token, body: { name: "K", phone: "01755555555", pppoeUsername: "tkt01", pppoePassword: "abcdef12", connectionDate: "2026-11-01", packageId: pkg.json.id, billDay: 10 } });

    expect((await call("POST", "/v1/merchant/tickets/topics", { token: s.token, body: { name: "No SLA" } })).status).toBe(400);
    const topics = await call("GET", "/v1/merchant/tickets/topics", { token: s.token });
    expect(topics.json.items.map((t: Json) => t.name)).toContain("Fiber");
    const fiber = topics.json.items.find((t: Json) => t.name === "Fiber");
    expect(fiber.slaHours).toBe(4);

    const t = await call("POST", "/v1/merchant/tickets", { token: s.token, body: { clientId: c.json.id, topicId: fiber.id, subject: "Link is down", body: "since morning" } });
    expect(t.status).toBe(201);
    expect(t.json.ticketNo).toBe("T-00001");
    const id = t.json.id as string;

    await call("POST", `/v1/merchant/tickets/${id}/messages`, { token: s.token, body: { kind: "internal", body: "check OLT port" } });
    const detail = await call("GET", `/v1/merchant/tickets/${id}`, { token: s.token });
    expect(detail.json.messages.map((m: Json) => m.kind)).toEqual(["reply", "internal"]);

    const list = await call("GET", "/v1/merchant/tickets?status=open", { token: s.token });
    expect(list.json.items[0].sla.state).toBe("ok");

    expect((await call("POST", `/v1/merchant/tickets/${id}/status`, { token: s.token, body: { status: "closed" } })).status).toBe(422);
    expect((await call("POST", `/v1/merchant/tickets/${id}/status`, { token: s.token, body: { status: "closed", comment: "Replaced drop cable" } })).status).toBe(200);
    expect((await call("POST", `/v1/merchant/tickets/${id}/messages`, { token: s.token, body: { body: "late reply" } })).status).toBe(422);
  });

  it("4.4: assign-field deducts taken fiber, returns old fiber on shifting, and updates client fiberMetersUsed", async () => {
    const s = await setup("tkt-fiber", "owner@tkt-fiber.test");
    const me = await call("GET", "/v1/auth/me", { token: s.token });
    const techId = (me.json.id ?? me.json.userId ?? me.json.user?.id) as string;

    const fiberType = await call("POST", "/v1/merchant/inventory/types", {
      token: s.token,
      body: { name: "Drop Fiber 1Core", unit: "meter", categoryKind: "fiber", lowStockAt: 50 },
    });
    expect(fiberType.status).toBe(201);
    const pur = await call("POST", "/v1/merchant/inventory/move", {
      token: s.token,
      body: { itemTypeId: fiberType.json.id, qty: 500, reason: "purchase", unitCostTaka: 10 },
    });
    expect(pur.status).toBe(201);

    const pkg = await call("POST", "/v1/merchant/packages", {
      token: s.token,
      body: { name: "p", priceTaka: 800, realSpeedMbps: 10, mikrotikProfile: "p" },
    });
    const cl = await call("POST", "/v1/merchant/clients/full", {
      token: s.token,
      body: {
        name: "Shifting Client",
        phone: "01766666666",
        pppoeUsername: "shift01",
        pppoePassword: "abcdef12",
        packageId: pkg.json.id,
        billingSystem: "fixed_date",
        billDay: 10,
        expireDate: "2027-02-10", connectionDate: "2026-11-01",
        fiberMetersUsed: 70,
      },
    });
    expect(cl.status).toBe(201);
    const stock1 = await call("GET", "/v1/merchant/inventory/stock", { token: s.token });
    expect(Number(stock1.json.items.find((i: Json) => i.id === fiberType.json.id).balance)).toBe(430);

    const topics = await call("GET", "/v1/merchant/tickets/topics", { token: s.token });
    const fiber = topics.json.items.find((t: Json) => t.name === "Fiber") ?? topics.json.items[0];
    const t = await call("POST", "/v1/merchant/tickets", {
      token: s.token,
      body: { clientId: cl.json.id, topicId: fiber.id, subject: "House shifting fiber", body: "Shifting line" },
    });
    expect(t.status).toBe(201);

    const assign = await call("POST", `/v1/merchant/tickets/${t.json.id}/assign-field`, {
      token: s.token,
      body: {
        technicianId: techId,
        scheduledDate: "2026-12-20",
        slotStart: "10:00",
        slotEnd: "12:00",
        jobKind: "shifting",
        fiberMetersTaken: 100,
        fiberMetersReturned: 70,
      },
    });
    expect(assign.status).toBe(201);
    expect(assign.json.stockBefore).toBe(430);
    expect(assign.json.stockAfter).toBe(400); // 430 + 70 returned - 100 taken

    const prof1 = await call("GET", `/v1/merchant/clients/${cl.json.id}/profile`, { token: s.token });
    expect(Number(prof1.json.client.fiberMetersUsed)).toBe(100);

    // Unused 20m returned on job completion -> stock 400 + 20 = 420, client profile 80m
    const comp = await call("PATCH", `/v1/merchant/schedules/${assign.json.scheduleId}/status`, {
      token: s.token,
      body: { status: "completed", fiberMetersReturned: 90 }, // +20m more returned vs initial 70m
    });
    expect(comp.status).toBe(200);
    const stock2 = await call("GET", "/v1/merchant/inventory/stock", { token: s.token });
    expect(Number(stock2.json.items.find((i: Json) => i.id === fiberType.json.id).balance)).toBe(420);
    const prof2 = await call("GET", `/v1/merchant/clients/${cl.json.id}/profile`, { token: s.token });
    expect(Number(prof2.json.client.fiberMetersUsed)).toBe(80);
  });
});

import { generateKey, signWebhook } from "@isp/crypto";
import { blockLocalDeviceHosts, createTenantWithOwner, isBlockedAddress, RouterOsClient, seedDemoMerchant, snmpGetSystemInfo } from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";
import { createApp } from "../src/app.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let token = "";
let secret = "";
let tenantId = "";
const SENDER = "01712345678";

beforeAll(async () => {
  db = await startTestDb();
  const kek = generateKey();
  await seedDemoMerchant(db.admin, kek, { slug: "portal-test", email: "owner@portal.test", password: "Password!2026" });
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  token = (await req("POST", "/v1/auth/login", { body: { email: "owner@portal.test", password: "Password!2026" } })).json.token;
  secret = (await req("POST", "/v1/merchant/payments/webhook-secret", { token })).json.secret;
  tenantId = (await db.admin<{ id: string }[]>`SELECT id FROM tenants WHERE slug = 'portal-test'`)[0]!.id;
});
afterAll(() => db.stop());

async function req(method: string, path: string, o: { body?: unknown; token?: string; headers?: Record<string, string> } = {}) {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}
const pay = (body: Record<string, unknown>) => req("POST", "/v1/public/expire-pay", { body: { pppoe: "user_expired", method: "bkash", senderNumber: SENDER, amountTaka: 800, ...body } });
async function money(trxId: string, amountTaka: number) {
  const raw = JSON.stringify({ provider: "bkash", trxId, senderMsisdn: SENDER, amountTaka });
  const ts = Math.floor(Date.now() / 1000);
  const r = await app.request("/v1/hooks/send-money/portal-test", {
    method: "POST", body: raw, headers: { "content-type": "application/json", "x-timestamp": String(ts), "x-signature": signWebhook(secret, ts, raw) },
  });
  return { status: r.status, json: (await r.json()) as any };
}
const client = async (u: string) => (await db.admin<{ id: string; status: string; expires: string; price: string }[]>`
  SELECT c.id, c.status, c.expires_on::text AS expires, p.price_paisa AS price FROM clients c JOIN packages p ON p.id = c.package_id WHERE c.pppoe_username = ${u}`)[0]!;
const payments = async () => Number((await db.admin`SELECT count(*) AS n FROM payments WHERE tenant_id = ${tenantId}`)[0]!.n);

describe("customer portal payments", () => {
  let user = "";
  beforeAll(async () => {
    const [c] = await db.admin<{ u: string }[]>`SELECT pppoe_username AS u FROM clients WHERE tenant_id = ${tenantId} AND status = 'expired' AND deleted_at IS NULL LIMIT 1`;
    user = c!.u;
  });

  it("an invented TrxID never recharges a line", async () => {
    const [before, n] = [await client(user), await payments()];
    const r = await pay({ pppoe: user, trxId: "FAKE000001" });
    expect(r.status, r.text).toBe(202);
    expect(r.json).toMatchObject({ status: "pending", snapshot: { pendingClaims: 1 } });
    expect(await client(user)).toEqual(before);
    expect(await payments()).toBe(n);
    for (const bad of [{ trxId: undefined }, { trxId: "x" }, { senderNumber: undefined }, { amountTaka: -5 }, { amountTaka: 0 }]) {
      expect((await pay({ pppoe: user, trxId: "FAKE000002", ...bad })).status).toBe(400);
    }
  });

  it("is settled by the real money, with the real amount, once", async () => {
    const c = await client(user);
    const taka = Number(c.price) / 100;
    const n = await payments();
    expect((await pay({ pppoe: user, trxId: "real000001", amountTaka: 99_999 })).status).toBe(202);
    const hook = await money("REAL000001", taka);
    expect(hook.status).toBe(200);
    expect(await payments()).toBe(n + 1);
    const [p] = await db.admin`SELECT amount_paisa::int AS a FROM payments WHERE trx_id = 'REAL000001'`;
    expect(p!.a).toBe(taka * 100);
    expect((await client(user)).status).toBe("active");
    await money("REAL000001", taka);
    expect(await payments()).toBe(n + 1);
    expect((await pay({ pppoe: user, trxId: "REAL000001" })).status).toBe(409);
  });

  it("staff approve with the amount that arrived, or reject with a reason", async () => {
    const list = await req("GET", "/v1/merchant/payments/portal-claims", { token });
    const claim = list.json.items.find((x: any) => x.trxId === "FAKE000001");
    expect(claim).toBeTruthy();
    expect((await req("POST", `/v1/merchant/payments/portal-claims/${claim.id}/reject`, { token, body: { note: "Not in statement" } })).status).toBe(200);
    expect((await req("POST", `/v1/merchant/payments/portal-claims/${claim.id}/approve`, { token, body: { amountTaka: 800 } })).status).toBe(409);
    // Rejected by mistake: the customer can send it again.
    expect((await pay({ pppoe: user, trxId: "FAKE000001" })).status).toBe(202);
  });

  it("limits waiting claims", async () => {
    const codes = [];
    for (const i of [1, 2, 3, 4]) codes.push((await pay({ pppoe: user, trxId: `MANY00000${i}` })).status);
    expect(codes).toContain(429);
  });

  it("shows tickets and history only with the connection password", async () => {
    expect((await req("GET", "/v1/public/portal-account")).status).toBe(401);
    expect((await req("GET", "/v1/public/portal-account", { headers: { "x-portal-token": "a.b.9999999999999.c" } })).status).toBe(401);
    const look = await req("GET", "/v1/public/expire-lookup?pppoe=user_active");
    expect(look.status).toBe(200);
    expect(look.text).not.toMatch(/tenantId|clientId|password|tickets/i);
    const login = (password: string) => req("POST", "/v1/public/portal-login", { body: { pppoe: "user_active", password } });
    const ok = await login("pass1234");
    expect(ok.status, ok.text).toBe(200);
    const h = { "x-portal-token": ok.json.token };
    const acc = await req("GET", "/v1/public/portal-account", { headers: h });
    expect(acc.status).toBe(200);
    const t = await req("POST", "/v1/public/portal-tickets", { headers: h, body: { topicId: acc.json.topics[0].id, subject: "No internet" } });
    expect(t.status, t.text).toBe(201);
    // Another customer's ticket stays out of reach.
    const [alien] = await db.admin<{ id: string }[]>`SELECT id FROM tickets WHERE client_id IS DISTINCT FROM ${(await client("user_active")).id} LIMIT 1`;
    if (alien) expect((await req("POST", `/v1/public/portal-tickets/${alien.id}/reply`, { headers: h, body: { body: "hi" } })).status).toBe(404);
    for (let i = 0; i < 5; i++) expect((await login("wrong")).status).toBe(403);
    expect((await login("pass1234")).status).toBe(429);
  });

  it("asks for the ISP's own link when two ISPs share a username", async () => {
    const b = await createTenantWithOwner(db.admin, { slug: "other-isp", name: "Other", ownerEmail: "o@other.test", ownerName: "O", ownerPassword: "Password!2026" });
    const [p] = await db.admin<{ id: string }[]>`
      INSERT INTO packages (tenant_id, name, price_paisa, real_speed_mbps, display_speed_mbps, mikrotik_profile) VALUES (${b.tenantId}, 'p', 50000, 5, 5, 'p5') RETURNING id`;
    await db.admin`INSERT INTO clients (tenant_id, code, name, phone, pppoe_username, package_id, bill_day) VALUES (${b.tenantId}, 'C1', 'X', '+8801700000000', 'user_active', ${p!.id}, 1)`;
    expect((await req("GET", "/v1/public/expire-lookup?pppoe=user_active")).status).toBe(409);
    expect((await req("GET", "/v1/public/expire-lookup?pppoe=user_active&slug=other-isp")).json.slug).toBe("other-isp");
  });
});

describe("device addresses on a shared server", () => {
  it("never lead back into the server", async () => {
    for (const ip of ["127.0.0.1", "169.254.169.254", "0.0.0.0", "::1", "::ffff:127.0.0.1", "fe80::1", "224.0.0.1"]) expect(isBlockedAddress(ip), ip).toBe(true);
    for (const ip of ["10.0.0.1", "192.168.88.1", "103.4.5.6", "2001:db8::1"]) expect(isBlockedAddress(ip), ip).toBe(false);
    blockLocalDeviceHosts(true);
    try {
      const o = { port: 5432, username: "a", password: "b", timeoutMs: 2000 };
      await expect(new RouterOsClient().connect({ ...o, host: "127.0.0.1" })).rejects.toThrow(/not a device address/);
      await expect(new RouterOsClient().connect({ ...o, host: "localhost" })).rejects.toThrow(/not a device address/);
      expect(await snmpGetSystemInfo({ host: "127.0.0.1", timeoutMs: 500 })).toMatchObject({ ok: false, detail: expect.stringMatching(/not a device/) });
    } finally {
      blockLocalDeviceHosts(false);
    }
  });
});

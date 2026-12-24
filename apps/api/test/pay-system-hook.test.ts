import { generateKey, signWebhook } from "@isp/crypto";
import { seedDemoMerchant } from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

const SECRET = "a-shared-secret-of-at-least-32-characters";
let db: TestDb;
let app: ReturnType<typeof createApp>;
let seed: Awaited<ReturnType<typeof seedDemoMerchant>>;
let bill: number; // paisa

async function post(body: object, o: { secret?: string; ts?: number } = {}) {
  const raw = JSON.stringify(body);
  const ts = o.ts ?? Math.floor(Date.now() / 1000);
  const res = await app.request("/v1/hooks/pay-system/v1", {
    method: "POST",
    headers: { "content-type": "application/json", "x-timestamp": String(ts), "x-signature": signWebhook(o.secret ?? SECRET, ts, raw) },
    body: raw,
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}
const payment = (trxId: string, amountPaisa: number, extra: object = {}) => ({
  type: "payment", slug: "hook-net", provider: "bkash", accountNumber: "01711000077", senderId: "bKash", trxId, amountPaisa,
  balanceAfterPaisa: 999, paymentDate: new Date().toISOString().slice(0, 10), ...extra,
});

beforeAll(async () => {
  db = await startTestDb();
  const kek = generateKey();
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false, paySystemSecret: SECRET });
  seed = await seedDemoMerchant(db.admin, kek, { slug: "hook-net", email: "owner@hook-net.test", password: "DemoMerchant!2026" });
  const [b] = await db.admin`
    SELECT p.price_paisa - c.discount_paisa AS bill FROM clients c JOIN packages p ON p.id = c.package_id WHERE c.id = ${seed.clientIds.expired}`;
  bill = Number(b!.bill);
}, 180_000);
afterAll(async () => {
  await db?.stop();
});

describe("Pay System hook v1", () => {
  it("refuses a wrong secret, an old request, an unknown merchant, and is off without a secret", async () => {
    expect((await post(payment("T-AUTH01", bill), { secret: "x".repeat(40) })).status).toBe(401);
    expect((await post(payment("T-AUTH01", bill), { ts: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(401);
    expect((await post({ ...payment("T-AUTH01", bill), slug: "nobody" })).status).toBe(404);
    const off = createApp({ sql: db.sql, kek: generateKey(), webOrigin: "http://localhost:3000", secureCookies: false });
    expect((await off.request("/v1/hooks/pay-system/v1", { method: "POST", body: "{}" })).status).toBe(503);
  });

  it("tells the name behind a username", async () => {
    expect((await post({ type: "ping" })).json).toEqual({ ok: true });
    expect((await post({ type: "ping", slug: "HOOK-NET" })).json).toMatchObject({ ok: true, name: expect.any(String) });
  });

  it("recharges an expired line once, although billing never saw the wallet's balance", async () => {
    const first = await post(payment("T-PAY001", bill, { reference: "user_expired" }));
    expect(first).toMatchObject({ status: 200, json: { status: "matched", client: expect.any(String), reasonKey: null } });
    const [c] = await db.admin`SELECT status FROM clients WHERE id = ${seed.clientIds.expired}`;
    expect(c!.status).toBe("active");
    expect((await db.admin`SELECT 1 FROM outbox WHERE topic = 'net.enable' AND tenant_id = ${seed.tenantId}`).length).toBe(1);
    expect((await post(payment("T-PAY001", bill, { reference: "user_expired" }))).json).toMatchObject({ status: "duplicate", original: "matched", client: first.json.client });
    expect((await db.admin`SELECT 1 FROM payments WHERE trx_id = 'T-PAY001'`).length).toBe(1);
  });

  it("puts the rest in Unmatched with the reason, and says the same on a repeat", async () => {
    expect((await post(payment("T-BIG001", 5_000_000, { reference: "user_active" }))).json).toMatchObject({ status: "unmatched", reasonKey: "amount_over_3x_bill" });
    expect((await post(payment("T-BIG001", 5_000_000, { reference: "user_active" }))).json).toMatchObject({ status: "duplicate", original: "unmatched", reasonKey: "amount_over_3x_bill" });
    expect((await post(payment("T-NOREF1", bill))).json).toMatchObject({ status: "unmatched", reasonKey: "no_reference" });
  });

  it("accepts Nagad and Rocket", async () => {
    expect((await post(payment("T-NAGAD1", bill, { provider: "nagad", senderId: "NAGAD", reference: "user_active" }))).json.status).toBe("matched");
    expect((await post(payment("T-ROCKT1", bill, { provider: "rocket", senderId: "16216", reference: "user_active" }))).json.status).toBe("matched");
  });

  it("obeys the merchant's Pay System switch", async () => {
    await db.admin`UPDATE tenants SET pay_system_access_enabled = false WHERE id = ${seed.tenantId}`;
    expect((await post(payment("T-OFF001", bill, { reference: "user_active" }))).status).toBe(403);
  });
});

import { generateKey } from "@isp/crypto";
import { seedDemoMerchant, submitPortalClaim, tenantTx } from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let token: string;
let seed: Awaited<ReturnType<typeof seedDemoMerchant>>;
let bill: number; // taka
let balance = 1000;
const kek = generateKey();

async function call(method: string, path: string, body?: unknown, tok = token) {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> };
}

/** A genuine SMS: right sender and an unbroken balance chain. */
const sms = (trxId: string, amountTaka: number, extra: object = {}) => {
  balance += amountTaka;
  return call("POST", "/v1/merchant/billing/pay-system/sms", {
    provider: "bkash", accountNumber: "01711000077", senderId: "bKash", trxId, amountTaka, statedNewBalanceTaka: balance, ...extra,
  });
};

const client = async (id: string) =>
  (await db.admin`SELECT status, due_paisa, advance_paisa, expires_on, phone, code FROM clients WHERE id = ${id}`)[0]!;

beforeAll(async () => {
  db = await startTestDb();
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  seed = await seedDemoMerchant(db.admin, kek, { slug: "guard", email: "owner@guard.test", password: "DemoMerchant!2026" });
  token = (await call("POST", "/v1/auth/login", { email: "owner@guard.test", password: "DemoMerchant!2026" }, "")).json.token;
  await call("POST", "/v1/merchant/billing/pay-system/accounts", {
    provider: "bkash", accountNumber: "01711000077", senderId: "bKash", initialBalanceTaka: balance,
  });
  const [b] = await db.admin`
    SELECT (p.price_paisa - c.discount_paisa) / 100 AS bill
    FROM clients c JOIN packages p ON p.id = c.package_id WHERE c.id = ${seed.clientIds.expired}`;
  bill = Number(b!.bill);
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe("Pay System guard", () => {
  it("holds a genuine 50K transfer that carries someone's reference, and shows staff why", async () => {
    const before = await client(seed.clientIds.expired);
    const r = await sms("BIG50K", 50_000, { reference: "user_expired" });
    expect(r.json).toMatchObject({ status: "unmatched", reasonKey: "amount_over_3x_bill" });
    expect(await client(seed.clientIds.expired)).toEqual(before);
    const list = await call("GET", "/v1/merchant/payments/unmatched");
    expect(list.json.items.find((x: any) => x.trxId === "BIG50K")).toMatchObject({ holdReasonKey: "amount_over_3x_bill" });
  });

  it("does not let the customer portal claim held money past the limit", async () => {
    const out = await tenantTx(db.sql, { tenantId: seed.tenantId }, (tx) =>
      submitPortalClaim(tx, {
        tenantId: seed.tenantId, clientId: seed.clientIds.expired, provider: "bkash", trxId: "BIG50K", payMode: "recharge", amountPaisa: 5_000_000,
      }));
    expect(out.status).toBe("pending");
    expect((await client(seed.clientIds.expired)).status).toBe("expired");
  });

  it("never matches a missing or wrong reference by phone", async () => {
    const { phone } = await client(seed.clientIds.expired);
    expect((await sms("NOREF1", bill, { senderMsisdn: phone })).json).toMatchObject({ status: "unmatched", reasonKey: "no_reference" });
    expect((await sms("BADREF1", bill, { senderMsisdn: phone, reference: "nobody99" })).json).toMatchObject({ status: "unmatched", reasonKey: "no_candidate" });
  });

  it("recharges once within the limit; the same TrxID in another case is a duplicate", async () => {
    expect((await sms("OKPAY01", bill, { reference: "user_expired" })).json).toMatchObject({ status: "matched", reactivated: true });
    const dup = await sms("okpay01", bill, { reference: "user_expired" });
    balance -= bill; // the duplicate never moved the chain
    expect(dup).toMatchObject({ status: 409, json: { status: "duplicate" } });
  });

  it("keeps a blocked client's money in Unmatched instead of losing the record", async () => {
    await db.admin`UPDATE clients SET is_blocked = true WHERE id = ${seed.clientIds.due}`;
    const { code } = await client(seed.clientIds.due);
    expect(await sms("BLOCKED1", bill, { reference: code })).toMatchObject({ status: 201, json: { status: "unmatched", reasonKey: "client_blocked" } });
  });

  it("refuses an SMS posted by a manager, even with a correct balance", async () => {
    await call("POST", "/v1/merchant/employees", { email: "mgr@guard.test", name: "Mgr", role: "manager", password: "manager-pass-123" });
    const mgr = (await call("POST", "/v1/auth/login", { email: "mgr@guard.test", password: "manager-pass-123" }, "")).json.token as string;
    expect((await call("GET", "/v1/merchant/payments/unmatched", undefined, mgr)).status).toBe(200);
    const r = await call("POST", "/v1/merchant/billing/pay-system/sms", {
      provider: "bkash", accountNumber: "01711000077", senderId: "bKash", trxId: "FORGED1", amountTaka: bill,
      statedNewBalanceTaka: balance + bill, reference: "user_expired",
    }, mgr);
    expect(r.status).toBe(403);
  });
});

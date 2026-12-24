import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey } from "@isp/crypto";
import { seedDemoMerchant } from "@isp/db";
import { dhakaToday } from "@isp/domain";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let owner = "";
let packageId = "";
type Json = Record<string, any>;

async function call(cookie: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Json; text: string }> {
  const r = await app.request(path.startsWith("/v1") ? path : `/v1/merchant${path}`, {
    method,
    headers: { cookie, "idempotency-key": crypto.randomUUID(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, text, json: text.startsWith("{") ? JSON.parse(text) : {} };
}
const login = async (email: string, password: string) =>
  (await app.request("/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) })).headers.get("set-cookie")!.split(";")[0]!;
const board = async () => (await call(owner, "GET", "/billing/dashboard")).json;
const report = async (kind: string, more = "") => (await call(owner, "GET", `/billing/monthly-report?kind=${kind}${more}`)).json;
const total = (r: Json) => (r.items as Json[]).reduce((s, x) => s + x.amountPaisa, 0);
const newClient = async (user: string) => {
  const r = await call(owner, "POST", "/clients/less-info", { pppoeUsername: user, pppoePassword: "pw1234", name: user, phone: "01711112222", packageId, expireDate: dhakaToday(), connectionDate: "2024-02-09" });
  expect(r.status, r.text).toBe(201);
  return r.json.id as string;
};

beforeAll(async () => {
  db = await startTestDb();
  const kek = generateKey();
  const seed = await seedDemoMerchant(db.admin, kek, { slug: "monthly", email: "owner@monthly.test", password: "Password!2026" });
  packageId = seed.packageIds[0]!;
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  owner = await login("owner@monthly.test", "Password!2026");
}, 200_000);
afterAll(async () => { await db?.stop(); });

describe("the month's money on the dashboard and the report behind each box", () => {
  it("puts bill, old due and advance in their own box, and every box equals its report", async () => {
    const before = (await board()).targetVsAchievement;
    const [a, b, c] = [await newClient("m_bill"), await newClient("m_due"), await newClient("m_adv")];
    const [{ price }] = await db.admin<{ price: string }[]>`SELECT price_paisa::text AS price FROM packages WHERE id = ${packageId}` as unknown as [{ price: string }];
    const bill = Number(price);
    await db.admin`UPDATE clients SET due_paisa = 70000 WHERE id = ${b}`;
    await db.admin`UPDATE clients SET due_paisa = 0 WHERE id IN (${a}, ${c})`;

    // a whole bill with 30 taka more, which stays as advance
    const paid = await call(owner, "POST", "/billing/recharge", { clientId: a, method: "cash", paidAmountTaka: bill / 100, advanceExtraTaka: 30 });
    expect(paid.status, paid.text).toBeLessThan(300);
    // an old due
    const due = await call(owner, "POST", "/billing/collect-v2", { clientId: b, amountTaka: 200, method: "cash", mode: "due" });
    expect(due.status, due.text).toBeLessThan(300);
    // an advance
    const adv = await call(owner, "POST", "/billing/advance-deposit", { clientId: c, amountTaka: 100, method: "cash" });
    expect(adv.status, adv.text).toBeLessThan(300);

    const now = (await board()).targetVsAchievement;
    expect(now.monthlyBillCollectedPaisa - before.monthlyBillCollectedPaisa).toBe(bill);
    expect(now.dueCollectedPaisa - before.dueCollectedPaisa).toBe(20_000);
    expect(now.advanceCollectedPaisa - before.advanceCollectedPaisa).toBe(3_000 + 10_000);
    expect(now.achievedPaisa).toBe(now.monthlyBillCollectedPaisa + now.dueCollectedPaisa + now.advanceCollectedPaisa);
    expect(now.dueTargetPaisa).toBe(now.dueCollectedPaisa + now.openDuePaisa);

    const box: Record<string, string> = { bill: "monthlyBillCollectedPaisa", due: "dueCollectedPaisa", advance: "advanceCollectedPaisa", fee: "connectionFeePaisa", sales: "storeSalesPaisa", reseller: "resellerCollectedPaisa" };
    for (const [kind, key] of Object.entries(box)) {
      const r = await report(kind);
      expect(total(r), kind).toBe(now[key]);
      expect(r.summary, kind).toEqual(now);
    }
    expect(total(await report("all"))).toBe(Object.values(box).reduce((s, k) => s + now[k], 0));
    expect((await report("due")).items.find((x: Json) => x.clientId === b)).toMatchObject({ who: "m_due", method: "cash", amountPaisa: 20_000, kind: "due" });

    // still to pay: the one who paid is gone, the others are there with what is left
    const left = (await report("unpaid")).unpaid as Json[];
    expect(left.some((x) => x.clientId === a)).toBe(false);
    expect(left.find((x) => x.clientId === b)).toMatchObject({ billPaisa: bill, paidPaisa: 0, leftPaisa: bill });
  });

  it("does not count money that was given back, and knows a past month", async () => {
    const before = (await board()).targetVsAchievement;
    const id = await newClient("m_back");
    await db.admin`UPDATE clients SET due_paisa = 50000 WHERE id = ${id}`;
    const paid = await call(owner, "POST", "/billing/collect-v2", { clientId: id, amountTaka: 500, method: "cash", mode: "due" });
    expect((await board()).targetVsAchievement.dueCollectedPaisa - before.dueCollectedPaisa).toBe(50_000);
    await db.admin`UPDATE payments SET is_reversed = true WHERE id = ${paid.json.paymentId}`;
    expect((await board()).targetVsAchievement.dueCollectedPaisa).toBe(before.dueCollectedPaisa);

    const old = await report("all", "&month=2024-01");
    expect(old).toMatchObject({ month: "2024-01", current: false, items: [] });
    expect((await call(owner, "GET", "/billing/monthly-report?kind=unpaid&month=2024-01")).status).toBe(422);
    expect((await call(owner, "GET", "/billing/monthly-report?month=2024-13")).status).toBe(400);
  });

  it("tells what the balance buys in voice messages", async () => {
    expect((await board()).voice).toEqual({ source: "platform", pulsePaisa: 60, pulseSec: 60 });
  });

  it("keeps a reseller to its own clients and out of the merchant's sales", async () => {
    const made = await call(owner, "POST", "/resellers", { name: "R One", email: "r1@monthly.test", phone: "01755555555", password: "Password!2026", role: "reseller" });
    expect(made.status, made.text).toBeLessThan(300);
    const res = await login("r1@monthly.test", "Password!2026");
    const seen = (await call(res, "GET", "/billing/dashboard")).json;
    expect(seen.targetVsAchievement).toMatchObject({ billableClients: 0, achievedPaisa: 0, storeSalesPaisa: 0, connectionFeePaisa: 0, openDuePaisa: 0 });
    expect(seen.voice).toBeNull();
    const r = await call(res, "GET", "/billing/monthly-report?kind=all");
    if (r.status === 200) expect(r.json.items).toEqual([]);
    else expect(r.status).toBe(403);
    expect((await call(res, "GET", "/billing/monthly-report?kind=sales")).status).toBe(403);
  });
});

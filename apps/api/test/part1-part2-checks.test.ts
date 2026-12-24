import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey } from "@isp/crypto";
import { seedDemoMerchant, tenantTx } from "@isp/db";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let kek: Buffer;
let cookie = "";
let tenantId = "";
let packageId = "";
let zoneId = "";

beforeAll(async () => {
  db = await startTestDb();
  kek = generateKey();
  const seed = await seedDemoMerchant(db.admin, kek, {
    slug: "p1p2-test",
    email: "owner@p1p2.test",
    password: "Password!2026",
  });
  tenantId = seed.tenantId;
  packageId = seed.packageIds[0]!;
  zoneId = seed.zoneId;
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });

  const login = await app.request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@p1p2.test", password: "Password!2026" }),
  });
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
});

afterAll(async () => {
  await db.stop();
});

describe("Part 1 & Part 2 Self-Checks", () => {
  it("Part 1: paying FULL Due on an Expired client leaves Due = 0, client Expired, line OFF; then Recharge turns line ON", async () => {
    const h = { "content-type": "application/json", cookie };
    // Create expired client with 500 BDT due (package price = 800 BDT or seed package price)
    const cr = await app.request("/v1/merchant/clients/full", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        pppoeUsername: "p1_exp",
        pppoePassword: "pw1234",
        name: "Expired Due Client",
        phone: "+8801711112222",
        packageId,
        expireDate: "2026-11-01", connectionDate: "2026-11-01",
      }),
    });
    expect(cr.status).toBe(201);
    const cid = ((await cr.json()) as { id: string }).id;

    // Set client expired with 50000 paisa (500 BDT) due
    const [pkg] = await tenantTx(db.admin, { tenantId }, (tx) => tx<{ price_paisa: string }[]>`
      SELECT price_paisa FROM packages WHERE id = ${packageId}`);
    const pkgTaka = Number(pkg!.price_paisa) / 100;

    await tenantTx(db.admin, { tenantId }, (tx) => tx`
      UPDATE clients SET status = 'expired', due_paisa = 50000 WHERE id = ${cid}`);

    // Pay FULL Due using mode: "due"
    const duePay = await app.request("/v1/merchant/billing/collect-v2", {
      method: "POST",
      headers: { ...h, "idempotency-key": "due-only-check-1" },
      body: JSON.stringify({ clientId: cid, amountTaka: 500, method: "cash", mode: "due" }),
    });
    expect(duePay.status).toBe(201);
    const dueJson = (await duePay.json()) as { remainingDuePaisa: number; reactivated: boolean };
    expect(dueJson.remainingDuePaisa).toBe(0);
    expect(dueJson.reactivated).toBe(false);

    // Verify client is STILL expired, Due = 0
    const profAfterDue = await (await app.request(`/v1/merchant/clients/${cid}/profile`, { headers: h })).json() as {
      client: { status: string; duePaisa: string | number };
    };
    expect(profAfterDue.client.status).toBe("expired");
    expect(Number(profAfterDue.client.duePaisa)).toBe(0);

    // Now Recharge monthly bill -> line switches ON
    const rech = await app.request("/v1/merchant/billing/collect-v2", {
      method: "POST",
      headers: { ...h, "idempotency-key": "recharge-check-1" },
      body: JSON.stringify({ clientId: cid, amountTaka: pkgTaka, method: "cash", mode: "recharge" }),
    });
    expect(rech.status).toBe(201);
    const rechJson = (await rech.json()) as { reactivated: boolean };
    expect(rechJson.reactivated).toBe(true);

    const profAfterRech = await (await app.request(`/v1/merchant/clients/${cid}/profile`, { headers: h })).json() as {
      client: { status: string };
    };
    expect(profAfterRech.client.status).toBe("active");
  });

  it("Part 2: Advance Apply (due & bill), Single Client Transfer, Reference Edit, and Closed-Month Payment Replace refusal", async () => {
    const h = { "content-type": "application/json", cookie };
    const [pkg] = await tenantTx(db.admin, { tenantId }, (tx) => tx<{ price_paisa: string }[]>`
      SELECT price_paisa FROM packages WHERE id = ${packageId}`);
    const pkgTaka = Number(pkg!.price_paisa) / 100;

    const c1Res = await app.request("/v1/merchant/clients/full", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        pppoeUsername: "p2_c1",
        pppoePassword: "pw1234",
        name: "Part2 Client 1",
        phone: "+8801711113331",
        packageId,
        expireDate: "2026-12-01", connectionDate: "2026-11-01",
      }),
    });
    const c1 = ((await c1Res.json()) as { id: string }).id;

    const c2Res = await app.request("/v1/merchant/clients/full", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        pppoeUsername: "p2_c2",
        pppoePassword: "pw1234",
        name: "Part2 Client 2",
        phone: "+8801711113332",
        packageId,
        expireDate: "2026-12-01", connectionDate: "2026-11-01",
      }),
    });
    const c2 = ((await c2Res.json()) as { id: string }).id;

    // 1. Advance Apply to Due (must NOT reactivate expired) + to Bill (full month reactivates)
    await tenantTx(db.admin, { tenantId }, (tx) => tx`
      UPDATE clients SET status = 'expired', due_paisa = 30000, advance_paisa = ${30000 + Number(pkg!.price_paisa)} WHERE id = ${c1}`);

    const advDue = await (await app.request("/v1/merchant/billing/advance-apply", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ clientId: c1, target: "due", amountTaka: 300 }),
    })).json() as { reactivated: boolean; duePaisa: number };
    expect(advDue.reactivated).toBe(false);
    expect(advDue.duePaisa).toBe(0);

    const advBill = await (await app.request("/v1/merchant/billing/advance-apply", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ clientId: c1, target: "bill", amountTaka: pkgTaka }),
    })).json() as { reactivated: boolean; monthsExtended: number };
    expect(advBill.monthsExtended).toBe(1);
    expect(advBill.reactivated).toBe(true);

    // 2. Single Client Transfer
    const trRes = await app.request(`/v1/merchant/clients/${c1}/transfer`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ zoneId, reason: "Moved to new zone" }),
    });
    expect(trRes.status).toBe(200);
    const trJson = (await trRes.json()) as { zoneId: string };
    expect(trJson.zoneId).toBe(zoneId);

    // 3. Reference Edit (unmatched transfer -> edit reference -> auto-matches p2_c2)
    const [unmatchedTr] = await tenantTx(db.admin, { tenantId }, (tx) => tx<{ id: string }[]>`
      INSERT INTO incoming_transfers (tenant_id, provider, trx_id, amount_paisa, reference, status)
      VALUES (${tenantId}, 'bkash', 'TRXREFEDIT01', ${Number(pkg!.price_paisa)}, 'wrong_user', 'unmatched')
      RETURNING id`);

    const refEditRes = await (await app.request(`/v1/merchant/payments/transfers/${unmatchedTr!.id}/edit-reference`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ reference: "p2_c2" }),
    })).json() as { status: string; clientId: string };
    expect(refEditRes.status).toBe("matched");
    expect(refEditRes.clientId).toBe(c2);

    // 4. Closed-month Payment Replace refusal
    const [oldPay] = await tenantTx(db.admin, { tenantId }, (tx) => tx<{ id: string }[]>`
      INSERT INTO payments (tenant_id, client_id, amount_paisa, method, channel, received_at)
      VALUES (${tenantId}, ${c1}, 50000, 'cash', 'manual', now() - interval '60 days')
      RETURNING id`);

    const closedReplace = await app.request(`/v1/merchant/payments/${oldPay!.id}/replace`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ targetClientId: c2, reason: "Wrong client test" }),
    });
    expect(closedReplace.status).toBe(400);
    const closedErr = (await closedReplace.json()) as { title: string };
    expect(closedErr.title).toContain("closed month");
  });
});

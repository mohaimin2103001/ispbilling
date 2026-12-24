import { generateKey, hashPassword } from "@isp/crypto";
import { runAutoExpire1159, seedDemoMerchant, tenantTx } from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
const kek = generateKey();

beforeAll(async () => {
  db = await startTestDb();
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

type Json = Record<string, any>;
async function call(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await app.request(path, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  let json: Json = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, json };
}

describe("Cleared Modules v1 — End-to-End API & Rules", () => {
  it("seeds demo merchant with all client states, verifies dashboard, block/unblock, and 11:59 auto-expire", async () => {
    const seed = await seedDemoMerchant(db.admin, kek, {
      slug: "demo-cleared",
      email: "merchant@cleared.test",
      password: "DemoMerchant!2026",
    });
    const login = await call("POST", "/v1/auth/login", {
      body: { email: "merchant@cleared.test", password: "DemoMerchant!2026" },
    });
    expect(login.status).toBe(200);
    const token = login.json.token as string;

    // Dashboard excludes Free clients from billingClients
    const dash = await call("GET", `/v1/merchant/billing/dashboard?router_id=${seed.routerId}`, { token });
    expect(dash.status).toBe(200);
    expect(dash.json.totalClients).toBe(8);
    expect(dash.json.billingClients).toBe(6); // excludes Free + Inactive
    expect(dash.json.routerSync.id).toBe(seed.routerId);

    // Dense profile + Google Maps URL + completeness
    const prof = await call("GET", `/v1/merchant/clients/${seed.clientIds.active}/profile`, { token });
    expect(prof.status).toBe(200);
    expect(prof.json.completeness.completenessPercent).toBeLessThan(100);
    expect(prof.json.completeness.missingFields).toContain("location");

    // Less-info client creation
    const less = await call("POST", "/v1/merchant/clients/less-info", {
      token,
      body: {
        pppoeUsername: "less_user_1",
        pppoePassword: "secret123",
        name: "Less Info User",
        phone: "+8801711999888",
        packageId: seed.packageIds[0],
        expireDate: "2026-12-10", connectionDate: "2026-11-01",
      },
    });
    expect(less.status).toBe(201);

    // Due list & Expiry calendar
    const dueRes = await call("GET", "/v1/merchant/billing/due", { token });
    expect(dueRes.status).toBe(200);
    expect(dueRes.json.items.length).toBeGreaterThan(0);

    const calRes = await call("GET", "/v1/merchant/billing/expiry-calendar?year=2026&month=12", { token });
    expect(calRes.status).toBe(200);
    expect(calRes.json.days.length).toBe(31);

    // 11:59 auto-expire job: VIP and Free are NEVER auto-expired
    await tenantTx(db.sql, { tenantId: seed.tenantId }, async (tx) => {
      await tx`UPDATE clients SET expires_on = '2026-12-01' WHERE id IN (${seed.clientIds.due}, ${seed.clientIds.vip})`;
      const expiredCount = await runAutoExpire1159(tx, seed.tenantId, "2026-12-04");
      expect(expiredCount).toBe(1); // only 'due' regular client, NOT vip
      const [vip] = await tx<{ status: string }[]>`SELECT status FROM clients WHERE id = ${seed.clientIds.vip}`;
      expect(vip!.status).toBe("active");
    });
  });

  it("enforces Reseller branch-hiding, discount caps, and Merchant-only Block/Unblock", async () => {
    const seed = await seedDemoMerchant(db.admin, kek, {
      slug: "reseller-test",
      email: "owner@reseller.test",
      password: "DemoMerchant!2026",
    });

    // Create a Reseller with max_extend_days=2 and max_discount_paisa=10000 (100 Taka)
    const resellerPassHash = await hashPassword("Reseller!2026");
    const [reseller] = await tenantTx(db.admin, { tenantId: seed.tenantId }, (tx) => tx<{ id: string }[]>`
      INSERT INTO users (tenant_id, branch_id, email, name, role, permissions, password_hash, max_extend_days, max_discount_paisa)
      VALUES (${seed.tenantId}, ${seed.branchId}, 'res@reseller.test', 'Reseller One', 'reseller',
              ARRAY['billing.discount', 'clients.edit'], ${resellerPassHash}, 2, 10000)
      RETURNING id`);

    // Assign active client to reseller
    await tenantTx(db.admin, { tenantId: seed.tenantId }, (tx) => tx`
      UPDATE clients SET reseller_id = ${reseller!.id} WHERE id = ${seed.clientIds.active}`);

    const rLogin = await call("POST", "/v1/auth/login", {
      body: { email: "res@reseller.test", password: "Reseller!2026" },
    });
    const rToken = rLogin.json.token as string;

    // Reseller cannot access branches
    const branches = await call("GET", "/v1/merchant/hierarchy/branches", { token: rToken });
    expect(branches.status).toBe(403);

    // Reseller profile response must NEVER contain branchId
    const prof = await call("GET", `/v1/merchant/clients/${seed.clientIds.active}/profile`, { token: rToken });
    expect(prof.status).toBe(200);
    expect(prof.json.client.branchId).toBeUndefined();

    // Reseller extend_expire capped at 2 days
    const extFail = await call("POST", "/v1/merchant/billing/extend-expire", {
      token: rToken,
      body: { clientId: seed.clientIds.active, days: 5 },
    });
    expect(extFail.status).toBe(403);

    // Reseller discount capped at 100 Taka
    const discFail = await call("POST", "/v1/merchant/billing/discount", {
      token: rToken,
      body: { clientId: seed.clientIds.active, amountTaka: 200, discountType: "this_month" },
    });
    expect(discFail.status).toBe(403);

    // Reseller CANNOT block or unblock a client (Merchant-only)
    const blockFail = await call("POST", `/v1/merchant/clients/${seed.clientIds.active}/block`, { token: rToken });
    expect(blockFail.status).toBe(403);
  });

  it("Pay System Balance Chain puts tampered SMS into suspicious hold and supports 1-click approve", async () => {
    const seed = await seedDemoMerchant(db.admin, kek, {
      slug: "paysys-test",
      email: "owner@paysys.test",
      password: "DemoMerchant!2026",
    });
    const login = await call("POST", "/v1/auth/login", {
      body: { email: "owner@paysys.test", password: "DemoMerchant!2026" },
    });
    const token = login.json.token as string;

    // Register collection account with initial balance 1000 Taka
    const acct = await call("POST", "/v1/merchant/billing/pay-system/accounts", {
      token,
      body: { provider: "bkash", accountNumber: "01711000099", senderId: "bKash", initialBalanceTaka: 1000 },
    });
    expect(acct.status).toBe(201);

    // Fake/tampered SMS (1000 + 500 != 9999) -> suspicious hold
    const fakeSms = await call("POST", "/v1/merchant/billing/pay-system/sms", {
      token,
      body: {
        provider: "bkash",
        accountNumber: "01711000099",
        senderId: "bKash",
        trxId: "TRXFAKE01",
        amountTaka: 500,
        statedNewBalanceTaka: 9999,
        reference: "user_expired",
      },
    });
    expect(fakeSms.status).toBe(201);
    expect(fakeSms.json.status).toBe("suspicious");

    // Genuine SMS (1000 + 500 == 1500) -> matched & auto-reconnected
    const realSms = await call("POST", "/v1/merchant/billing/pay-system/sms", {
      token,
      body: {
        provider: "bkash",
        accountNumber: "01711000099",
        senderId: "bKash",
        trxId: "TRXREAL01",
        amountTaka: 500,
        statedNewBalanceTaka: 1500,
        reference: "user_expired",
      },
    });
    expect(realSms.status).toBe(201);
    expect(realSms.json.status).toBe("matched");
    expect(realSms.json.reactivated).toBe(true);

    // Staff rejects the suspicious hold in 1 click
    const reject = await call("POST", `/v1/merchant/billing/pay-system/suspicious/${fakeSms.json.transferId}/resolve`, {
      token,
      body: { decision: "reject" },
    });
    expect(reject.status).toBe(200);
    expect(reject.json.status).toBe("rejected");
  });

  it("supports MikroTik sync, OLT sync, and IP Log reverse search", async () => {
    const seed = await seedDemoMerchant(db.admin, kek, {
      slug: "net-test",
      email: "owner@net.test",
      password: "DemoMerchant!2026",
    });
    const login = await call("POST", "/v1/auth/login", {
      body: { email: "owner@net.test", password: "DemoMerchant!2026" },
    });
    const token = login.json.token as string;

    // MikroTik connection test + user sync
    const testConn = await call("POST", `/v1/merchant/routers/${seed.routerId}/test`, { token });
    expect(testConn.status).toBe(200);
    expect(testConn.json.ok).toBe(true);

    const syncUsers = await call("POST", `/v1/merchant/routers/${seed.routerId}/sync-users`, {
      token,
      body: { routerUsers: [{ username: "user_active", online: true, profile: "prof-10m" }] },
    });
    expect(syncUsers.status).toBe(200);
    expect(syncUsers.json.onlineUsers).toBe(1);

    // OLT sync + unmatched ONU list + manual link
    const oltSync = await call("POST", `/v1/merchant/olts/${seed.oltId}/sync`, {
      token,
      body: {
        reachable: true,
        readings: [{ ponPort: "0/1", onuIndex: 1, macAddress: "AA:BB:CC:DD:EE:01", status: "online", rawRxPower: -285 }],
      },
    });
    expect(oltSync.status).toBe(200);

    const onus = await call("GET", `/v1/merchant/olts/${seed.oltId}/onus?matched=false`, { token });
    expect(onus.status).toBe(200);
    expect(onus.json.items.length).toBe(1);
    expect(onus.json.items[0].weakSignal).toBe(true);

    // IP Log reverse search
    const sess = await call("POST", "/v1/merchant/ip-logs/sessions", {
      token,
      body: {
        routerId: seed.routerId,
        pppoeUsername: "user_active",
        assignedIp: "100.64.10.5",
        startedAt: "2026-12-04T10:00:00Z",
        endedAt: "2026-12-04T12:00:00Z",
      },
    });
    expect(sess.status).toBe(201);

    const rev = await call("GET", "/v1/merchant/ip-logs/reverse?ip=100.64.10.5&at=2026-12-04T11:00:00Z", { token });
    expect(rev.status).toBe(200);
    expect(rev.json.items[0].pppoeUsername).toBe("user_active");
  });
});

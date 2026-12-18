import { generateKey, hashPassword } from "@isp/crypto";
import { seedDemoMerchant, tenantTx } from "@isp/db";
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
async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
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

describe("Dashboard & Branch Rules — Acceptance Tests", () => {
  it("supports single-day & custom collection range, never-synced router nulls, SMS balance, and Expired vs Due lists", async () => {
    const seed = await seedDemoMerchant(db.admin, kek, {
      slug: "dash-acc",
      email: "owner@dashacc.test",
      password: "DemoMerchant!2026",
    });
    const login = await call("POST", "/v1/auth/login", {
      body: { email: "owner@dashacc.test", password: "DemoMerchant!2026" },
    });
    const token = login.json.token as string;

    // Seed SMS wallet balance (25000 paisa = 250 BDT)
    await tenantTx(db.admin, { tenantId: seed.tenantId }, (tx) => tx`
      INSERT INTO sms_wallets (tenant_id, balance_paisa) VALUES (${seed.tenantId}, 25000)
      ON CONFLICT (tenant_id) DO UPDATE SET balance_paisa = 25000`);

    // Record a payment on 2026-12-05 (Asia/Dhaka)
    await tenantTx(db.admin, { tenantId: seed.tenantId }, (tx) => tx`
      INSERT INTO payments (tenant_id, client_id, amount_paisa, method, received_at)
      VALUES (${seed.tenantId}, ${seed.clientIds.active}, 50000, 'cash', '2026-12-05T06:00:00Z')`);

    // Single-day range: 2026-12-05 .. 2026-12-05
    const singleDay = await call("GET", "/v1/merchant/billing/dashboard?from=2026-12-05&to=2026-12-05", { token });
    expect(singleDay.status).toBe(200);
    expect(singleDay.json.rangeCollectionPaisa).toBe(50000);
    expect(singleDay.json.rangeSeries).toEqual([{ day: "2026-12-05", totalPaisa: 50000 }]);
    expect(singleDay.json.smsBalancePaisa).toBe(25000);

    // Custom range: 2026-12-02 .. 2026-12-08
    const range = await call("GET", "/v1/merchant/billing/dashboard?from=2026-12-02&to=2026-12-08", { token });
    expect(range.status).toBe(200);
    expect(range.json.rangeSeries.length).toBe(7);
    expect(range.json.rangeCollectionPaisa).toBe(50000);

    // Never-synced router returns null for lastSyncAt and user counts (never fabricated)
    expect(range.json.routers.length).toBe(1);
    expect(range.json.routers[0].lastSyncAt).toBeNull();
    expect(range.json.routers[0].totalUsers).toBeNull();
    expect(range.json.routers[0].onlineUsers).toBeNull();
    expect(range.json.routers[0].offlineUsers).toBeNull();

    // Expired vs Due client filters
    const expiredList = await call("GET", "/v1/merchant/clients?status=expired", { token });
    expect(expiredList.status).toBe(200);
    expect(expiredList.json.items.every((c: any) => c.status === "expired")).toBe(true);

    const dueList = await call("GET", "/v1/merchant/clients?status=due", { token });
    expect(dueList.status).toBe(200);
    expect(dueList.json.items.length).toBeGreaterThan(0);
    expect(dueList.json.items.every((c: any) => Number(c.duePaisa) > 0 && c.clientType !== "free" && c.status !== "inactive")).toBe(true);
  });

  it("enforces employee branch permissions, manual branch entry, and Global Search without switching branch", async () => {
    const seed = await seedDemoMerchant(db.admin, kek, {
      slug: "branch-acc",
      email: "owner@branchacc.test",
      password: "DemoMerchant!2026",
    });
    const mLogin = await call("POST", "/v1/auth/login", {
      body: { email: "owner@branchacc.test", password: "DemoMerchant!2026" },
    });
    const mToken = mLogin.json.token as string;

    // Create a second branch and a client in that second branch
    const b2 = await call("POST", "/v1/merchant/hierarchy/branches", { token: mToken, body: { name: "Branch Two" } });
    expect(b2.status).toBe(201);
    const branch2Id = b2.json.id as string;

    await tenantTx(db.admin, { tenantId: seed.tenantId }, (tx) => tx`
      INSERT INTO clients (tenant_id, branch_id, code, name, phone, pppoe_username, package_id, bill_day, status)
      VALUES (${seed.tenantId}, ${branch2Id}, 'C-99999', 'Branch Two Client', '+8801799999999', 'b2_client', ${seed.packageIds[0]}, 5, 'active')`);

    // Create an employee assigned only to Branch 1 (seed.branchId)
    const empHash = await hashPassword("EmpPass!2026");
    const [emp] = await tenantTx(db.admin, { tenantId: seed.tenantId }, (tx) => tx<{ id: string }[]>`
      INSERT INTO users (tenant_id, branch_id, email, name, role, permissions, password_hash)
      VALUES (${seed.tenantId}, ${seed.branchId}, 'emp@branchacc.test', 'Employee One', 'manager', ARRAY[]::text[], ${empHash})
      RETURNING id`);

    const eLogin = await call("POST", "/v1/auth/login", {
      body: { email: "emp@branchacc.test", password: "EmpPass!2026" },
    });
    const eToken = eLogin.json.token as string;

    // Employee without permission for Branch Two is REJECTED (403) when trying to enter it
    const denied = await call("POST", "/v1/merchant/branches/enter", {
      token: eToken,
      body: { branchId: branch2Id },
    });
    expect(denied.status).toBe(403);

    // Merchant grants Branch Two permission to Employee -> now Employee can enter
    const grant = await call("PUT", `/v1/merchant/employees/${emp!.id}/branches`, {
      token: mToken,
      body: { branchIds: [seed.branchId, branch2Id] },
    });
    expect(grant.status).toBe(200);

    const entered = await call("POST", "/v1/merchant/branches/enter", {
      token: eToken,
      body: { branchId: branch2Id },
    });
    expect(entered.status).toBe(200);

    const empDash = await call("GET", "/v1/merchant/billing/dashboard", { token: eToken });
    expect(empDash.status).toBe(200);
    expect(empDash.json.branchId).toBe(branch2Id);
    expect(empDash.json.totalClients).toBe(1);

    // Merchant enters Branch 1, then Global Searches for Branch Two Client -> finds it WITHOUT changing Merchant's current branch
    await call("POST", "/v1/merchant/branches/enter", { token: mToken, body: { branchId: seed.branchId } });
    const search = await call("GET", "/v1/merchant/search?q=b2_client", { token: mToken });
    expect(search.status).toBe(200);
    expect(search.json.items.length).toBe(1);
    expect(search.json.items[0].branchId).toBe(branch2Id);

    const mDashAfter = await call("GET", "/v1/merchant/billing/dashboard", { token: mToken });
    expect(mDashAfter.json.branchId).toBe(seed.branchId);
  });
});

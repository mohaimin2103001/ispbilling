import { generateKey } from "@isp/crypto";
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

describe("Remaining Modules — Accounts, Payment Replace, Bulk, Backup, Bandwidth, Reseller, Customer App", () => {
  it("verifies branch switch persistence, accounts cash/deposits, payment replace, bulk actions, backup, bandwidth, reseller, and customer app", async () => {
    const seed = await seedDemoMerchant(db.admin, kek, {
      slug: "rem-mod",
      email: "owner@remmod.test",
      password: "DemoMerchant!2026",
    });
    const login = await call("POST", "/v1/auth/login", {
      body: { email: "owner@remmod.test", password: "DemoMerchant!2026" },
    });
    const token = login.json.token as string;

    // 1. Branch switch persistence + activity log
    const b2 = await call("POST", "/v1/merchant/hierarchy/branches", { token, body: { name: "Dhaka Branch" } });
    expect(b2.status).toBe(201);
    const sw = await call("POST", "/v1/merchant/branches/enter", { token, body: { branchId: b2.json.id } });
    expect(sw.status).toBe(200);
    const meAfter = await call("GET", "/v1/auth/me", { token });
    expect(meAfter.json.branchId).toBe(b2.json.id);
    // Switch back to branch 1
    await call("POST", "/v1/merchant/branches/enter", { token, body: { branchId: seed.branchId } });

    // 2. Accounts: Give Cash + Deposit Request & Approve
    const give = await call("POST", "/v1/merchant/accounts/give-cash", {
      token,
      body: { employeeId: seed.merchantUserId, amountTaka: 1000, note: "Petty cash" },
    });
    expect(give.status).toBe(201);

    const dep = await call("POST", "/v1/merchant/accounts/deposits", {
      token,
      body: { amountTaka: 400, method: "cash" },
    });
    expect(dep.status).toBe(201);

    const approve = await call("POST", `/v1/merchant/accounts/deposits/${dep.json.id}/resolve`, {
      token,
      body: { decision: "approve" },
    });
    expect(approve.status).toBe(200);

    const cb = await call("GET", "/v1/merchant/accounts/cash-balances", { token });
    expect(cb.status).toBe(200);
    const meRow = cb.json.items.find((x: any) => x.employeeId === seed.merchantUserId);
    expect(meRow.inHandPaisa).toBe(60000); // 1000 - 400 = 600 Taka

    // 3. Payment Replace
    const pay = await call("POST", "/v1/merchant/billing/collect-v2", {
      token,
      headers: { "idempotency-key": "wrong-client-pay" },
      body: { clientId: seed.clientIds.active, amountTaka: 500, method: "cash" },
    });
    expect(pay.status).toBe(201);

    const rep = await call("POST", `/v1/merchant/payments/${pay.json.paymentId}/replace`, {
      token,
      body: { targetClientId: seed.clientIds.due, reason: "Collected on wrong customer" },
    });
    expect(rep.status).toBe(200);

    // 4. Bulk Actions: line_enable skips Blocked client
    const bulk = await call("POST", "/v1/merchant/clients/bulk/execute", {
      token,
      body: { action: "line_enable", clientIds: [seed.clientIds.active, seed.clientIds.blocked] },
    });
    expect(bulk.status).toBe(200);
    expect(bulk.json.succeeded).toBe(1);
    expect(bulk.json.skipped).toBe(1);

    // 5. Backup & Restore (creates pre_restore_safety backup)
    const bk = await call("POST", "/v1/merchant/backup/run", { token });
    expect(bk.status).toBe(201);
    const rst = await call("POST", `/v1/merchant/backup/${bk.json.id}/restore`, { token });
    expect(rst.status).toBe(200);
    expect(rst.json.safetyBackupId).toBeTruthy();

    // 6. Bandwidth Monitor
    const bwIngestNov = await call("POST", "/v1/merchant/bandwidth/ingest", {
      token,
      body: { clientId: seed.clientIds.active, day: "2026-11-28", uploadBytes: 400000, downloadBytes: 1600000 },
    });
    expect(bwIngestNov.status).toBe(201);
    const bwIngest = await call("POST", "/v1/merchant/bandwidth/ingest", {
      token,
      body: { clientId: seed.clientIds.active, day: "2026-12-05", uploadBytes: 1000000, downloadBytes: 5000000 },
    });
    expect(bwIngest.status).toBe(201);
    const bwMonth = await call("GET", "/v1/merchant/bandwidth/monthly?month=2026-12", { token });
    expect(bwMonth.status).toBe(200);
    expect(bwMonth.json.availableMonths).toContain("2026-12");
    expect(bwMonth.json.availableMonths).toContain("2026-11");
    expect(bwMonth.json.days.length).toBe(1);
    expect(bwMonth.json.summary.totalUploadBytes).toBe(1000000);
    expect(bwMonth.json.summary.totalDownloadBytes).toBe(5000000);
    expect(bwMonth.json.summary.totalUsageBytes).toBe(6000000);
    expect(bwMonth.json.topUsers.length).toBe(1);
    expect(bwMonth.json.topUsers[0].sharePercent).toBe(100);
    const activeClientBw = bwMonth.json.clients.find((c: { id: string }) => c.id === seed.clientIds.active);
    expect(activeClientBw).toBeTruthy();
    expect(activeClientBw.totalBytes).toBe(6000000);
    expect(activeClientBw.lifetimeBytes).toBe(8000000);

    const bwNov = await call("GET", "/v1/merchant/bandwidth/monthly?month=2026-11", { token });
    expect(bwNov.status).toBe(200);
    expect(bwNov.json.summary.totalUsageBytes).toBe(2000000);

    const bwLive = await call("GET", `/v1/merchant/bandwidth/client/${seed.clientIds.active}/live`, { token });
    expect(bwLive.status).toBe(200);
    expect(bwLive.json.hasLiveData).toBe(false);

    // 7. Reseller CRUD, Transfer, Panel OFF, and Delete guard
    const resAdd = await call("POST", "/v1/merchant/resellers", {
      token,
      body: { name: "Reseller X", email: "rx@remmod.test", password: "ResellerPass!2026" },
    });
    expect(resAdd.status).toBe(201);
    const resellerId = resAdd.json.id as string;

    await call("POST", `/v1/merchant/resellers/${resellerId}/transfer-clients`, {
      token,
      body: { clientIds: [seed.clientIds.active], reason: "Assign to reseller" },
    });
    // Cannot delete reseller while they have clients
    const delFail = await call("DELETE", `/v1/merchant/resellers/${resellerId}`, { token });
    expect(delFail.status).toBe(409);

    // 8. Customer App Global Feature Switches
    const ca = await call("PATCH", "/v1/merchant/customer-app/settings", {
      token,
      body: { allowMovieServer: true, movieServerUrl: "http://10.10.0.50" },
    });
    expect(ca.status).toBe(200);
    const caGet = await call("GET", "/v1/merchant/customer-app/settings", { token });
    expect(caGet.json.settings.allow_movie_server).toBe(true);
  });
});

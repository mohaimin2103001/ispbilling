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
async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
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

describe("Client Add 3-Step Wizard — Acceptance Tests", () => {
  it("checks duplicate username, creates full & minimal wizard clients, and enforces clients.create permission", async () => {
    const seed = await seedDemoMerchant(db.admin, kek, {
      slug: "wiz-test",
      email: "owner@wiz.test",
      password: "DemoMerchant!2026",
    });
    const login = await call("POST", "/v1/auth/login", {
      body: { email: "owner@wiz.test", password: "DemoMerchant!2026" },
    });
    const token = login.json.token as string;

    // 1. Duplicate check on existing PPPoE username returns owner name & code
    const dup = await call("GET", "/v1/merchant/clients/check-username?username=user_active", { token });
    expect(dup.status).toBe(200);
    expect(dup.json.exists).toBe(true);
    expect(dup.json.existingClient.name).toBe("Active User");

    const okCheck = await call("GET", "/v1/merchant/clients/check-username?username=wizard_full_1", { token });
    expect(okCheck.status).toBe(200);
    expect(okCheck.json.exists).toBe(false);

    // 2. Full wizard submission (Steps 1 + 2 + 3)
    const full = await call("POST", "/v1/merchant/clients/full", {
      token,
      body: {
        pppoeUsername: "wizard_full_1",
        pppoePassword: "pw1234",
        name: "Wizard Full User",
        phone: "+8801711223344",
        packageId: seed.packageIds[0],
        expireDate: "2026-12-20", connectionDate: "2026-11-01",
        popId: seed.popId,
        zoneId: seed.zoneId,
        areaId: seed.areaId,
        address: "House 12, Binodpur",
        googleMapsLink: "https://www.google.com/maps?q=24.3745,88.6042",
        permanentDiscountTaka: 50,
        clientType: "vip",
        onuVendor: "BDCOM",
        onuMac: "AA:BB:CC:11:22:33",
        fiberMetersUsed: 120,
        notes: "VIP installation",
      },
    });
    expect(full.status).toBe(201);

    const profFull = await call("GET", `/v1/merchant/clients/${full.json.id}/profile`, { token });
    expect(profFull.status).toBe(200);
    expect(profFull.json.completeness.completenessPercent).toBe(100);
    expect(profFull.json.googleMapsUrl).toBe("https://www.google.com/maps?q=24.3745,88.6042");

    // 3. Steps 2-3 left completely empty -> still succeeds, lower completeness
    const min = await call("POST", "/v1/merchant/clients/full", {
      token,
      body: {
        pppoeUsername: "wizard_min_1",
        pppoePassword: "pw1234",
        name: "Wizard Minimal User",
        phone: "+8801711223355",
        packageId: seed.packageIds[0],
        expireDate: "2026-12-20", connectionDate: "2026-11-01",
      },
    });
    expect(min.status).toBe(201);

    const profMin = await call("GET", `/v1/merchant/clients/${min.json.id}/profile`, { token });
    expect(profMin.json.completeness.completenessPercent).toBe(0);

    // 4. Collector without clients.create cannot use wizard
    const colHash = await hashPassword("Collector!2026");
    await tenantTx(db.admin, { tenantId: seed.tenantId }, (tx) => tx`
      INSERT INTO users (tenant_id, branch_id, email, name, role, password_hash)
      VALUES (${seed.tenantId}, ${seed.branchId}, 'col@wiz.test', 'Collector', 'collector', ${colHash})`);
    const cLogin = await call("POST", "/v1/auth/login", { body: { email: "col@wiz.test", password: "Collector!2026" } });
    const denied = await call("POST", "/v1/merchant/clients/full", {
      token: cLogin.json.token,
      body: {
        pppoeUsername: "wizard_denied",
        pppoePassword: "pw1234",
        name: "Denied",
        phone: "+8801711223366",
        packageId: seed.packageIds[0],
        expireDate: "2026-12-20", connectionDate: "2026-11-01",
      },
    });
    expect(denied.status).toBe(403);
  });
});

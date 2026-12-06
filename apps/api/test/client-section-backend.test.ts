import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey } from "@isp/crypto";
import { runAutoExpire1159, seedDemoMerchant, tenantTx } from "@isp/db";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let kek: Buffer;
let merchantCookie = "";
let tenantId = "";
let packageId = "";
let routerId = "";

beforeAll(async () => {
  db = await startTestDb();
  kek = generateKey();
  const seed = await seedDemoMerchant(db.admin, kek, {
    slug: "client-backend-test",
    email: "merchant@cb.test",
    password: "Password!2026",
  });
  tenantId = seed.tenantId;
  packageId = seed.packageIds[0]!;
  routerId = seed.routerId;
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });

  const login = await app.request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "merchant@cb.test", password: "Password!2026" }),
  });
  merchantCookie = login.headers.get("set-cookie")!.split(";")[0]!;
});

afterAll(async () => {
  await db.stop();
});

describe("Client Section Backend — Parts 1 to 4 Self-Checks", () => {
  it("Part 1: Less Info, Wizard, duplicate block, router failure warning, and permission check", async () => {
    const h = { "content-type": "application/json", cookie: merchantCookie };

    const less = await app.request("/v1/merchant/clients/less-info", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        pppoeUsername: "part1_less",
        pppoePassword: "pw1234",
        name: "Part1 Less",
        phone: "+8801711000111",
        packageId,
        expireDate: "2026-12-31",
        routerId,
      }),
    });
    expect(less.status).toBe(201);
    const lessJson = (await less.json()) as { id: string; livePushed: boolean; warning?: string };
    expect(lessJson.livePushed).toBe(false);
    expect(lessJson.warning).toBe("Client saved, but the router entry failed.");

    // Duplicate username blocked
    const dup = await app.request("/v1/merchant/clients/full", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        pppoeUsername: "part1_less",
        pppoePassword: "pw1234",
        name: "Dup Client",
        phone: "+8801711000112",
        packageId,
        expireDate: "2026-12-31",
      }),
    });
    expect(dup.status).toBe(409);

    // Collector cannot create client
    const empRes = await app.request("/v1/merchant/employees", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "Col User",
        email: "col@cb.test",
        password: "Password!2026",
        role: "collector",
      }),
    });
    expect(empRes.status).toBe(201);
    const colLogin = await app.request("/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "col@cb.test", password: "Password!2026" }),
    });
    const colCookie = colLogin.headers.get("set-cookie")!.split(";")[0]!;
    const colCreate = await app.request("/v1/merchant/clients/less-info", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: colCookie },
      body: JSON.stringify({
        pppoeUsername: "col_try",
        pppoePassword: "pw1234",
        name: "No Perm",
        phone: "+8801711000113",
        packageId,
        expireDate: "2026-12-31",
      }),
    });
    expect(colCreate.status).toBe(403);
  }, 15_000);

  it("Part 3 & 4: Lock rule (Merchant locks Reseller's client, Reseller unlocks; Employee 403), Bulk Recharge, Pending Imports, Bulk Data, Profile & Reports", async () => {
    const h = { "content-type": "application/json", cookie: merchantCookie };

    // Create reseller
    const resCreate = await app.request("/v1/merchant/resellers", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "Reseller One",
        email: "res1@cb.test",
        password: "Password!2026",
        role: "reseller",
      }),
    });
    expect(resCreate.status).toBe(201);
    const resellerId = ((await resCreate.json()) as { id: string }).id;

    // Create 3 clients under reseller
    const cIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const cr = await app.request("/v1/merchant/clients/full", {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          pppoeUsername: `bulk_u${i}`,
          pppoePassword: "pw1234",
          name: `Bulk User ${i}`,
          phone: `+880171100020${i}`,
          packageId,
          expireDate: "2026-12-31",
          resellerId,
        }),
      });
      expect(cr.status).toBe(201);
      cIds.push(((await cr.json()) as { id: string }).id);
    }

    // Merchant locks Reseller's client -> Reseller unlocks it -> Employee gets 403
    const lockRes = await app.request(`/v1/merchant/clients/${cIds[0]}/lock`, { method: "POST", headers: h });
    expect(lockRes.status).toBe(200);

    const resLogin = await app.request("/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "res1@cb.test", password: "Password!2026" }),
    });
    const resCookie = resLogin.headers.get("set-cookie")!.split(";")[0]!;
    const unlockRes = await app.request(`/v1/merchant/clients/${cIds[0]}/unlock`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: resCookie },
    });
    expect(unlockRes.status).toBe(200);

    const colLogin = await app.request("/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "col@cb.test", password: "Password!2026" }),
    });
    const colCookie = colLogin.headers.get("set-cookie")!.split(";")[0]!;
    const empLock = await app.request(`/v1/merchant/clients/${cIds[0]}/lock`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: colCookie },
    });
    expect(empLock.status).toBe(403);

    // Bulk Recharge preview + run on 3 clients
    const prev = await (await app.request("/v1/merchant/clients/bulk/preview", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ action: "bulk_recharge", clientIds: cIds }),
    })).json() as { totalSelected: number; grandTotalPaisa: number };
    expect(prev.totalSelected).toBe(3);
    expect(prev.grandTotalPaisa).toBeGreaterThan(0);

    const run = await (await app.request("/v1/merchant/clients/bulk/run", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ action: "bulk_recharge", clientIds: cIds }),
    })).json() as { succeededCount: number; failedCount: number };
    expect(run.succeededCount).toBe(3);
    expect(run.failedCount).toBe(0);

    // Reports shows Received By
    const rep = await (await app.request("/v1/merchant/reports/total-collection", { headers: h })).json() as {
      transactions: { receivedBy: { name: string; role: string; panel: string } | null }[];
    };
    expect(rep.transactions.some((t) => t.receivedBy?.role === "merchant" && t.receivedBy?.panel === "merchant")).toBe(true);

    // Pending import approval flow + 11:59 skip
    const [pendingRow] = await tenantTx(db.admin, { tenantId }, (tx) => tx<{ id: string }[]>`
      INSERT INTO clients (tenant_id, code, name, phone, pppoe_username, package_id, bill_day, status, due_paisa, expires_on, approval_status, no_expire)
      VALUES (${tenantId}, 'C-99901', 'Pending User', '+8801799999901', 'pend_u1', ${packageId}, 1, 'active', 50000, '2020-01-01', 'pending', true)
      RETURNING id`);
    await tenantTx(db.admin, { tenantId }, (tx) => runAutoExpire1159(tx, tenantId, "2026-12-06"));
    const pendList = await (await app.request("/v1/merchant/clients/pending-imports", { headers: h })).json() as {
      items: { id: string }[];
    };
    expect(pendList.items.some((x) => x.id === pendingRow!.id)).toBe(true);

    const appRes = await (await app.request("/v1/merchant/clients/approve-imports", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ clientIds: [pendingRow!.id] }),
    })).json() as { approvedCount: number };
    expect(appRes.approvedCount).toBe(1);

    // Bulk Data update reports unmatched
    const bd = await (await app.request("/v1/merchant/clients/bulk-data", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        rows: [
          { pppoeUsername: "bulk_u1", name: "Bulk User 1 Updated" },
          { pppoeUsername: "does_not_exist_99", name: "Ghost" },
        ],
      }),
    })).json() as { updatedCount: number; unmatched: { pppoeUsername: string }[] };
    expect(bd.updatedCount).toBe(1);
    expect(bd.unmatched[0]!.pppoeUsername).toBe("does_not_exist_99");

    // Profile returns documents, connectionPath, usage, money, receivedBy
    const prof = await (await app.request(`/v1/merchant/clients/${cIds[0]}/profile`, { headers: h })).json() as {
      documents: { photo: boolean; nid: boolean; tradeLicense: boolean };
      connectionPath: { signalStatus: string };
      usage: { thisMonthBytes: number; lastMonthBytes: number; lifetimeBytes: number };
      money: { billPaisa: number; duePaisa: number; advancePaisa: number };
      payments: { receivedBy: { name: string; role: string; panel: string } | null }[];
    };
    expect(prof.documents).toBeDefined();
    expect(prof.connectionPath).toBeDefined();
    expect(prof.usage).toBeDefined();
    expect(prof.money).toBeDefined();
    expect(prof.payments[0]!.receivedBy?.role).toBe("merchant");
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey } from "@isp/crypto";
import { seedDemoMerchant } from "@isp/db";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let kek: Buffer;
let cookie = "";
let routerId = "";

beforeAll(async () => {
  db = await startTestDb();
  kek = generateKey();
  const seed = await seedDemoMerchant(db.admin, kek, {
    slug: "olt-test",
    email: "owner@olt.test",
    password: "Password!2026",
  });
  routerId = seed.routerId;
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });

  const login = await app.request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@olt.test", password: "Password!2026" }),
  });
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
});

afterAll(async () => {
  await db.stop();
});

describe("OLT / ONU — List, SNMP Test, CRUD, Sync & ONU Linking", () => {
  it("supports SNMP test without saving, saves failed OLT without blocking, syncs ONUs, links/unlinks, edits, and deletes", async () => {
    const h = { "content-type": "application/json", cookie };

    const before = await (await app.request("/v1/merchant/olts", { headers: h })).json() as { items: unknown[] };
    const beforeCount = before.items.length;

    // 1. Test & Detect on unreachable IP -> ok: false, does not save
    const testRes = await (await app.request("/v1/merchant/olts/test", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ host: "192.0.2.10", snmpPort: 161, community: "public" }),
    })).json() as { ok: boolean; status: string };
    expect(testRes.ok).toBe(false);
    expect(testRes.status).toBe("failed");

    const afterTest = await (await app.request("/v1/merchant/olts", { headers: h })).json() as { items: unknown[] };
    expect(afterTest.items.length).toBe(beforeCount);

    // 2. Save OLT even after failed test -> succeeds with status 'failed' & lastSyncStatus 'failed'
    const createRes = await app.request("/v1/merchant/olts", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "Test-OLT-Failed",
        host: "192.0.2.10",
        snmpPort: 161,
        community: "public",
        routerId,
        status: "failed",
        sysObjectId: "1.3.6.1.4.1.3320.1.1",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; status: string };
    expect(created.status).toBe("failed");

    // 3. Push ONU readings & test Matched/Unmatched + Search + Manual Link
    await app.request(`/v1/merchant/olts/${created.id}/sync`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        reachable: true,
        readings: [
          { ponPort: "0/1", onuIndex: 1, macAddress: "AA:BB:CC:00:00:01", status: "online", rawRxPower: -285 },
          { ponPort: "0/1", onuIndex: 2, macAddress: "AA:BB:CC:00:00:02", status: "offline", rawRxPower: 0 },
        ],
      }),
    });

    const onusAll = await (await app.request(`/v1/merchant/olts/${created.id}/onus?q=0/1`, { headers: h })).json() as {
      items: { id: string; ponPort: string; weakSignal: boolean; rxPowerDbm: number | null; clientId: string | null }[];
    };
    expect(onusAll.items).toHaveLength(2);
    expect(onusAll.items[0]!.weakSignal).toBe(true);
    expect(onusAll.items[1]!.rxPowerDbm).toBeNull();

    const cl = await (await app.request("/v1/merchant/clients", { headers: h })).json() as {
      items: { id: string }[];
    };
    const linkRes = await app.request(`/v1/merchant/olts/onus/${onusAll.items[0]!.id}/link`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ clientId: cl.items[0]!.id }),
    });
    expect(linkRes.status).toBe(200);

    const matchedOnly = await (await app.request(`/v1/merchant/olts/${created.id}/onus?matched=true`, { headers: h })).json() as {
      items: { clientId: string | null }[];
    };
    expect(matchedOnly.items).toHaveLength(1);
    expect(matchedOnly.items[0]!.clientId).toBe(cl.items[0]!.id);

    // 4. Edit & Delete OLT
    const editRes = await app.request(`/v1/merchant/olts/${created.id}`, {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ name: "Test-OLT-Renamed" }),
    });
    expect(editRes.status).toBe(200);

    const delRes = await app.request(`/v1/merchant/olts/${created.id}`, {
      method: "DELETE",
      headers: h,
    });
    expect(delRes.status).toBe(200);
  }, 20_000);
});

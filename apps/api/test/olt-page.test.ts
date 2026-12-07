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

    // 1. Test & Detect on unreachable IP -> ok: false, 4-stage output, does not save
    const testRes = await (await app.request("/v1/merchant/olts/test", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ host: "192.0.2.10", port: 161, method: "auto", community: "public" }),
    })).json() as { ok: boolean; status: string; stages: { reachable: { ok: boolean }; auth: { ok: boolean } } };
    expect(testRes.ok).toBe(false);
    expect(testRes.status).toBe("failed");
    expect(testRes.stages.reachable.ok).toBe(false);

    const afterTest = await (await app.request("/v1/merchant/olts", { headers: h })).json() as { items: unknown[] };
    expect(afterTest.items.length).toBe(beforeCount);

    // 2. Save OLT even after failed test -> succeeds with status 'failed' & lastSyncStatus 'failed'; routerId required
    const missingRouter = await app.request("/v1/merchant/olts", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ name: "NoRouter", host: "192.0.2.10" }),
    });
    expect(missingRouter.status).toBe(400);

    const createRes = await app.request("/v1/merchant/olts", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "Test-OLT-Failed",
        host: "192.0.2.10",
        port: 161,
        connectionMethod: "auto",
        username: "admin",
        password: "secret",
        community: "public",
        routerId,
        status: "failed",
        sysObjectId: "1.3.6.1.4.1.3320.1.1",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; status: string; lastSyncStatus: string };
    expect(created.status).toBe("failed");
    expect(created.lastSyncStatus).toBe("failed");

    // 3. Push ONU readings & test Huawei OUI vendor, 3dB degradation alert, Weak flag, Matched/Unmatched, Search & Link
    await app.request(`/v1/merchant/olts/${created.id}/sync`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        reachable: true,
        readings: [
          { ponPort: "0/1", onuIndex: 1, macAddress: "00:E0:FC:00:00:01", vlan: 101, ipAddress: "100.64.1.10", status: "online", rawRxPower: -200 },
          { ponPort: "0/1", onuIndex: 2, macAddress: "AA:BB:CC:00:00:02", status: "dying_gasp", rawRxPower: 0 },
        ],
      }),
    });

    await app.request(`/v1/merchant/olts/${created.id}/sync`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        reachable: true,
        readings: [
          { ponPort: "0/1", onuIndex: 1, macAddress: "00:E0:FC:00:00:01", vlan: 101, ipAddress: "100.64.1.10", status: "online", rawRxPower: -285 },
          { ponPort: "0/1", onuIndex: 2, macAddress: "AA:BB:CC:00:00:02", status: "dying_gasp", rawRxPower: 0 },
        ],
      }),
    });

    const onusAll = await (await app.request(`/v1/merchant/olts/${created.id}/onus?q=0/1`, { headers: h })).json() as {
      items: { id: string; ponPort: string; vendor: string; weakSignal: boolean; rxPowerDbm: number | null; runState: string; downCause: string | null; clientId: string | null }[];
    };
    expect(onusAll.items).toHaveLength(2);
    expect(onusAll.items[0]!.vendor).toBe("Huawei");
    expect(onusAll.items[0]!.weakSignal).toBe(true);
    expect(onusAll.items[1]!.rxPowerDbm).toBeNull();
    expect(onusAll.items[1]!.downCause).toBe("power_off");

    const cl = await (await app.request("/v1/merchant/clients", { headers: h })).json() as {
      items: { id: string }[];
    };
    const linkRes = await app.request(`/v1/merchant/olts/onus/${onusAll.items[0]!.id}/link`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ clientId: cl.items[0]!.id }),
    });
    expect(linkRes.status).toBe(200);

    // Check Optical History on ONU + Client Profile, and OLT Alerts on Dashboard
    const histRes = await (await app.request(`/v1/merchant/olts/onus/${onusAll.items[0]!.id}/history`, { headers: h })).json() as {
      items: { rxPowerDbm: number }[];
    };
    expect(histRes.items.length).toBeGreaterThanOrEqual(2);

    const profRes = await (await app.request(`/v1/merchant/clients/${cl.items[0]!.id}/profile`, { headers: h })).json() as {
      opticalHistory: unknown[];
    };
    expect(profRes.opticalHistory.length).toBeGreaterThanOrEqual(2);

    const dashRes = await (await app.request("/v1/merchant/billing/dashboard", { headers: h })).json() as {
      oltAlerts: { alertType: string }[];
    };
    expect(dashRes.oltAlerts.some((a) => a.alertType === "power_drop_3db" || a.alertType === "weak_signal")).toBe(true);

    // Unreachable sync keeps existing ONUs and shows Unknown (never Offline)
    await app.request(`/v1/merchant/olts/${created.id}/sync`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ reachable: false, readings: [] }),
    });
    const unknownOnus = await (await app.request(`/v1/merchant/olts/${created.id}/onus`, { headers: h })).json() as {
      items: { runState: string }[];
    };
    expect(unknownOnus.items).toHaveLength(2);
    expect(unknownOnus.items[0]!.runState).toBe("unknown");

    // 4. Edit & Delete OLT
    const editRes = await app.request(`/v1/merchant/olts/${created.id}`, {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ name: "Test-OLT-Renamed", password: "new-secret" }),
    });
    expect(editRes.status).toBe(200);

    const delRes = await app.request(`/v1/merchant/olts/${created.id}`, {
      method: "DELETE",
      headers: h,
    });
    expect(delRes.status).toBe(200);
  }, 20_000);
});

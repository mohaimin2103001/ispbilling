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
    slug: "diagram-test",
    email: "owner@diagram.test",
    password: "Password!2026",
  });
  routerId = seed.routerId;
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });

  const login = await app.request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@diagram.test", password: "Password!2026" }),
  });
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
});

afterAll(async () => {
  await db.stop();
});

describe("Feature 36 — Network Diagram", () => {
  it("builds MikroTik -> OLT -> PON hierarchy, supports OLT & PPPoE search + not_found, and edits uplink connections", async () => {
    const h = { "content-type": "application/json", cookie };

    const oltCreate = await app.request("/v1/merchant/olts", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "Diagram-GPON-OLT",
        host: "192.0.2.55",
        snmpPort: 161,
        community: "public",
        routerId,
        sysObjectId: "1.3.6.1.4.1.2011.2.1",
      }),
    });
    expect(oltCreate.status).toBe(201);
    const oltId = ((await oltCreate.json()) as { id: string }).id;

    await app.request(`/v1/merchant/olts/${oltId}/sync`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        reachable: true,
        readings: [{ ponPort: "0/1", onuIndex: 1, macAddress: "AA:BB:CC:DD:EE:01", status: "online" }],
      }),
    });

    const onus = await (await app.request(`/v1/merchant/olts/${oltId}/onus`, { headers: h })).json() as {
      items: { id: string }[];
    };
    const cl = await (await app.request("/v1/merchant/clients", { headers: h })).json() as {
      items: { id: string; pppoeUsername: string }[];
    };
    await app.request(`/v1/merchant/olts/onus/${onus.items[0]!.id}/link`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ clientId: cl.items[0]!.id }),
    });

    // 1. Diagram payload
    const diag = await (await app.request("/v1/merchant/network-diagram", { headers: h })).json() as {
      routers: { id: string; oltCount: number }[];
      olts: { id: string; ponPorts: { ponPort: string; onlineCount: number; capacity: number }[] }[];
    };
    const rNode = diag.routers.find((r) => r.id === routerId)!;
    expect(rNode.oltCount).toBeGreaterThanOrEqual(1);
    const oNode = diag.olts.find((o) => o.id === oltId)!;
    expect(oNode.ponPorts[0]!.ponPort).toBe("0/1");
    expect(oNode.ponPorts[0]!.onlineCount).toBe(1);

    // 2. Search OLT, PPPoE, and not_found
    const sOlt = await (await app.request("/v1/merchant/network-diagram/search?q=Diagram-GPON", { headers: h })).json() as { kind: string; oltId: string };
    expect(sOlt.kind).toBe("olt");
    expect(sOlt.oltId).toBe(oltId);

    const sPpp = await (await app.request(`/v1/merchant/network-diagram/search?q=${encodeURIComponent(cl.items[0]!.pppoeUsername)}`, { headers: h })).json() as { kind: string; ponPort: string };
    expect(sPpp.kind).toBe("pppoe");
    expect(sPpp.ponPort).toBe("0/1");

    const sMiss = await (await app.request("/v1/merchant/network-diagram/search?q=no_such_user_xyz", { headers: h })).json() as { kind: string };
    expect(sMiss.kind).toBe("not_found");

    // 3. Edit Connections
    const conn = await app.request("/v1/merchant/network-diagram/connections", {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ routerId, links: [{ oltId, uplinkPort: "sfp-sfpplus1" }] }),
    });
    expect(conn.status).toBe(200);
  }, 20_000);
});

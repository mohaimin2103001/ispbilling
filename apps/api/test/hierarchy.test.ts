import { generateKey } from "@isp/crypto";
import { seedDemoMerchant } from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let kek: Buffer;
let token = "";
let seed: Awaited<ReturnType<typeof seedDemoMerchant>>;

beforeAll(async () => {
  db = await startTestDb();
  kek = generateKey();
  seed = await seedDemoMerchant(db.admin, kek, {
    slug: "hier-test",
    email: "owner@hier.test",
    password: "Password!2026",
  });
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  const login = await app.request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@hier.test", password: "Password!2026" }),
  });
  token = ((await login.json()) as { token: string }).token;
});

afterAll(async () => {
  await db.stop();
});

async function call(method: string, path: string, body?: unknown, tok = token, extraHeaders?: Record<string, string>) {
  const headers: Record<string, string> = { Authorization: `Bearer ${tok}`, ...extraHeaders };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await app.request(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

describe("POP / Zone / Area — Hierarchy Integrity, Uniqueness, Delete Guards, Rollups & Client Path", () => {
  it("enforces parent uniqueness, delete guards with counts, moves, renames, rollups, branch filter & client cascading", async () => {
    const ov0 = (await call("GET", "/v1/merchant/hierarchy/overview")).json as {
      branches: { id: string; name: string }[];
      summary: { totalPops: number; totalZones: number; totalAreas: number; clientsMapped: number };
    };
    const mainBranchId = ov0.branches[0]!.id;

    // 0. Collector permission denied
    await call("POST", "/v1/merchant/employees", {
      name: "Collector H",
      email: "col@hier.test",
      password: "Password!2026",
      role: "collector",
    });
    const colTok = ((await call("POST", "/v1/auth/login", { email: "col@hier.test", password: "Password!2026" })).json as { token: string }).token;
    expect((await call("GET", "/v1/merchant/hierarchy/overview", undefined, colTok)).status).toBe(403);
    expect((await call("POST", "/v1/merchant/hierarchy/pops", { branchId: mainBranchId, name: "Blocked POP" }, colTok)).status).toBe(403);

    // 1. Create Branch 2, POPs, Zones, Areas + test duplicate rules
    const b2 = (await call("POST", "/v1/merchant/hierarchy/branches", { name: "Natore Branch" })).json as { id: string };
    const p1 = await call("POST", "/v1/merchant/hierarchy/pops", { branchId: mainBranchId, name: "Paba POP", note: "Core node" });
    expect(p1.status).toBe(201);
    const p1Id = (p1.json as { id: string }).id;

    // Duplicate case-insensitive inside same branch blocked (409)
    expect((await call("POST", "/v1/merchant/hierarchy/pops", { branchId: mainBranchId, name: "paba pop" })).status).toBe(409);
    // Same POP name under a different Branch allowed
    const p2 = await call("POST", "/v1/merchant/hierarchy/pops", { branchId: b2.id, name: "Paba POP" });
    expect(p2.status).toBe(201);
    const p2Id = (p2.json as { id: string }).id;

    const z1 = await call("POST", "/v1/merchant/hierarchy/zones", { popId: p1Id, name: "Katakhali Zone" });
    expect(z1.status).toBe(201);
    const z1Id = (z1.json as { id: string }).id;
    expect((await call("POST", "/v1/merchant/hierarchy/zones", { popId: p1Id, name: "katakhali zone" })).status).toBe(409);

    const z2 = await call("POST", "/v1/merchant/hierarchy/zones", { popId: p1Id, name: "Harian Zone" });
    expect(z2.status).toBe(201);
    const z2Id = (z2.json as { id: string }).id;

    // Area under z1 vs duplicate in same zone vs same name under different zone z2 of same POP
    const a1 = await call("POST", "/v1/merchant/hierarchy/areas", { zoneId: z1Id, name: "Bazar Area" });
    expect(a1.status).toBe(201);
    const a1Id = (a1.json as { id: string; popId: string }).id;
    expect((a1.json as { popId: string }).popId).toBe(p1Id);
    expect((await call("POST", "/v1/merchant/hierarchy/areas", { zoneId: z1Id, name: "bazar area" })).status).toBe(409);
    expect((await call("POST", "/v1/merchant/hierarchy/areas", { zoneId: z2Id, name: "Bazar Area" })).status).toBe(201);

    // 2. Delete guards block when children exist
    const delPopBlocked = await call("DELETE", `/v1/merchant/hierarchy/pops/${p1Id}`);
    expect(delPopBlocked.status).toBe(409);
    expect((delPopBlocked.json as { title?: string }).title ?? "").toMatch(/Zones/i);
    const delZoneBlocked = await call("DELETE", `/v1/merchant/hierarchy/zones/${z1Id}`);
    expect(delZoneBlocked.status).toBe(409);
    expect((delZoneBlocked.json as { title?: string }).title ?? "").toMatch(/Areas/i);

    // 3. Create Client assigned to (p1Id, z1Id, a1Id) and pay ৳500
    const pkgs = ((await call("GET", "/v1/merchant/packages")).json as { items: { id: string }[] }).items;
    const clRes = await call("POST", "/v1/merchant/clients/full", {
      pppoeUsername: "hier_user_1",
      pppoePassword: "pw123456",
      packageId: pkgs[0]!.id,
      expireDate: "2026-12-28", connectionDate: "2026-11-01",
      name: "Hier Client",
      phone: "+8801711009911",
      popId: p1Id,
      zoneId: z1Id,
      areaId: a1Id,
    });
    expect(clRes.status).toBe(201);
    const clientId = (clRes.json as { id: string }).id;

    await call("POST", `/v1/merchant/clients/${clientId}/due`, { amountTaka: 300 });
    const payRes = await call(
      "POST",
      "/v1/merchant/billing/collect-v2",
      { clientId, amountTaka: 500, method: "cash" },
      token,
      { "idempotency-key": "hier-pay-1" },
    );
    expect(payRes.status).toBe(201);

    // Verify rollups across Area -> Zone -> POP agree 100%
    const ov1 = (await call("GET", "/v1/merchant/hierarchy/overview")).json as {
      summary: { clientsMapped: number };
      pops: { id: string; clientCount: number; totalCollectionPaisa: number; totalDuePaisa: number }[];
      zones: { id: string; clientCount: number; totalCollectionPaisa: number; totalDuePaisa: number }[];
      areas: { id: string; clientCount: number; totalCollectionPaisa: number; totalDuePaisa: number }[];
    };
    expect(ov1.summary.clientsMapped).toBe(ov0.summary.clientsMapped + 1);
    const popStat = ov1.pops.find((x) => x.id === p1Id)!;
    const zoneStat = ov1.zones.find((x) => x.id === z1Id)!;
    const areaStat = ov1.areas.find((x) => x.id === a1Id)!;
    expect(areaStat.clientCount).toBe(1);
    expect(zoneStat.clientCount).toBe(1);
    expect(popStat.clientCount).toBe(1);
    expect(areaStat.totalCollectionPaisa).toBe(50000);
    expect(zoneStat.totalCollectionPaisa).toBe(50000);
    expect(popStat.totalCollectionPaisa).toBe(50000);

    // 4. Client Profile shows full path & Client List filters by POP, Zone, Area
    const prof1 = (await call("GET", `/v1/merchant/clients/${clientId}/profile`)).json as {
      client: { branchName: string; popName: string; zoneName: string; areaName: string };
    };
    expect(prof1.client.popName).toBe("Paba POP");
    expect(prof1.client.zoneName).toBe("Katakhali Zone");
    expect(prof1.client.areaName).toBe("Bazar Area");

    const byPop = ((await call("GET", `/v1/merchant/clients?popId=${p1Id}`)).json as { items: { id: string }[] }).items;
    const byZone = ((await call("GET", `/v1/merchant/clients?zoneId=${z1Id}`)).json as { items: { id: string }[] }).items;
    const byArea = ((await call("GET", `/v1/merchant/clients?areaId=${a1Id}`)).json as { items: { id: string }[] }).items;
    expect(byPop.some((x) => x.id === clientId)).toBe(true);
    expect(byZone.some((x) => x.id === clientId)).toBe(true);
    expect(byArea.some((x) => x.id === clientId)).toBe(true);

    // 5. Move z1 to p2Id (Natore Branch) & rename Area -> client full path updates & rollup moves to p2Id!
    await call("PATCH", `/v1/merchant/hierarchy/zones/${z1Id}`, { popId: p2Id, name: "Katakhali Moved" });
    await call("PATCH", `/v1/merchant/hierarchy/areas/${a1Id}`, { name: "Bazar Renamed" });

    const prof2 = (await call("GET", `/v1/merchant/clients/${clientId}/profile`)).json as {
      client: { branchName: string; popName: string; zoneName: string; areaName: string };
    };
    expect(prof2.client.branchName).toBe("Natore Branch");
    expect(prof2.client.popName).toBe("Paba POP");
    expect(prof2.client.zoneName).toBe("Katakhali Moved");
    expect(prof2.client.areaName).toBe("Bazar Renamed");

    // Branch filter scopes to Natore Branch
    const natoreOv = (await call("GET", `/v1/merchant/hierarchy/overview?branchId=${b2.id}`)).json as {
      pops: { id: string; clientCount: number }[];
      summary: { clientsMapped: number };
    };
    expect(natoreOv.pops).toHaveLength(1);
    expect(natoreOv.pops[0]!.clientCount).toBe(1);
    expect(natoreOv.summary.clientsMapped).toBe(1);

    // 6. Delete guard on Area with client -> blocks (409); transfer client out -> delete Area succeeds
    expect((await call("DELETE", `/v1/merchant/hierarchy/areas/${a1Id}`)).status).toBe(409);
    await call("POST", `/v1/merchant/clients/${clientId}/transfer`, { popId: p1Id, zoneId: z2Id, reason: "Reassign" });
    expect((await call("DELETE", `/v1/merchant/hierarchy/areas/${a1Id}`)).status).toBe(200);
    expect((await call("DELETE", `/v1/merchant/hierarchy/zones/${z1Id}`)).status).toBe(200);
    expect((await call("DELETE", `/v1/merchant/hierarchy/pops/${p2Id}`)).status).toBe(200);
  });
});

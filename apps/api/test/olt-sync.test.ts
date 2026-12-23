import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey } from "@isp/crypto";
import { pollTenantOlts, seedDemoMerchant } from "@isp/db";
import { createApp } from "../src/app.js";
import { bdcom, CPE1, FAKE_OLTS, startFakeOlt, vsolType2, type FakeOlt } from "../../../packages/db/test/fake-olt.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let cookie = "";
let routerId = "";
let tenantId = "";
let kek: Buffer;
const running: FakeOlt[] = [];

const call = async (path: string, method = "GET", body?: unknown) => {
  const res = await app.request(`/v1/merchant${path}`, {
    method,
    headers: { "content-type": "application/json", cookie },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
};
const boot = async (rows: Parameters<typeof startFakeOlt>[0]) => {
  const o = await startFakeOlt(rows);
  running.push(o);
  return o;
};
const add = (name: string, o: FakeOlt, extra: object = {}) =>
  call("/olts", "POST", { name, host: "127.0.0.1", port: o.port, connectionMethod: "snmp", community: "public", routerId, ...extra });

beforeAll(async () => {
  db = await startTestDb();
  kek = generateKey();
  const seed = await seedDemoMerchant(db.admin, kek, { slug: "olt-sync", email: "owner@oltsync.test", password: "Password!2026" });
  routerId = seed.routerId;
  tenantId = seed.tenantId;
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  const login = await app.request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@oltsync.test", password: "Password!2026" }),
  });
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
});
afterAll(async () => {
  await Promise.all(running.map((o) => o.stop()));
  await db.stop();
});

describe("OLT sync reads real ONU data", () => {
  it("adding any supported brand fills the ONU list at once", async () => {
    for (const [key, rows] of Object.entries(FAKE_OLTS)) {
      const o = await boot(rows());
      const made = await add(`olt-${key}`, o);
      expect(made.status).toBe(201);
      expect(made.json).toMatchObject({ status: "online", lastSyncStatus: "done", found: 3 });
      const onus = (await call(`/olts/${made.json.id}/onus`)).json.items;
      expect(onus).toHaveLength(3);
      expect(onus[0]).toMatchObject({ ponPort: "0/1", onuIndex: 1, status: "online", rxPowerDbm: -21.5, routerMac: CPE1 });
      const row = (await call("/olts")).json.items.find((x: { id: string }) => x.id === made.json.id);
      expect(row).toMatchObject({ detectedDriver: key, totalOnus: 3, onlineOnus: 1, ponPortsCount: 2 });
    }
  }, 60_000);

  it("Test & Detect shows the ONU count without saving", async () => {
    const o = await boot(bdcom());
    const before = (await call("/olts")).json.items.length;
    const res = await call("/olts/test", "POST", { host: "127.0.0.1", port: o.port, method: "snmp", community: "public" });
    expect(res.json).toMatchObject({ ok: true, brand: "BDCOM EPON", onuCount: 3, stages: { onus: { ok: true, count: 3 } } });
    expect((await call("/olts")).json.items).toHaveLength(before);
  });

  it("links the ONU to the client whose router is behind it, even behind a switch", async () => {
    const [client] = await db.admin<{ id: string }[]>`
      UPDATE clients SET last_caller_id_mac = ${CPE1.toLowerCase()} WHERE id = (SELECT id FROM clients WHERE tenant_id = ${tenantId} LIMIT 1) RETURNING id`;
    const rows = bdcom();
    rows["1.3.6.1.2.1.17.7.1.2.2.1.2.120.2.2.2.2.2.2"] = 5; // another device on the same ONU, listed first
    const o = await boot(rows);
    const made = await add("switch-olt", o);
    const [onu] = (await call(`/olts/${made.json.id}/onus?q=${CPE1}`)).json.items;
    expect(onu).toMatchObject({ clientId: client!.id, routerMac: expect.stringMatching(/10:20:30:40:50:01/i) });
    expect(onu.cpeMacs).toHaveLength(2);
  });

  it("an ONU removed from the OLT goes offline, and an unreachable OLT keeps its list", async () => {
    const o = await boot(vsolType2());
    const made = await add("shrinking", o);
    const id = made.json.id as string;
    for (const key of [...o.table.keys()]) if (/\.1\.1$/.test(key) && key.includes("37950")) o.table.delete(key);
    o.table.set("1.3.6.1.2.1.31.1.1.1.1.33", "PON1/ONU2");
    const again = await call(`/olts/${id}/sync-now`, "POST");
    expect(again.json).toMatchObject({ ok: true, found: 2, goneCount: 1 });
    const onus = (await call(`/olts/${id}/onus`)).json.items;
    expect(onus.find((x: { onuIndex: number; ponPort: string }) => x.ponPort === "0/1" && x.onuIndex === 1)).toMatchObject({ status: "offline", offlineReason: "not_on_olt", rxPowerDbm: null });

    o.options.silent = true;
    const down = await call(`/olts/${id}/sync-now`, "POST");
    expect(down.json).toMatchObject({ ok: false, status: "offline", reasonKey: "unreachable" });
    expect((await call(`/olts/${id}/onus`)).json.items).toHaveLength(3);
  }, 20_000);

  it("a wrong type picked by hand is reported and keeps the good data", async () => {
    const o = await boot(vsolType2());
    const made = await add("wrong-type", o);
    const id = made.json.id as string;
    await call(`/olts/${id}`, "PATCH", { driver: "bdcom_epon" });
    const res = await call(`/olts/${id}/sync-now`, "POST");
    expect(res.json).toMatchObject({ ok: false, status: "online", reasonKey: "onu_table_empty" });
    const row = (await call("/olts")).json.items.find((x: { id: string }) => x.id === id);
    expect(row).toMatchObject({ status: "online", lastSyncStatus: "failed", totalOnus: 3, onlineOnus: 1 });
  });

  it("long-dead ONUs raise no fibre-cut alarm, a fresh cut does", async () => {
    const V = "1.3.6.1.4.1.37950.1.1.5.12";
    const rows = vsolType2();
    for (let i = 10; i < 20; i++) rows[`${V}.1.29.1.5.1.${i}`] = `e0:e8:e6:00:01:${i}`;
    for (let i = 10; i < 14; i++) rows[`${V}.2.1.8.1.7.1.${i}`] = "-20.00";
    const o = await boot(rows);
    const id = (await add("cut-olt", o)).json.id as string;
    const cuts = () => db.admin`SELECT 1 FROM network_alerts WHERE olt_id = ${id} AND alert_type = 'fiber_cut' AND state = 'active'`;
    expect(await cuts()).toHaveLength(0);
    for (let i = 10; i < 14; i++) o.table.delete(`${V}.2.1.8.1.7.1.${i}`);
    await call(`/olts/${id}/sync-now`, "POST");
    expect(await cuts()).toHaveLength(1);
  });

  it("the scheduled poll covers every OLT and one dead OLT does not stop the rest", async () => {
    const all = (await call("/olts")).json.items.length;
    running[0]!.options.silent = true;
    const res = await pollTenantOlts(db.sql, tenantId, kek);
    expect(res).toHaveLength(all);
    expect(res.filter((r) => r.ok).length).toBeGreaterThanOrEqual(5);
    expect(res.some((r) => r.reasonKey === "unreachable")).toBe(true);
  }, 40_000);
});

import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey } from "@isp/crypto";
import { decodeRouterOsLength, encodeRouterOsSentence, isPrivateIpv4, pollTenantOlts, seedDemoMerchant } from "@isp/db";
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

/** A MikroTik that answers login, NAT list and ping. It fails the test if anything tries to change it. */
async function startNatRouter(nat: Record<string, string>[], pingWorks: () => boolean) {
  const commands: string[] = [];
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let words: string[] = [];
    sock.on("error", () => {});
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const len = decodeRouterOsLength(buf, 0);
        if (!len || buf.length < len.bytesRead + len.length) return;
        const word = buf.subarray(len.bytesRead, len.bytesRead + len.length).toString();
        buf = buf.subarray(len.bytesRead + len.length);
        if (word) { words.push(word); continue; }
        const [cmd = "", ...args] = words;
        words = [];
        commands.push(cmd);
        const wanted = args.find((x) => x.startsWith("?to-addresses="))?.slice(14);
        const rows = cmd.endsWith("nat/print") ? nat.filter((r) => r["to-addresses"] === wanted)
          : cmd === "/ping" ? [{ received: pingWorks() ? "2" : "0" }] : [];
        for (const r of rows) sock.write(encodeRouterOsSentence(["!re", ...Object.entries(r).map(([k, v]) => `=${k}=${v}`)]));
        sock.write(encodeRouterOsSentence(["!done"]));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as net.AddressInfo).port, commands, stop: () => server.close() };
}

describe("OLT behind a MikroTik", () => {
  it("knows which addresses are private", () => {
    expect(["192.168.168.38", "10.1.1.1", "172.16.0.1", "100.64.0.1"].every(isPrivateIpv4)).toBe(true);
    expect(["203.0.113.20", "172.32.0.1", "127.0.0.1", "olt.example.com"].some(isPrivateIpv4)).toBe(false);
  });

  it("finds the router's forward for a private address, saves it, and otherwise says what is missing", async () => {
    const olt = await boot(bdcom());
    let alive = true;
    const lan = "192.168.254.38";
    const rule = (port: number, extra: object = {}) => ({
      chain: "dstnat", action: "dst-nat", protocol: "udp", "dst-address": "127.0.0.1", "dst-port": String(port),
      "to-addresses": lan, "to-ports": "161", disabled: "false", ...extra,
    });
    const nat = [rule(1001, { protocol: "tcp", "to-ports": "80" }), rule(1, { disabled: "true" }), rule(olt.port)];
    const router = await startNatRouter(nat, () => alive);
    const made = await call("/routers", "POST", { name: "NAT-R", host: "127.0.0.1", apiPort: router.port, username: "api", password: "pw" });
    const under = { host: lan, port: olt.port, connectionMethod: "snmp", routerId: made.json.id };

    // Wrong community: the OLT is on, so say that, not "timed out"
    const wrong = await call("/olts", "POST", { ...under, name: "behind", community: "nope" });
    expect(wrong.json).toMatchObject({ lastSyncStatus: "failed", lastSyncReason: "olt_no_snmp_answer" });
    const id = wrong.json.id as string;

    // Testing from the edit form with the community left blank uses the saved one
    const form = { host: lan, port: olt.port, method: "snmp", routerId: made.json.id, oltId: id };
    expect((await call("/olts/test", "POST", form)).json).toMatchObject({ ok: false, reasonKey: "olt_no_snmp_answer" });
    expect((await call("/olts/test", "POST", { ...form, community: "public" })).json).toMatchObject({ ok: true, onuCount: 3, foundAt: { host: "127.0.0.1", port: olt.port } });

    // Right community: reached through the forward, and the working address is kept
    await call(`/olts/${id}`, "PATCH", { community: "public" });
    expect((await call(`/olts/${id}/sync-now`, "POST")).json).toMatchObject({ ok: true, found: 3 });
    const row = (await call("/olts")).json.items.find((x: { id: string }) => x.id === id);
    expect(row).toMatchObject({ host: "127.0.0.1", snmpPort: olt.port, status: "online", totalOnus: 3 });

    nat.length = 0;
    expect((await call("/olts/test", "POST", { ...form, community: "public" })).json).toMatchObject({ ok: false, reasonKey: "olt_needs_forward" });
    alive = false;
    expect((await call("/olts/test", "POST", { ...form, community: "public" })).json).toMatchObject({ ok: false, reasonKey: "olt_router_no_ping" });

    expect(new Set(router.commands)).toEqual(new Set(["/login", "/ip/firewall/nat/print", "/ping"]));
    router.stop();
    await call(`/olts/${id}`, "DELETE");
  }, 60_000);
});

describe("Laser information and ONU reboot", () => {
  const reset = "1.3.6.1.4.1.3320.101.10.1.1.29";
  const actions = async () =>
    (await db.admin<{ action: string }[]>`SELECT action FROM activity_log WHERE action LIKE 'onu.reboot%' ORDER BY created_at`).map((r) => r.action);

  it("shows everything about one ONU and restarts only that one, only when the OLT allows writing", async () => {
    const olt = await boot(bdcom());
    const id = (await add("laser", olt)).json.id as string;
    const onus = (await call(`/olts/${id}/onus`)).json.items as { id: string; ponPort: string; onuIndex: number }[];
    const at = (pon: string, index: number) => onus.find((u) => u.ponPort === pon && u.onuIndex === index)!.id;
    const live = at("0/1", 1);
    const reboot = (onu: string, action = "reboot") => call(`/olts/onus/${onu}/control`, "POST", { action });

    const info = await call(`/olts/onus/${live}`);
    expect(info.json).toMatchObject({
      oltName: "laser", ponPort: "0/1", onuIndex: 1, macAddress: "E0:E8:E6:00:00:01", routerMac: CPE1, vlan: 120,
      runState: "online", rxPowerDbm: -21.5, txPowerDbm: 2.1, voltageV: 3.28, temperatureC: 45, distanceMeters: 1450, canReboot: true,
    });
    expect(info.json.createdAt).toBeTruthy();
    // No device was seen behind the dead one: its own address must not be shown as a router.
    expect((await call(`/olts/onus/${at("0/1", 2)}`)).json).toMatchObject({ runState: "offline", routerMac: null });
    expect((await call("/olts/onus/00000000-0000-4000-8000-000000000000")).status).toBe(404);

    // Read-only community: some OLTs say no, others stay silent. Neither counts as done, and it is sent once.
    olt.options.write = "refuse";
    expect(await reboot(live)).toMatchObject({ status: 409, json: { code: "onu_write_refused" } });
    olt.options.write = "ignore";
    expect(await reboot(live)).toMatchObject({ status: 409, json: { code: "onu_reboot_unconfirmed" } });
    expect(olt.writes).toHaveLength(2);

    olt.options.write = "yes";
    olt.writes.length = 0;
    expect(await reboot(at("0/1", 2))).toMatchObject({ status: 409, json: { code: "onu_offline" } });
    expect(await reboot(live, "disable")).toMatchObject({ status: 400 });
    expect(olt.writes).toEqual([]);
    expect(await reboot(live)).toMatchObject({ status: 200, json: { ok: true } });
    expect(olt.writes).toEqual([{ oid: `${reset}.21`, value: 0 }]);

    // Another customer's ONU now sits in that place: do not touch it.
    olt.table.set("1.3.6.1.4.1.3320.101.10.1.1.3.21", Buffer.from("e0e8e6000099", "hex"));
    expect(await reboot(live)).toMatchObject({ status: 409, json: { code: "onu_not_found" } });
    expect(olt.writes).toHaveLength(1);

    olt.options.silent = true;
    expect(await reboot(live)).toMatchObject({ status: 502, json: { code: "olt_unreachable" } });
    expect((await actions()).filter((a) => a === "onu.reboot")).toHaveLength(1);
    expect((await actions()).filter((a) => a === "onu.reboot_failed")).toHaveLength(5);
    await call(`/olts/${id}`, "DELETE");
  }, 60_000);

  it("does not offer a reboot for an OLT type whose command is not known", async () => {
    const olt = await boot(vsolType2());
    const id = (await add("laser-vsol", olt)).json.id as string;
    const onu = (await call(`/olts/${id}/onus`)).json.items[0].id as string;
    expect((await call(`/olts/onus/${onu}`)).json.canReboot).toBe(false);
    expect(await call(`/olts/onus/${onu}/control`, "POST", { action: "reboot" })).toMatchObject({ status: 400, json: { code: "onu_reboot_unsupported" } });
    expect(olt.writes).toEqual([]);
    await call(`/olts/${id}`, "DELETE");
  }, 60_000);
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

  it("shows every PPPoE user behind an ONU, and follows a router that is moved to another one", async () => {
    const [A, B, C] = ["08:40:F3:22:B1:01", "08:40:F3:22:B1:02", "08:40:F3:22:B1:03"] as const;
    const fdb = (m: string) => `1.3.6.1.2.1.17.7.1.2.2.1.2.405.${m.split(":").map((x) => parseInt(x, 16)).join(".")}`;
    const [a, b] = await db.admin<{ id: string; pppoe_username: string }[]>`
      SELECT id, pppoe_username FROM clients WHERE tenant_id = ${tenantId} AND last_caller_id_mac IS NULL ORDER BY id LIMIT 2`;
    await db.admin`UPDATE clients SET last_caller_id_mac = ${A} WHERE id = ${a!.id}`;
    await db.admin`UPDATE clients SET last_caller_id_mac = ${B} WHERE id = ${b!.id}`;
    const login = (client: string | null, user: string, ip: string, mac: string) => db.admin`
      INSERT INTO open_sessions (tenant_id, router_id, client_id, pppoe_username, assigned_ip, mac_address, started_at, last_seen_at)
      VALUES (${tenantId}, ${routerId}, ${client}, ${user}, ${ip}::inet, ${mac}, now(), now())`;
    await login(b!.id, b!.pppoe_username, "10.150.4.245", B.toLowerCase());
    await login(null, "not.imported", "10.150.4.246", C); // on the MikroTik, never added as a client

    const rows = bdcom();
    for (const m of [A, B, C]) rows[fdb(m)] = 5;
    const o = await boot(rows);
    const id = (await add("shared-onu", o)).json.id as string;
    const list = async (q = "") => (await call(`/olts/${id}/onus${q}`)).json.items as Record<string, any>[];
    const place = (items: Record<string, any>[], index: number) => items.find((u) => u.ponPort === "0/1" && u.onuIndex === index)!;

    const users = place(await list(), 1).users as Record<string, any>[];
    const by = (name: string) => users.find((u) => u.pppoeUsername === name);
    expect(by(a!.pppoe_username)).toMatchObject({ clientId: a!.id, routerMac: A, online: false, ipAddress: null });
    expect(by(b!.pppoe_username)).toMatchObject({ clientId: b!.id, routerMac: B, online: true, ipAddress: "10.150.4.245", routerVendor: expect.stringContaining("Tenda") });
    expect(by("not.imported")).toMatchObject({ clientId: null, clientName: null, ipAddress: "10.150.4.246" });

    // The laser window, the search box, the client's own page and the live session all agree.
    const [hit] = await list("?q=10.150.4.245");
    const info = (await call(`/olts/onus/${hit!.id}`)).json;
    expect(info.users).toHaveLength(users.length);
    expect(info).toMatchObject({ clientName: expect.any(String), clientCode: expect.any(String), pppoeUsername: expect.any(String), vlan: expect.any(Number) });
    for (const c of [a!, b!]) expect((await call(`/clients/${c.id}/profile`)).json.onu).toMatchObject({ id: hit!.id, ponPort: "0/1", onuIndex: 1 });
    expect(await db.admin`SELECT olt_id, pon_port FROM open_sessions WHERE pppoe_username = 'not.imported'`).toMatchObject([{ olt_id: id, pon_port: "0/1" }]);

    // B's router is plugged in at ONU 2; ONU 1 loses its light.
    o.table.set("1.3.6.1.2.1.17.1.4.1.2.6", 22);
    o.table.set("1.3.6.1.2.1.2.2.1.8.22", 1);
    o.table.set("1.3.6.1.2.1.2.2.1.8.21", 2);
    o.table.set(fdb(B), 6);
    for (const m of [A, C]) o.table.delete(fdb(m));
    o.table.delete(`1.3.6.1.2.1.17.7.1.2.2.1.2.120.${CPE1.split(":").map((x) => parseInt(x, 16)).join(".")}`);
    await call(`/olts/${id}/sync-now`, "POST");
    const after = await list();
    expect(place(after, 2)).toMatchObject({ clientId: b!.id, routerMac: B, vlan: 405, matchSource: "caller_id_mac" });
    expect(place(after, 1).users.map((u: { clientId: string }) => u.clientId)).not.toContain(b!.id);
    expect((await call(`/clients/${b!.id}/profile`)).json.onu).toMatchObject({ onuIndex: 2 });

    // A link made by hand is not moved by the sync.
    await call(`/olts/onus/${place(after, 2).id}/link`, "POST", { clientId: a!.id });
    await call(`/olts/${id}/sync-now`, "POST");
    const linked = place(await list(), 2);
    expect(linked).toMatchObject({ clientId: a!.id, matchSource: "manual" });
    expect(linked.users.map((u: { clientId: string }) => u.clientId)).toEqual([a!.id, b!.id]);
    await db.admin`DELETE FROM open_sessions WHERE host(assigned_ip) IN ('10.150.4.245', '10.150.4.246')`;
    await call(`/olts/${id}`, "DELETE");
  }, 40_000);

  it("names the maker of a MAC address from the IEEE registry", async () => {
    const vendor = async (mac: string) => (await call(`/mac-vendor/${mac}`)).json.vendor;
    expect(await vendor("d8-32-14-1d-de-a8")).toMatch(/^Tenda Technology/);
    expect(await vendor("00:1B:C5:00:10:22")).toBe("OpenRB.com, Direct SIA"); // a small 36-bit block inside a shared one
    expect(await vendor("02:00:00:00:00:01")).toBeNull();
    expect((await call("/mac-vendor/hello")).status).toBe(400);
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

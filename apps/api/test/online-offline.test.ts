import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey } from "@isp/crypto";
import {
  parseRouterOsTime,
  pollRouterActiveSessions,
  pollTenantRouters,
  seedDemoMerchant,
  syncOltOnus,
  tenantTx,
  withRouterOs,
} from "@isp/db";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

function encodeWord(word: string): Buffer {
  const b = Buffer.from(word, "utf8");
  const len = b.length;
  if (len < 0x80) return Buffer.concat([Buffer.from([len]), b]);
  return Buffer.concat([Buffer.from([(len >> 8) | 0x80, len & 0xff]), b]);
}

function encodeSentence(words: string[]): Buffer {
  return Buffer.concat([...words.map(encodeWord), Buffer.from([0])]);
}

function createFakeRouterOs() {
  const actives: Record<string, string>[] = [];
  const logs: Record<string, string>[] = [];
  const secrets: Record<string, string>[] = [];
  const secretQueries: string[][] = [];

  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    const readSentence = (): string[] | null => {
      let off = 0;
      const words: string[] = [];
      while (off < buf.length) {
        const b0 = buf[off]!;
        let len: number;
        let hdr = 1;
        if (b0 < 0x80) len = b0;
        else {
          if (off + 1 >= buf.length) return null;
          len = ((b0 & 0x3f) << 8) | buf[off + 1]!;
          hdr = 2;
        }
        if (len === 0) {
          buf = buf.subarray(off + hdr);
          return words;
        }
        if (off + hdr + len > buf.length) return null;
        words.push(buf.subarray(off + hdr, off + hdr + len).toString("utf8"));
        off += hdr + len;
      }
      return null;
    };

    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const s = readSentence();
        if (!s) break;
        const cmd = s[0] ?? "";
        const attrs: Record<string, string> = {};
        let queryName: string | undefined;
        for (const w of s.slice(1)) {
          if (w.startsWith("?name=")) queryName = w.slice(6);
          else if (w.startsWith("=")) {
            const eq = w.indexOf("=", 1);
            if (eq > 0) attrs[w.slice(1, eq)] = w.slice(eq + 1);
          }
        }
        const writeRe = (row: Record<string, string>) => {
          sock.write(encodeSentence(["!re", ...Object.entries(row).map(([k, v]) => `=${k}=${v}`)]));
        };
        const writeDone = () => sock.write(encodeSentence(["!done"]));

        if (cmd === "/login") {
          writeDone();
          continue;
        }
        if (cmd === "/ppp/active/print") {
          const list = queryName ? actives.filter((a) => a.name === queryName) : actives;
          for (const a of list) writeRe(a);
          writeDone();
          continue;
        }
        if (cmd === "/ppp/active/remove") {
          const idx = actives.findIndex((a) => a[".id"] === attrs[".id"]);
          if (idx >= 0) actives.splice(idx, 1);
          writeDone();
          continue;
        }
        if (cmd === "/ppp/secret/print") {
          secretQueries.push(s.slice(1));
          for (const x of secrets) writeRe(x);
          writeDone();
          continue;
        }
        if (cmd === "/system/clock/print") {
          writeRe({ "gmt-offset": "+06:00" });
          writeDone();
          continue;
        }
        if (cmd === "/log/print") {
          for (const l of logs) writeRe(l);
          writeDone();
          continue;
        }
        writeDone();
      }
    });
  });

  return {
    server,
    actives,
    logs,
    secrets,
    secretQueries,
    listen: () =>
      new Promise<number>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let db: TestDb;
let app: ReturnType<typeof createApp>;
let kek: Buffer;
let cookie = "";
let routerId = "";
let router2Id = "";
let fakeRouter1: ReturnType<typeof createFakeRouterOs>;
let fakeRouter2: ReturnType<typeof createFakeRouterOs>;
let tenantId = "";

beforeAll(async () => {
  db = await startTestDb();
  kek = generateKey();
  const seed = await seedDemoMerchant(db.admin, kek, {
    slug: "online-test",
    email: "owner@online.test",
    password: "Password!2026",
  });
  tenantId = seed.tenantId;
  // The demo router's address is private: some networks refuse it at once, others keep it hanging.
  await db.admin`UPDATE routers SET host = '127.0.0.1', api_port = 1`;
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });

  const login = await app.request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@online.test", password: "Password!2026" }),
  });
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;

  fakeRouter1 = createFakeRouterOs();
  fakeRouter2 = createFakeRouterOs();
  const port1 = await fakeRouter1.listen();
  const port2 = await fakeRouter2.listen();

  const r1 = await app.request("/v1/merchant/routers", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ name: "Live-R1", host: "127.0.0.1", apiPort: port1, username: "admin", password: "pw" }),
  });
  routerId = ((await r1.json()) as { id: string }).id;

  const r2 = await app.request("/v1/merchant/routers", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ name: "Live-R2", host: "127.0.0.1", apiPort: port2, username: "admin", password: "pw" }),
  });
  router2Id = ((await r2.json()) as { id: string }).id;
});

afterAll(async () => {
  await fakeRouter1.close().catch(() => {});
  await fakeRouter2.close().catch(() => {});
  await db.stop();
});

describe("What the MikroTik remembers about the last login", () => {
  it("reads both RouterOS date formats, and 1970 as never", () => {
    expect(parseRouterOsTime("2026-12-23 22:21:16", "+06:00")?.toISOString()).toBe("2026-12-23T16:21:16.000Z");
    expect(parseRouterOsTime("dec/23/2026 22:21:16", "+06:00")?.toISOString()).toBe("2026-12-23T16:21:16.000Z");
    expect(parseRouterOsTime("1970-01-01 00:00:00", "+06:00")).toBeNull();
    expect(parseRouterOsTime("2026-12-23 22:21:16", undefined)).toBeNull();
  });

  it("saves caller ID, logout time and reason for offline users without asking for passwords", async () => {
    const [cl] = await db.admin<{ id: string; pppoe_username: string }[]>`
      SELECT id, pppoe_username FROM clients WHERE tenant_id = ${tenantId} ORDER BY id DESC LIMIT 1`;
    await db.admin`UPDATE clients SET router_id = ${router2Id}, last_logout_at = NULL, is_online = false WHERE id = ${cl!.id}`;
    fakeRouter2.secrets.push(
      { name: cl!.pppoe_username, "last-caller-id": "D8:32:14:00:00:A8", "last-logged-out": "2025-12-23 22:21:16", "last-disconnect-reason": "peer-request" },
      { name: "someone.else", "last-caller-id": "D8:32:14:00:00:A9" },
    );
    await tenantTx(db.admin, { tenantId }, (tx) => pollRouterActiveSessions(tx, tenantId, router2Id, kek));
    const { client } = (await (await app.request(`/v1/merchant/clients/${cl!.id}/profile`, { headers: { cookie } })).json()) as { client: Record<string, unknown> };
    expect(client).toMatchObject({
      lastCallerIdMac: "D8:32:14:00:00:A8", lastDisconnectReason: "peer-request", lastLogoutAt: "2025-12-23T16:21:16.000Z",
      routerMacVendor: expect.stringMatching(/^Tenda Technology/),
    });
    expect(fakeRouter2.secretQueries).toEqual([["=.proplist=name,last-caller-id,last-logged-out,last-disconnect-reason"]]);
    fakeRouter2.secrets.length = 0;
  });
});

describe("Online / Offline Live Sessions & Worker", () => {
  it("tracks online, offline + history, staff disconnect, session clear, unreachable -> unknown, and duplicate login", async () => {
    const h = { "content-type": "application/json", cookie };

    // Assign rahim.u to Live-R1 so unreachable test isolates rahim.u
    const clList = await (await app.request("/v1/merchant/clients", { headers: h })).json() as {
      items: { id: string; pppoeUsername: string }[];
    };
    const rahim = clList.items[0]!;
    const uname = rahim.pppoeUsername;
    expect(rahim).toBeTruthy();

    await tenantTx(db.admin, { tenantId }, (tx) =>
      tx`UPDATE clients SET router_id = ${routerId} WHERE id = ${rahim.id}`,
    );

    // 1. Connected client on Live-R1 shows Online with IP, MAC, uptime, router, exact bytes
    fakeRouter1.actives.push({
      ".id": "*1",
      name: uname,
      address: "10.10.20.5",
      "caller-id": "AA:BB:CC:11:22:33",
      uptime: "1h30m",
      "bytes-in": "1234567",
      "bytes-out": "9876543",
    });

    await tenantTx(db.admin, { tenantId }, (tx) => pollRouterActiveSessions(tx, tenantId, routerId, kek));

    const onlineRes = await (await app.request("/v1/merchant/online?filter=online&q=10.10.20.5", { headers: h })).json() as {
      counts: { online: number; offline: number; unknown: number };
      items: {
        sessionId: string;
        pppoeUsername: string;
        assignedIp: string;
        macAddress: string;
        routerName: string;
        uploadBytes: string;
        downloadBytes: string;
        status: string;
      }[];
    };
    expect(onlineRes.items).toHaveLength(1);
    expect(onlineRes.items[0]!.status).toBe("online");
    expect(onlineRes.items[0]!.assignedIp).toBe("10.10.20.5");
    expect(onlineRes.items[0]!.macAddress).toBe("AA:BB:CC:11:22:33");
    expect(onlineRes.items[0]!.routerName).toBe("Live-R1");
    expect(onlineRes.items[0]!.uploadBytes).toBe("1234567");
    expect(onlineRes.items[0]!.downloadBytes).toBe("9876543");

    // 2. Duplicate login on Live-R2 shows both sessions with duplicateLogin = true
    fakeRouter2.actives.push({
      ".id": "*2",
      name: uname,
      address: "10.10.21.9",
      "caller-id": "DD:EE:FF:44:55:66",
      uptime: "5m",
    });
    await tenantTx(db.admin, { tenantId }, (tx) => pollRouterActiveSessions(tx, tenantId, router2Id, kek));

    const dupRes = await (await app.request(`/v1/merchant/online?filter=online&q=${encodeURIComponent(uname)}`, { headers: h })).json() as {
      items: { duplicateLogin: boolean; assignedIp: string }[];
    };
    expect(dupRes.items).toHaveLength(2);
    expect(dupRes.items.every((i) => i.duplicateLogin)).toBe(true);

    // Clear second session via API
    const disc2 = await app.request("/v1/merchant/online/session-clear", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ sessionId: Number(onlineRes.items[0]!.sessionId) === 0 ? undefined : undefined, clientId: rahim.id }),
    });
    expect(disc2.status).toBe(200);
    expect(fakeRouter1.actives).toHaveLength(0);
    expect(fakeRouter2.actives).toHaveLength(0);

    // 3. Reconnect, then Disconnect from page -> ends on router, writes ip_sessions + activity_log
    fakeRouter1.actives.push({
      ".id": "*3",
      name: uname,
      address: "10.10.20.77",
      "caller-id": "AA:BB:CC:11:22:33",
      uptime: "10m",
    });
    await tenantTx(db.admin, { tenantId }, (tx) => pollRouterActiveSessions(tx, tenantId, routerId, kek));
    const discRes = await app.request("/v1/merchant/online/disconnect", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ clientId: rahim.id }),
    });
    expect(discRes.status).toBe(200);
    expect(fakeRouter1.actives).toHaveLength(0);

    const ipHist = await (await app.request(`/v1/merchant/ip-logs/client/${rahim.id}`, { headers: h })).json() as {
      items: { assignedIp: string; terminateCause: string | null; endedAt: string | null }[];
    };
    expect(ipHist.items.some((x) => x.assignedIp === "10.10.20.77" && x.terminateCause === "disconnected_by_staff" && x.endedAt)).toBe(true);

    // 4. Router disconnects user -> next worker cycle moves to Offline with user_side reason
    fakeRouter1.actives.push({
      ".id": "*4",
      name: uname,
      address: "10.10.20.88",
      uptime: "2m",
    });
    await tenantTx(db.admin, { tenantId }, (tx) => pollRouterActiveSessions(tx, tenantId, routerId, kek));
    fakeRouter1.actives.length = 0;
    fakeRouter1.logs.push({ message: `pppoe: ${uname} terminating... - peer is not responding` });
    await tenantTx(db.admin, { tenantId }, (tx) => pollRouterActiveSessions(tx, tenantId, routerId, kek));

    const offRes = await (await app.request(`/v1/merchant/online?filter=offline&q=${encodeURIComponent(uname)}`, { headers: h })).json() as {
      items: { status: string; lastLogoutReason: string }[];
    };
    expect(offRes.items[0]!.status).toBe("offline");
    expect(offRes.items[0]!.lastLogoutReason).toBe("user_side");

    // 5. Stopping router connection -> client becomes Unknown, NOT Offline
    await fakeRouter1.close();
    await tenantTx(db.admin, { tenantId }, (tx) => pollRouterActiveSessions(tx, tenantId, routerId, kek));

    const unkRes = await (await app.request(`/v1/merchant/online?filter=all&q=${encodeURIComponent(uname)}`, { headers: h })).json() as {
      counts: { unknown: number };
      items: { status: string }[];
    };
    expect(unkRes.counts.unknown).toBeGreaterThanOrEqual(1);
    expect(unkRes.items[0]!.status).toBe("unknown");
  });

  it("ends the old session when a user logs in again on the same IP between two polls", async () => {
    const [cl] = await db.admin<{ id: string; pppoe_username: string }[]>`
      SELECT id, pppoe_username FROM clients WHERE tenant_id = ${tenantId} AND pppoe_username = 'user_vip'`;
    await db.admin`UPDATE clients SET router_id = ${router2Id} WHERE id = ${cl!.id}`;
    const ip = "10.10.21.50";
    const t0 = Date.now();
    const poll = (id: string, uptime: string, up: number, down: number, minutes: number) => {
      fakeRouter2.actives.splice(0, 99, {
        ".id": id, name: cl!.pppoe_username, address: ip, "caller-id": "D8:32:14:00:00:A8", uptime, "bytes-in": String(up), "bytes-out": String(down),
      });
      return tenantTx(db.admin, { tenantId }, (tx) => pollRouterActiveSessions(tx, tenantId, router2Id, kek, new Date(t0 + minutes * 60_000)));
    };
    const open = () => db.admin`SELECT started_at, upload_bytes::int up, download_bytes::int down FROM open_sessions WHERE client_id = ${cl!.id}`;
    const past = () => db.admin`SELECT started_at, ended_at, last_seen_at, upload_bytes::int up, download_bytes::int down FROM ip_sessions WHERE client_id = ${cl!.id} AND assigned_ip = ${ip}::inet ORDER BY started_at`;
    const day = async () => (await db.admin`SELECT sum(upload_bytes)::int up, sum(download_bytes)::int down, sum(session_count)::int n FROM bandwidth_daily_aggregates WHERE client_id = ${cl!.id}`)[0];
    const at = (minutes: number) => new Date(t0 + minutes * 60_000);

    await poll("*A", "1h", 1000, 2000, 0);
    await poll("*A", "1h5m", 1500, 2500, 5);
    expect(await past()).toHaveLength(0);
    expect(await open()).toEqual([{ started_at: at(-60), up: 1500, down: 2500 }]);

    await poll("*B", "2m", 100, 200, 10);
    expect(await open()).toEqual([{ started_at: at(8), up: 100, down: 200 }]);
    expect(await past()).toEqual([{ started_at: at(-60), ended_at: at(8), last_seen_at: at(5), up: 1500, down: 2500 }]);
    expect(await day()).toEqual({ up: 1600, down: 2700, n: 2 });
    const [state] = await db.admin`SELECT is_online FROM clients WHERE id = ${cl!.id}`;
    expect(state!.is_online).toBe(true);

    // A row saved before this check: login B was added to an older session's times and traffic.
    await db.admin`UPDATE open_sessions SET started_at = ${at(-30)}, upload_bytes = 700, download_bytes = 900 WHERE client_id = ${cl!.id}`;
    await poll("*B", "7m", 150, 260, 15);
    expect(await open()).toEqual([{ started_at: at(8), up: 150, down: 260 }]);
    expect((await past()).at(-1)).toEqual({ started_at: at(-30), ended_at: at(8), last_seen_at: at(8), up: 600, down: 700 });
    expect(await day()).toEqual({ up: 1650, down: 2760, n: 2 });
    fakeRouter2.actives.length = 0;
  });

  it("tries a router that was down again after two minutes, not after its whole interval", async () => {
    const start = new Date();
    const poll = (minutes: number) =>
      tenantTx(db.admin, { tenantId }, (tx) =>
        pollTenantRouters(tx, tenantId, kek, new Date(start.getTime() + minutes * 60_000), { respectSyncInterval: true, reconcileSecrets: true }),
      );
    const polledAt = async (id: string) =>
      new Date((await db.admin`SELECT last_polled_at FROM routers WHERE id = ${id}`)[0]!["last_polled_at"] as Date).getTime();
    await db.admin`UPDATE routers SET poll_reachable = (id = ${router2Id}), last_polled_at = ${start}, sync_interval_minutes = 30`;

    await poll(1);
    expect(await polledAt(routerId)).toBe(start.getTime());
    await poll(2);
    expect(await polledAt(routerId)).toBe(start.getTime() + 120_000);
    expect(await polledAt(router2Id)).toBe(start.getTime());
  });

  it("shows nobody as online while the MikroTik or OLT does not answer, and the truth once it is back", async () => {
    const h = { cookie };
    const get = async (path: string) => (await app.request(path, { headers: h })).json() as Promise<Record<string, any>>;
    const fake = createFakeRouterOs();
    const port = await fake.listen();
    const [r3] = await db.admin<{ id: string }[]>`
      INSERT INTO routers (tenant_id, branch_id, name, host, api_port, username, password_enc)
      SELECT tenant_id, branch_id, 'Live-R3', '127.0.0.1', ${port}, 'admin', password_enc FROM routers WHERE id = ${router2Id} RETURNING id`;
    const three = await db.admin<{ id: string; pppoe_username: string }[]>`
      SELECT id, pppoe_username FROM clients WHERE tenant_id = ${tenantId} AND NOT COALESCE(is_mac_user, false) ORDER BY id LIMIT 3`;
    await db.admin`DELETE FROM open_sessions WHERE client_id = ANY(${three.map((c) => c.id)}::uuid[])`;
    await db.admin`UPDATE clients SET router_id = ${r3!.id}, is_online = true WHERE id = ANY(${three.map((c) => c.id)}::uuid[])`;
    const poll = (id: string) => tenantTx(db.admin, { tenantId }, (tx) => pollRouterActiveSessions(tx, tenantId, id, kek));
    const flags = async () => {
      const rows = await db.admin<{ id: string; is_online: boolean | null }[]>`SELECT id, is_online FROM clients WHERE id = ANY(${three.map((c) => c.id)}::uuid[])`;
      return three.map((c) => rows.find((x) => x.id === c.id)!.is_online);
    };
    const login = (n: number) => ({ ".id": `*R3${n}`, name: three[n]!.pppoe_username, address: `10.10.33.${n + 1}`, uptime: "5m" });

    // "Online" that no session backs up, for example from an import, is corrected by the first good read.
    fake.actives.push(login(0), login(1));
    expect((await poll(r3!.id)).ok).toBe(true);
    expect(await flags()).toEqual([true, true, false]);

    // The second client is also logged in on a router that does answer: that one still counts.
    fakeRouter2.actives.splice(0, 99, { ".id": "*R2", name: three[1]!.pppoe_username, address: "10.10.34.2", uptime: "5m" });
    await poll(router2Id);
    const before = (await get("/v1/merchant/billing/dashboard")) as { onlineClients: number; unknownOnlineClients: number };
    await fake.close();
    await db.admin`UPDATE routers SET api_port = 1 WHERE id = ${r3!.id}`;
    expect((await poll(r3!.id)).ok).toBe(false);
    expect(await flags()).toEqual([null, true, null]);

    const profile = await get(`/v1/merchant/clients/${three[0]!.id}/profile`);
    expect(profile["client"].isOnline).toBeNull();
    expect(profile["sessionState"].state).toBe("unknown");
    const ids = async (online: string) => ((await get(`/v1/merchant/clients?online=${online}&limit=100`))["items"] as { id: string }[]).map((c) => c.id);
    expect(await ids("online")).not.toContain(three[0]!.id);
    expect(await ids("offline")).not.toContain(three[0]!.id);
    expect(await ids("unknown")).toContain(three[0]!.id);
    const after = (await get("/v1/merchant/billing/dashboard")) as typeof before;
    expect(after.onlineClients).toBeLessThanOrEqual(before.onlineClients);
    expect(after.unknownOnlineClients).toBeGreaterThan(0);

    // Back again: the one who is logged in is online, the other one is offline.
    const again = createFakeRouterOs();
    await db.admin`UPDATE routers SET api_port = ${await again.listen()} WHERE id = ${r3!.id}`;
    again.actives.push(login(0));
    expect((await poll(r3!.id)).ok).toBe(true);
    expect(await flags()).toEqual([true, true, false]);
    await again.close();
    fakeRouter2.actives.length = 0;

    const [olt] = await db.admin<{ id: string }[]>`
      INSERT INTO olts (tenant_id, branch_id, name, host, brand, pon_type, status) SELECT tenant_id, branch_id, 'Dark-OLT', '127.0.0.1', 'vsol', 'epon', 'online' FROM routers WHERE id = ${router2Id} RETURNING id`;
    const onu = (status: string) => ({ ponPort: "0/1", onuIndex: 1, macAddress: "4C:D7:C8:FD:C4:C3", status });
    const status = async () => (await db.admin`SELECT status FROM olt_onus WHERE olt_id = ${olt!.id}`).map((x) => x["status"]);
    await tenantTx(db.admin, { tenantId }, (tx) => syncOltOnus(tx, tenantId, olt!.id, true, [onu("online")] as never));
    expect(await status()).toEqual(["online"]);
    await tenantTx(db.admin, { tenantId }, (tx) => syncOltOnus(tx, tenantId, olt!.id, false, []));
    expect(await status()).toEqual(["unknown"]);
    await tenantTx(db.admin, { tenantId }, (tx) => syncOltOnus(tx, tenantId, olt!.id, true, [onu("online")] as never));
    expect(await status()).toEqual(["online"]);
  });

  it("gives up on a router that connects and then goes silent", async () => {
    const silent = net.createServer((sock) => void sock.on("error", () => {}));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const port = (silent.address() as net.AddressInfo).port;
    await expect(
      withRouterOs({ host: "127.0.0.1", port, username: "admin", password: "pw", idleTimeoutMs: 200 }, (api) => api.command(["/ppp/active/print"])),
    ).rejects.toThrow("Connection timed out");
    silent.close();
  });
});

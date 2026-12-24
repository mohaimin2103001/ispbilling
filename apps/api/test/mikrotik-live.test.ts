import { createHash } from "node:crypto";
import net from "node:net";
import { generateKey } from "@isp/crypto";
import {
  decodeRouterOsLength,
  encodeRouterOsSentence,
  pollTenantRouters,
  runAutoExpire1159,
  seedDemoMerchant,
  tenantTx,
} from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

interface FakeSecret {
  ".id": string;
  name: string;
  password: string;
  service: string;
  profile: string;
  comment?: string;
  "remote-address"?: string;
  disabled: string;
}

function startFakeRouterOsServer() {
  const profiles: { name: string; "rate-limit": string }[] = [
    { name: "prof-10m", "rate-limit": "10M/10M" },
    { name: "prof-other", "rate-limit": "5M/5M" },
  ];
  const secrets: FakeSecret[] = [
    { ".id": "*1", name: "existing_10m", password: "pw1", service: "pppoe", profile: "prof-10m", disabled: "no" },
    { ".id": "*2", name: "ignored_other", password: "pw2", service: "pppoe", profile: "prof-other", disabled: "no" },
  ];
  const actives: { ".id": string; name: string; address: string; "caller-id": string }[] = [
    { ".id": "*A1", name: "existing_10m", address: "100.64.0.10", "caller-id": "AA:BB:CC:11:22:33" },
  ];
  let nextId = 10;

  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let words: string[] = [];

    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let off = 0;
      while (off < buf.length) {
        const lenInfo = decodeRouterOsLength(buf, off);
        if (!lenInfo) break;
        if (off + lenInfo.bytesRead + lenInfo.length > buf.length) break;
        off += lenInfo.bytesRead;
        if (lenInfo.length === 0) {
          handleSentence(words);
          words = [];
        } else {
          words.push(buf.subarray(off, off + lenInfo.length).toString("utf8"));
          off += lenInfo.length;
        }
      }
      if (off > 0) buf = buf.subarray(off);
    });

    function handleSentence(w: string[]) {
      const cmd = w[0] ?? "";
      const attrs: Record<string, string> = {};
      let queryName: string | undefined;
      for (const item of w.slice(1)) {
        if (item.startsWith("?name=")) queryName = item.slice(6);
        else if (item.startsWith("=")) {
          const i = item.indexOf("=", 1);
          if (i > 1) attrs[item.slice(1, i)] = item.slice(i + 1);
        }
      }

      const writeRe = (obj: Record<string, string>) => {
        const out = ["!re", ...Object.entries(obj).map(([k, v]) => `=${k}=${v}`)];
        sock.write(encodeRouterOsSentence(out));
      };
      const writeDone = () => sock.write(encodeRouterOsSentence(["!done"]));

      if (cmd === "/login") {
        if (attrs["name"] === "api_user" && attrs["password"] === "router-secret") {
          writeDone();
        } else {
          sock.write(encodeRouterOsSentence(["!trap", "=message=invalid user name or password"]));
          writeDone();
        }
        return;
      }
      if (cmd === "/system/identity/print") {
        writeRe({ name: "Core-CCR-1036" });
        writeDone();
        return;
      }
      if (cmd === "/system/resource/print") {
        writeRe({ "board-name": "CCR1036-12G-4S", version: "7.14.2", uptime: "12d4h" });
        writeDone();
        return;
      }
      if (cmd === "/ppp/profile/print") {
        for (const p of profiles) writeRe(p);
        writeDone();
        return;
      }
      if (cmd === "/ppp/profile/add") {
        profiles.push({ name: attrs["name"] ?? "", "rate-limit": attrs["rate-limit"] ?? "" });
        writeDone();
        return;
      }
      if (cmd === "/ppp/secret/print") {
        const list = queryName ? secrets.filter((s) => s.name === queryName) : secrets;
        for (const s of list) {
          writeRe({
            ".id": s[".id"],
            name: s.name,
            password: s.password,
            service: s.service,
            profile: s.profile,
            comment: s.comment ?? "",
            disabled: s.disabled,
          });
        }
        writeDone();
        return;
      }
      if (cmd === "/ppp/secret/add") {
        secrets.push({
          ".id": `*${nextId++}`,
          name: attrs["name"] ?? "",
          password: attrs["password"] ?? "",
          service: attrs["service"] ?? "pppoe",
          profile: attrs["profile"] ?? "",
          ...(attrs["comment"] ? { comment: attrs["comment"] } : {}),
          disabled: attrs["disabled"] ?? "no",
        });
        writeDone();
        return;
      }
      if (cmd === "/ppp/secret/set") {
        const target = secrets.find((s) => s[".id"] === attrs[".id"]);
        if (target) {
          if (attrs["password"] !== undefined) target.password = attrs["password"];
          if (attrs["profile"] !== undefined) target.profile = attrs["profile"];
          if (attrs["disabled"] !== undefined) target.disabled = attrs["disabled"];
          if (attrs["comment"] !== undefined) target.comment = attrs["comment"];
        }
        writeDone();
        return;
      }
      if (cmd === "/ppp/secret/remove") {
        const idx = secrets.findIndex((s) => s[".id"] === attrs[".id"]);
        if (idx >= 0) secrets.splice(idx, 1);
        writeDone();
        return;
      }
      if (cmd === "/ppp/active/print") {
        const list = queryName ? actives.filter((a) => a.name === queryName) : actives;
        for (const a of list) writeRe(a);
        writeDone();
        return;
      }
      if (cmd === "/ppp/active/remove") {
        const idx = actives.findIndex((a) => a[".id"] === attrs[".id"]);
        if (idx >= 0) actives.splice(idx, 1);
        writeDone();
        return;
      }
      writeDone();
    }
  });

  return {
    server,
    profiles,
    secrets,
    actives,
    listen: () =>
      new Promise<number>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          resolve((server.address() as net.AddressInfo).port);
        });
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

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

describe("MikroTik Live RouterOS API — Owner Acceptance Tests", () => {
  it("runs all 7 owner acceptance tests + Order Rule + Alerts + Bulk Push over real RouterOS TCP protocol (RouterOS API only, no RADIUS)", async () => {
    const fake = startFakeRouterOsServer();
    const port = await fake.listen();

    try {
      const seed = await seedDemoMerchant(db.admin, kek, {
        slug: "mkt-live",
        email: "owner@mkt.test",
        password: "DemoMerchant!2026",
      });
      const login = await call("POST", "/v1/auth/login", {
        body: { email: "owner@mkt.test", password: "DemoMerchant!2026" },
      });
      const token = login.json.token as string;

      // Add live router pointing to our TCP RouterOS server
      const addRouter = await call("POST", "/v1/merchant/routers", {
        token,
        body: { name: "Live-CCR", host: "127.0.0.1", apiPort: port, username: "api_user", password: "router-secret", autoHeal: true },
      });
      expect(addRouter.status).toBe(201);
      const routerId = addRouter.json.id as string;

      // Acceptance 1: Connection Test shows real router model, RouterOS version, identity, uptime
      const testConn = await call("POST", `/v1/merchant/routers/${routerId}/test-live`, { token });
      expect(testConn.status).toBe(200);
      expect(testConn.json.ok).toBe(true);
      expect(testConn.json.model).toBe("CCR1036-12G-4S");
      expect(testConn.json.version).toBe("7.14.2");
      // A router that answers is connected, even before any user sync
      const row = async (id: string) =>
        ((await call("GET", "/v1/merchant/routers", { token })).json.items as Record<string, unknown>[]).find((r) => r["id"] === id)!;
      expect(await row(routerId)).toMatchObject({ status: "connected", lastSyncAt: null, unknownUsers: 0 });

      // Bad credentials test returns exact reasonKey
      const badRouter = await call("POST", "/v1/merchant/routers", {
        token,
        body: { name: "Bad-CCR", host: "127.0.0.1", apiPort: port, username: "api_user", password: "wrong-password" },
      });
      const badConn = await call("POST", `/v1/merchant/routers/${badRouter.json.id}/test-live`, { token });
      expect(badConn.json.ok).toBe(false);
      expect(badConn.json.reasonKey).toBe("bad_credentials");
      expect(await row(badRouter.json.id)).toMatchObject({ status: "failed", pollReachable: false });

      // Acceptance 2: Order rule blocks user import before any package is synced
      const earlyUserSync = await call("POST", `/v1/merchant/routers/${routerId}/sync-users-live`, { token });
      expect(earlyUserSync.status).toBe(400);

      // Router has 2 profiles; select only 1 -> only that package and its users sync
      const profRes = await call("GET", `/v1/merchant/routers/${routerId}/profiles-live`, { token });
      expect(profRes.status).toBe(200);
      expect(profRes.json.profiles.length).toBe(2);

      const selSync = await call("POST", `/v1/merchant/routers/${routerId}/sync-packages-live`, {
        token,
        body: { profiles: [{ profileName: "prof-10m", priceTaka: 500, realSpeedMbps: 10 }] },
      });
      expect(selSync.status).toBe(200);

      // Select Clients names the profiles that still need a package, with their users and speed
      const preview = await call("GET", `/v1/merchant/routers/${routerId}/sync-preview`, { token });
      expect(preview.json.unmappedProfiles).toEqual([{ profile: "prof-other", userCount: 1, rateLimit: "5M/5M", speedMbps: 5 }]);

      // The background run reads the router but never adds clients nobody picked
      const clientCount = async () =>
        Number((await db.admin`SELECT count(*) AS n FROM clients WHERE tenant_id = ${seed.tenantId} AND pppoe_username = 'existing_10m'`)[0]!["n"]);
      await db.admin`UPDATE routers SET auto_heal = false WHERE id = ${badRouter.json.id}`;
      await tenantTx(db.sql, { tenantId: seed.tenantId }, (tx) => pollTenantRouters(tx, seed.tenantId, kek, new Date(), { reconcileSecrets: true }));
      expect(await clientCount()).toBe(0);
      expect(await row(routerId)).toMatchObject({ status: "connected", pollReachable: true });

      // A blacklisted user stays out of a full sync too
      await call("POST", `/v1/merchant/routers/${routerId}/blacklist`, { token, body: { usernames: ["existing_10m"] } });
      expect((await call("POST", `/v1/merchant/routers/${routerId}/sync-users-live`, { token })).json.importedCount).toBe(0);
      expect(await clientCount()).toBe(0);
      await call("DELETE", `/v1/merchant/routers/${routerId}/blacklist/existing_10m`, { token });

      // Acceptance 3: User Sync imports only prof-10m user (existing_10m), lists prof-other (ignored_other) in skippedUnmatched
      const userSync = await call("POST", `/v1/merchant/routers/${routerId}/sync-users-live`, { token });
      expect(userSync.status).toBe(200);
      expect(userSync.json.importedCount).toBe(1);
      expect(userSync.json.onlineUsers).toBe(1);
      expect((userSync.json.skippedUnmatched as { pppoeUsername: string }[]).some((x) => x.pppoeUsername === "ignored_other")).toBe(true);

      // Acceptance 4: Add a test client (Less Info, 6 fields) -> secret visible on router with right profile & comment
      const less = await call("POST", "/v1/merchant/clients/less-info", {
        token,
        body: {
          pppoeUsername: "live_test_1",
          pppoePassword: "pw_live_1",
          name: "Live Test Client",
          phone: "+8801711888777",
          packageId: seed.packageIds[0],
          expireDate: "2026-12-01", connectionDate: "2026-11-01",
          routerId,
        },
      });
      expect(less.status).toBe(201);
      expect(less.json.livePushed).toBe(true);
      const clientId = less.json.id as string;
      expect(fake.secrets.some((s) => s.name === "live_test_1" && s.comment?.includes("Live Test Client"))).toBe(true);

      // Acceptance 5: Delete secret on router -> next sync recreates it (Auto-Heal)
      const idx = fake.secrets.findIndex((s) => s.name === "live_test_1");
      fake.secrets.splice(idx, 1);
      expect(fake.secrets.some((s) => s.name === "live_test_1")).toBe(false);

      const healSync = await call("POST", `/v1/merchant/routers/${routerId}/sync-users-live`, { token });
      expect(healSync.json.restoredCount).toBeGreaterThanOrEqual(1);
      expect(fake.secrets.some((s) => s.name === "live_test_1")).toBe(true);
      const alertsRes = await call("GET", "/v1/merchant/routers/alerts", { token });
      expect(alertsRes.status).toBe(200);
      expect((alertsRes.json.items as { alertType: string }[]).some((a) => a.alertType === "auto_heal_restore")).toBe(true);

      // Acceptance 6: Expire test client -> secret disabled; pay bill -> secret re-enabled
      await tenantTx(db.sql, { tenantId: seed.tenantId }, async (tx) => {
        await tx`UPDATE clients SET due_paisa = 50000 WHERE id = ${clientId}`;
        await runAutoExpire1159(tx, seed.tenantId, "2026-12-04");
      });
      await call("POST", `/v1/merchant/clients/${clientId}/push-secret`, { token, body: { clearActiveSession: true } });
      expect(fake.secrets.find((s) => s.name === "live_test_1")?.disabled).toBe("yes");

      await call("POST", "/v1/merchant/billing/collect-v2", {
        token,
        headers: { "idempotency-key": "pay-live-test-1" },
        body: { clientId, amountTaka: 500, method: "cash" },
      });
      await call("POST", `/v1/merchant/clients/${clientId}/push-secret`, { token });
      expect(fake.secrets.find((s) => s.name === "live_test_1")?.disabled).toBe("no");

      // Acceptance 7: Move client to Trash -> secret removed from router immediately and NOT recreated by later syncs
      await call("DELETE", `/v1/merchant/clients/${clientId}`, { token });
      expect(fake.secrets.some((s) => s.name === "live_test_1")).toBe(false);
      const trashSync = await call("POST", `/v1/merchant/routers/${routerId}/sync-users-live`, { token });
      expect(trashSync.status).toBe(200);
      expect(fake.secrets.some((s) => s.name === "live_test_1")).toBe(false);

      // Select Clients: give the last profile a package, then save the picked user with an expiry date
      for (const [name, comment] of Object.entries({ pick_own: "Rahim / OWN-77", pick_auto: "", pick_taken: "", pick_dup1: "", pick_dup2: "" })) {
        fake.secrets.push({ ".id": `*${name}`, name, password: "pw", service: "pppoe", profile: "prof-other", comment, disabled: "no" });
      }
      const pick = { usernames: ["ignored_other"], expiresOn: "2027-01-31" };
      const early = await call("POST", `/v1/merchant/routers/${routerId}/select-clients-import`, { token, body: pick });
      expect(early.json).toMatchObject({ importedCount: 0, skipped: 1 });
      await call("POST", `/v1/merchant/routers/${routerId}/sync-packages-live`, {
        token,
        body: { profiles: [{ profileName: "prof-other", aliasName: "Bronze", priceTaka: 300, realSpeedMbps: 5 }] },
      });
      const picked = await call("POST", `/v1/merchant/routers/${routerId}/select-clients-import`, { token, body: pick });
      expect(picked.json).toMatchObject({ importedCount: 1, skipped: 0 });
      const [saved] = await db.admin`
        SELECT p.name, c.expires_on::text AS expires FROM clients c JOIN packages p ON p.id = c.package_id
        WHERE c.tenant_id = ${seed.tenantId} AND c.pppoe_username = 'ignored_other'`;
      expect(saved).toMatchObject({ name: "Bronze", expires: "2027-01-31" });
      const after = await call("GET", `/v1/merchant/routers/${routerId}/sync-preview`, { token });
      expect(after.json.unmappedProfiles).toEqual([]);

      // Client IDs chosen while importing: own ID, automatic ID, an ID that is taken and one given twice
      const [firstClient] = await db.admin`SELECT code FROM clients WHERE tenant_id = ${seed.tenantId} AND pppoe_username = 'ignored_other'`;
      const withIds = await call("POST", `/v1/merchant/routers/${routerId}/select-clients-import`, {
        token,
        body: {
          usernames: ["pick_auto", "pick_own", "pick_taken", "pick_dup1", "pick_dup2"],
          expiresOn: "2027-01-31",
          codes: { pick_own: " OWN-77 ", pick_auto: "", pick_taken: String(firstClient!.code).toLowerCase(), pick_dup1: "SAME-1", pick_dup2: "same-1" },
        },
      });
      expect(withIds.status).toBe(201);
      expect(withIds.json).toMatchObject({ importedCount: 2, skipped: 3 });
      expect(Object.fromEntries(withIds.json.skippedRows.map((r: { pppoeUsername: string; reasonKey: string }) => [r.pppoeUsername, r.reasonKey])))
        .toEqual({ pick_taken: "code_taken", pick_dup1: "code_duplicate", pick_dup2: "code_duplicate" });
      const saved2 = await db.admin`SELECT id, pppoe_username::text AS u, code, name FROM clients WHERE tenant_id = ${seed.tenantId} AND pppoe_username::text LIKE 'pick_%' ORDER BY 2`;
      expect(saved2.map((r) => r.u)).toEqual(["pick_auto", "pick_own"]);
      expect(saved2[0]!.code).toBeTruthy();
      expect(saved2[1]).toMatchObject({ code: "OWN-77", name: "Rahim" });

      // Milestone 2: One-click create missing profile (prof-20m) + Bulk Push
      const createProf = await call("POST", `/v1/merchant/routers/${routerId}/create-profile`, {
        token,
        body: { packageId: seed.packageIds[1] },
      });
      expect(createProf.status).toBe(201);
      expect(fake.profiles.some((p) => p.name === "prof-20m")).toBe(true);

      // Nothing is pushed unless the clients are named
      const before = JSON.stringify(fake.secrets);
      expect((await call("POST", `/v1/merchant/routers/${routerId}/bulk-push`, { token })).status).toBe(400);
      expect((await call("POST", `/v1/merchant/routers/${routerId}/bulk-push`, { token, body: { clientIds: [] } })).status).toBe(400);

      // The check before a push reads only and names every change; it never shows a password
      const check = await call("POST", `/v1/merchant/routers/${routerId}/push-preview`, { token, body: {} });
      expect(check.status).toBe(200);
      const rowOf = (login: string) => check.json.items.find((r: { login: string }) => r.login === login);
      expect(rowOf("pick_own")).toMatchObject({ action: "same", changes: [], blocked: null, comment: "Rahim / OWN-77", onThisRouter: true });
      expect(rowOf("pick_auto")).toMatchObject({ action: "update", changes: ["comment"], currentComment: "", comment: `pick_auto / ${saved2[0]!.code}` });
      expect(Object.keys(rowOf("pick_own")).some((k) => /pw|password/i.test(k))).toBe(false);
      expect(JSON.stringify(fake.secrets)).toBe(before);

      const bulk = await call("POST", `/v1/merchant/routers/${routerId}/bulk-push`, { token, body: { clientIds: [saved2[0]!.id] } });
      expect(bulk.status).toBe(200);
      expect(bulk.json).toMatchObject({ created: 0, updated: 1, pushed: 1, failed: 0 });
      // Only the picked user changed, and its MikroTik comment is "name / client ID"
      expect(fake.secrets.find((x) => x.name === "pick_auto")?.comment).toBe(`pick_auto / ${saved2[0]!.code}`);
      const others = (list: { name: string }[]) => list.filter((x) => x.name !== "pick_auto");
      expect(others(fake.secrets)).toEqual(others(JSON.parse(before)));
      expect(typeof bulk.json.created).toBe("number");
      expect(typeof bulk.json.skipped).toBe("number");
      expect(typeof bulk.json.failed).toBe("number");

      // Every list takes the same page sizes and sorts on the server, by each column, whole list first
      const listOf = async (path: string) => {
        const r = await call("GET", `/v1/merchant/${path}`, { token });
        expect(r.status, path).toBe(200);
        return r.json as { items: Record<string, string>[]; total: number; totalPages: number };
      };
      const all = await listOf("clients?pageSize=10000&sort=code&dir=asc");
      expect(all.items.length).toBe(all.total);
      expect(all.totalPages).toBe(1);
      const down = await listOf("clients?pageSize=1&sort=pppoe&dir=desc");
      expect(down.items.length).toBe(1);
      expect(down.items[0]!.pppoeUsername).toBe(all.items.map((r) => r.pppoeUsername!.toLowerCase()).sort().at(-1));
      for (const key of ["code", "pppoe", "zone", "package", "bill", "expires", "status", "no;such--column"]) {
        await listOf(`clients?pageSize=500&dir=desc&sort=${encodeURIComponent(key)}`);
      }
      for (const key of ["name", "pppoe", "package", "ip", "mac", "router", "since", "upload", "download", "status", "nope"]) {
        await listOf(`online?pageSize=500&sort=${key}&dir=desc`);
      }
      for (const key of ["pppoe", "name", "ip", "publicIp", "mac", "router", "olt", "started", "ended", "duration", "nope"]) {
        await listOf(`ip-logs/history?pageSize=500&sort=${key}&dir=desc`);
      }

      // Verify RADIUS endpoints are removed (RouterOS API only)
      const noRadius = await call("GET", "/v1/merchant/radius/nas", { token });
      expect(noRadius.status).toBe(404);
    } finally {
      await fake.close();
    }
  });

  it("handles pre-6.43 challenge login, empty password, host:port normalization, saved-password edit test, useTls storage, and 502 error mapping", async () => {
    const challengeHex = "0102030405060708090a0b0c0d0e0f10";
    const expectedEmptyMd5 = createHash("md5")
      .update(Buffer.concat([Buffer.from([0]), Buffer.from("", "utf8"), Buffer.from(challengeHex, "hex")]))
      .digest("hex");

    const legacySrv = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      let words: string[] = [];
      sock.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        let off = 0;
        while (off < buf.length) {
          const li = decodeRouterOsLength(buf, off);
          if (!li || off + li.bytesRead + li.length > buf.length) break;
          off += li.bytesRead;
          if (li.length === 0) {
            const cmd = words[0] ?? "";
            const attrs: Record<string, string> = {};
            for (const item of words.slice(1)) {
              if (item.startsWith("=")) {
                const i = item.indexOf("=", 1);
                if (i > 1) attrs[item.slice(1, i)] = item.slice(i + 1);
              }
            }
            words = [];
            const send = (s: string[]) => sock.write(encodeRouterOsSentence(s));
            if (cmd === "/login") {
              if (attrs["password"] !== undefined) {
                // Legacy pre-6.43 rejects =password= parameter with !trap followed by !done
                send(["!trap", "=message=unknown parameter"]);
                send(["!done"]);
              } else if (attrs["response"] === `00${expectedEmptyMd5}` && attrs["name"] === "admin") {
                send(["!done"]);
              } else if (!attrs["response"]) {
                send(["!done", `=ret=${challengeHex}`]);
              } else {
                send(["!trap", "=message=invalid user name or password"]);
                send(["!done"]);
              }
            } else if (cmd === "/system/identity/print") {
              send(["!re", "=name=Legacy-RB750"]);
              send(["!done"]);
            } else if (cmd === "/system/resource/print") {
              send(["!re", "=board-name=RB750Gr3", "=version=6.42.12", "=uptime=3d2h"]);
              send(["!done"]);
            } else {
              send(["!done"]);
            }
          } else {
            words.push(buf.subarray(off, off + li.length).toString("utf8"));
            off += li.length;
          }
        }
        if (off > 0) buf = buf.subarray(off);
      });
    });

    const legacyPort = await new Promise<number>((res) => {
      legacySrv.listen(0, "127.0.0.1", () => res((legacySrv.address() as net.AddressInfo).port));
    });

    try {
      const seed = await seedDemoMerchant(db.admin, kek, {
        slug: "mkt-legacy",
        email: "legacy@mkt.test",
        password: "DemoMerchant!2026",
      });
      const login = await call("POST", "/v1/auth/login", {
        body: { email: "legacy@mkt.test", password: "DemoMerchant!2026" },
      });
      const token = login.json.token as string;

      // 1. Pre-6.43 challenge login + empty password + host:port pasted + 127.0.0.1:3000 loopback origin
      const testLegacy = await call("POST", "/v1/merchant/routers/test-connection", {
        token,
        headers: { origin: "http://127.0.0.1:3000" },
        body: { host: `127.0.0.1:${legacyPort}`, apiPort: 8728, username: "admin", password: "" },
      });
      expect(testLegacy.status).toBe(200);
      expect(testLegacy.json.ok).toBe(true);
      expect(testLegacy.json.model).toBe("RB750Gr3");
      expect(testLegacy.json.version).toBe("6.42.12");

      // 2. Save router with empty password + useTls: false, then Edit-test with saved password
      const created = await call("POST", "/v1/merchant/routers", {
        token,
        body: { name: "Legacy-RB", host: `http://127.0.0.1:${legacyPort}`, apiPort: 8728, username: "admin", password: "", useTls: false },
      });
      expect(created.status).toBe(201);
      const rid = created.json.id as string;

      const editTest = await call("POST", "/v1/merchant/routers/test-connection", {
        token,
        body: { routerId: rid, useSavedPassword: true, host: "127.0.0.1", apiPort: legacyPort, username: "admin", password: "", useTls: false },
      });
      expect(editTest.status).toBe(200);
      expect(editTest.json.ok).toBe(true);

      // 3. useTls persists when saving an API-SSL router (port 8729)
      const sslRouter = await call("POST", "/v1/merchant/routers", {
        token,
        body: { name: "SSL-CCR", host: "127.0.0.1", apiPort: 8729, username: "admin", password: "pw", useTls: true },
      });
      expect(sslRouter.status).toBe(201);
      const list = await call("GET", "/v1/merchant/routers", { token });
      const sslRow = (list.json.items as { id: string; useTls: boolean }[]).find((r) => r.id === sslRouter.json.id);
      expect(sslRow?.useTls).toBe(true);

      // 4. profiles-live on unreachable seeded router returns 502 with diagnostic reason, NOT 500 internal error
      const profFail = await call("GET", `/v1/merchant/routers/${seed.routerId}/profiles-live`, { token });
      expect(profFail.status).toBe(502);
      expect(String(profFail.json.title)).not.toBe("internal error");
    } finally {
      await new Promise<void>((res) => legacySrv.close(() => res()));
    }
  }, 15_000);
});

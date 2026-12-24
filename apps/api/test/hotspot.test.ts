import { randomUUID } from "node:crypto";
import net from "node:net";
import { generateKey } from "@isp/crypto";
import { decodeRouterOsLength, encodeRouterOsSentence, hotspotTick, seedDemoMerchant } from "@isp/db";
import { dhakaToday } from "@isp/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";
import { createApp } from "../src/app.js";

type Row = Record<string, string>;

/** A MikroTik with a hotspot server, speaking the real RouterOS API protocol over TCP. */
function fakeRouter() {
  const t: Record<string, Row[]> = {
    "/ip/hotspot": [{ ".id": "*1", name: "hotspot1", interface: "bridge", "address-pool": "hs-pool", profile: "hsprof1", disabled: "false" }],
    "/ip/hotspot/profile": [{ ".id": "*1", name: "hsprof1", "dns-name": "wifi.shop.test" }],
    "/ip/hotspot/user/profile": [{ ".id": "*0", name: "default", "shared-users": "1" }],
    "/ip/hotspot/user": [{ ".id": "*F0", name: "by_hand", comment: "do not touch", uptime: "0s" }],
    "/ip/hotspot/active": [],
    "/ip/hotspot/cookie": [],
  };
  let next = 100;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    let buf = Buffer.alloc(0);
    let words: string[] = [];
    const say = (...w: string[]) => sock.write(encodeRouterOsSentence(w));
    const trap = (m: string) => (say("!trap", `=message=${m}`), say("!done"));
    const run = (w: string[]) => {
      const attrs: Row = {};
      const where: Row = {};
      for (const x of w.slice(1)) {
        const i = x.indexOf("=", 1);
        if (i > 1) (x.startsWith("?") ? where : attrs)[x.slice(1, i)] = x.slice(i + 1);
      }
      if (w[0] === "/login") return attrs["name"] === "api_user" && attrs["password"] === "router-secret" ? say("!done") : trap("invalid user name or password");
      const cut = w[0]!.lastIndexOf("/");
      const rows = t[w[0]!.slice(0, cut)];
      const verb = w[0]!.slice(cut + 1);
      if (!rows) return trap("no such command");
      if (verb === "print") {
        for (const r of rows.filter((x) => Object.entries(where).every(([k, v]) => x[k] === v))) say("!re", ...Object.entries(r).map(([k, v]) => `=${k}=${v}`));
        return say("!done");
      }
      if (verb === "add") {
        if (rows.some((r) => r["name"] === attrs["name"])) return trap("already have user with this name");
        if (w[0]!.includes("/user/add") && !t["/ip/hotspot/user/profile"]!.some((p) => p["name"] === attrs["profile"])) return trap("input does not match any value of profile");
        rows.push({ ".id": `*${(next++).toString(16).toUpperCase()}`, ...attrs });
        return say("!done");
      }
      const at = rows.findIndex((r) => r[".id"] === attrs[".id"]);
      if (at < 0) return trap("no such item");
      if (verb === "remove") rows.splice(at, 1);
      if (verb === "set") Object.assign(rows[at]!, attrs);
      if (verb === "reset-counters") Object.assign(rows[at]!, { uptime: "0s", "bytes-in": "0", "bytes-out": "0" });
      return say("!done");
    };
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let off = 0;
      for (;;) {
        const len = decodeRouterOsLength(buf, off);
        if (!len || off + len.bytesRead + len.length > buf.length) break;
        off += len.bytesRead;
        if (len.length === 0) run(words.splice(0));
        else words.push(buf.subarray(off, off + len.length).toString("utf8"));
        off += len.length;
      }
      buf = buf.subarray(off);
    });
  });
  const listen = (port = 0) => new Promise<number>((res) => server.listen(port, "127.0.0.1", () => res((server.address() as net.AddressInfo).port)));
  return {
    t, listen,
    users: () => t["/ip/hotspot/user"]!,
    user: (name: string) => t["/ip/hotspot/user"]!.find((u) => u["name"] === name),
    close: () => new Promise<void>((res) => {
      server.close(() => res());
      for (const s of sockets) s.destroy();
    }),
  };
}

let db: TestDb;
let app: ReturnType<typeof createApp>;
const kek = generateKey();
const PASSWORD = "DemoMerchant!2026";

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await app.request(path.startsWith("/v1") ? path : `/v1/merchant/hotspot${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> };
}
const signIn = async (email: string) => (await call("POST", "/v1/auth/login", undefined, { email, password: PASSWORD })).json["token"] as string;

interface Shop { token: string; tenantId: string; routerId: string; router: ReturnType<typeof fakeRouter>; port: number; voucherPkg: string; monthlyPkg: string }
async function openShop(slug: string): Promise<Shop> {
  const seed = await seedDemoMerchant(db.admin, kek, { slug, email: `owner@${slug}.test`, password: PASSWORD });
  // The seeded router stands for one that never answers; this port refuses at once instead of timing out.
  await db.admin`UPDATE routers SET host = '127.0.0.1', api_port = 1 WHERE tenant_id = ${seed.tenantId}`;
  const token = await signIn(`owner@${slug}.test`);
  const router = fakeRouter();
  const port = await router.listen();
  const r = await call("POST", "/v1/merchant/routers", token, { name: "Hotspot-RB", host: "127.0.0.1", apiPort: port, username: "api_user", password: "router-secret" });
  expect(r.status, JSON.stringify(r.json)).toBeLessThan(300);
  const [row] = await db.admin<{ id: string }[]>`SELECT id FROM routers WHERE tenant_id = ${seed.tenantId} AND name = 'Hotspot-RB'`;
  const v = await call("POST", "/packages", token, { kind: "voucher", name: "1 Day", pricePaisa: 2000, validityMinutes: 1440, dataLimitMb: 500, downMbps: 5, upMbps: 2.5, sharedUsers: 1 });
  const m = await call("POST", "/packages", token, { kind: "monthly", name: "Monthly 10M", pricePaisa: 50000, downMbps: 10, upMbps: 10 });
  expect([v.status, m.status]).toEqual([201, 201]);
  return { token, tenantId: seed.tenantId, routerId: row!.id, router, port, voucherPkg: v.json["id"], monthlyPkg: m.json["id"] };
}

let a: Shop;
let b: Shop;
beforeAll(async () => {
  db = await startTestDb();
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  a = await openShop("hs-a");
  b = await openShop("hs-b");
});
afterAll(async () => {
  await a?.router.close();
  await b?.router.close();
  await db?.stop();
});

describe("Hotspot", () => {
  it("shows which MikroTik runs a hotspot, and no numbers for one that does not answer", async () => {
    const live = (await call("GET", "/routers/live", a.token)).json["items"] as Row[];
    const mine = live.find((r) => r["id"] === a.routerId)!;
    expect(mine).toMatchObject({ ok: true, servers: [{ name: "hotspot1", interface: "bridge", dnsName: "wifi.shop.test", disabled: false }], userCount: 1, activeCount: 0 });
    const dead = live.find((r) => r["id"] !== a.routerId && r["reasonKey"] !== undefined)!;
    expect(dead["ok"]).toBe(false);
    expect(dead).not.toHaveProperty("userCount");
  });

  it("puts a voucher batch on the router, prints it, sells it once and books the money", async () => {
    const made = await call("POST", "/vouchers", a.token, { packageId: a.voucherPkg, routerId: a.routerId, quantity: 60 });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    expect(made.json["push"]).toEqual({ state: "pushed", reasonKey: null });

    const print = (await call("GET", `/batches/${made.json["id"]}/print`, a.token)).json;
    expect(print["cards"]).toHaveLength(60);
    const code = print["cards"][0].code as string;
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{8}$/);
    expect(a.router.users()).toHaveLength(61);
    expect(a.router.user("by_hand")).toMatchObject({ comment: "do not touch" });
    const onRouter = a.router.user(code)!;
    expect(onRouter).toMatchObject({ password: code, "limit-uptime": "1440m", "limit-bytes-total": String(500 * 1024 * 1024), disabled: "no" });
    expect(a.router.t["/ip/hotspot/user/profile"]!.find((p) => p["name"] === onRouter["profile"])).toMatchObject({ "rate-limit": "2500k/5M", "shared-users": "1" });

    // The code is stored encrypted: nothing readable in the table.
    const [row] = await db.admin`SELECT code_enc, code_tail FROM hotspot_vouchers WHERE batch_id = ${made.json["id"]} AND serial = 1`;
    expect((row!["code_enc"] as Buffer).includes(Buffer.from(code))).toBe(false);

    const list = (await call("GET", `/vouchers?q=${code.toLowerCase()}`, a.token)).json;
    expect(list["items"].map((v: Row) => v["code"])).toContain(code);
    const three = (await call("GET", "/vouchers?pageSize=3&sort=batchNo&dir=asc", a.token)).json;
    expect([three["total"], three["items"].length]).toEqual([60, 3]);

    const before = (await call("GET", `/v1/merchant/accounts/summary?month=${dhakaToday().slice(0, 7)}`, a.token)).json;
    const sale = { ids: three["items"].map((v: Row) => v["id"]), method: "cash", requestKey: randomUUID() };
    const sold = await call("POST", "/vouchers/sell", a.token, sale);
    expect(sold.json).toMatchObject({ count: 3, amountPaisa: 6000 });
    expect((await call("POST", "/vouchers/sell", a.token, sale)).json["saleId"]).toBe(sold.json["saleId"]); // same click sent twice
    const twice = await call("POST", "/vouchers/sell", a.token, { ...sale, requestKey: randomUUID() });
    expect([twice.status, twice.json["code"]]).toEqual([409, "hs_not_sellable"]);
    const after = (await call("GET", `/v1/merchant/accounts/summary?month=${dhakaToday().slice(0, 7)}`, a.token)).json;
    expect(after["incomePaisa"] - before["incomePaisa"]).toBe(6000);
    expect(after["cashBalancePaisa"] - before["cashBalancePaisa"]).toBe(6000);
    const [books] = await db.admin`
      SELECT sum(l.debit)::int AS debit, sum(l.credit)::int AS credit FROM hotspot_sales s JOIN journal_lines l ON l.entry_id = s.journal_entry_id WHERE s.id = ${sold.json["saleId"]}`;
    expect(books).toMatchObject({ debit: 6000, credit: 6000 });
    expect((await call("GET", "/dashboard", a.token)).json).toMatchObject({ vouchers: { unused: 60, inStock: 57, waiting: 0 }, income: { voucherPaisa: 6000, todayPaisa: 6000 } });
    const logged = (await db.admin`SELECT action FROM activity_log WHERE tenant_id = ${a.tenantId}`).map((x) => x["action"]);
    expect(logged).toEqual(expect.arrayContaining(["hotspot.vouchers.created", "hotspot.vouchers.printed", "hotspot.vouchers.sold"]));
  });

  it("reads first use from the router, ends a voucher when its time or data is gone, and shows who is online", async () => {
    const items = (await call("GET", "/vouchers?pageSize=3", a.token)).json["items"] as Row[];
    const [timed, spent, off] = items as [Row, Row, Row];
    a.router.t["/ip/hotspot/active"]!.push({ ".id": "*A1", user: timed["code"]!, address: "10.5.50.7", "mac-address": "AA:BB:CC:00:11:22", server: "hotspot1", uptime: "10m", "bytes-in": "1000", "bytes-out": "9000" });
    Object.assign(a.router.user(spent["code"]!)!, { uptime: "2h", "bytes-in": "0", "bytes-out": String(500 * 1024 * 1024) });

    const active = (await call("GET", "/active", a.token)).json;
    expect(active["items"]).toEqual([expect.objectContaining({ user: timed["code"], kind: "voucher", packageName: "1 Day", uptimeSeconds: 600, address: "10.5.50.7" })]);

    const now = new Date();
    await hotspotTick(db.sql, a.tenantId, kek, now);
    const state = async (id: string) => (await db.admin`SELECT status, push_state, first_used_at, expires_at, used_bytes::int AS used FROM hotspot_vouchers WHERE id = ${id}`)[0]!;
    const used = await state(timed["id"]!);
    expect(used).toMatchObject({ status: "active", used: 10_000 });
    expect(now.getTime() - (used["first_used_at"] as Date).getTime()).toBe(600_000);
    expect((used["expires_at"] as Date).getTime() - now.getTime()).toBe(1430 * 60_000);
    expect(await state(spent["id"]!)).toMatchObject({ status: "expired", push_state: "pending" });

    await hotspotTick(db.sql, a.tenantId, kek, now);
    expect(a.router.user(spent["code"]!)).toBeUndefined();

    await hotspotTick(db.sql, a.tenantId, kek, new Date(now.getTime() + 1431 * 60_000));
    expect(await state(timed["id"]!)).toMatchObject({ status: "expired", push_state: "pushed" });
    expect(a.router.user(timed["code"]!)).toBeUndefined();
    expect(a.router.t["/ip/hotspot/active"]).toHaveLength(0);

    expect((await call("POST", "/vouchers/status", a.token, { ids: [off["id"]], enabled: false })).json).toMatchObject({ count: 1, push: { state: "pushed" } });
    expect(a.router.user(off["code"]!)).toMatchObject({ disabled: "yes" });
    await call("POST", "/vouchers/status", a.token, { ids: [off["id"]], enabled: true });
    expect(a.router.user(off["code"]!)).toMatchObject({ disabled: "no" });
    expect((await state(off["id"]!))["status"]).toBe("unused");
  });

  it("keeps everything waiting while the router is off and sends it when it is back", async () => {
    const r = b.router;
    await r.close();
    const made = await call("POST", "/vouchers", b.token, { packageId: b.voucherPkg, routerId: b.routerId, quantity: 5 });
    expect(made.status).toBe(201);
    expect(made.json["push"]["state"]).toBe("pending");
    expect(made.json["push"]["reasonKey"]).toBeTruthy();
    const list = (await call("GET", "/vouchers", b.token)).json["items"] as Row[];
    expect(list.every((v) => v["pushState"] === "pending" && !!v["pushError"])).toBe(true);
    expect((await call("GET", "/active", b.token)).json).toMatchObject({ items: [], routers: expect.arrayContaining([expect.objectContaining({ id: b.routerId, ok: false })]) });
    const kick = await call("POST", "/active/kick", b.token, { routerId: b.routerId, id: "*A1", user: "x" });
    expect([kick.status, kick.json["code"]]).toEqual([503, "hs_router_off"]);

    b.router = fakeRouter();
    await b.router.listen(b.port);
    await hotspotTick(db.sql, b.tenantId, kek);
    expect(b.router.users()).toHaveLength(6);
    expect((await call("GET", "/dashboard", b.token)).json["vouchers"]).toMatchObject({ unused: 5, waiting: 0 });
  });

  it("runs a monthly client: first payment, expiry, renewal, edit, trash and restore", async () => {
    const base = { name: "Rahim Store", phone: "01712345678", username: "rahim.hs", password: "pass-1234", packageId: b.monthlyPkg, routerId: b.routerId };
    const add = await call("POST", "/clients", b.token, { ...base, payment: { months: 1, method: "bkash", requestKey: randomUUID() } });
    expect(add.status, JSON.stringify(add.json)).toBe(201);
    const id = add.json["id"] as string;
    expect(add.json).toMatchObject({ code: "HS-0001", push: { state: "pushed" } });
    expect(b.router.user("rahim.hs")).toMatchObject({ password: "pass-1234", disabled: "no", "limit-uptime": "0m" });
    expect((await call("POST", "/clients", b.token, { ...base, username: "RAHIM.hs", expiresOn: dhakaToday() })).json["code"]).toBe("hs_username_taken");
    expect((await call("GET", "/dashboard", b.token)).json["income"]).toMatchObject({ monthlyPaisa: 50000 });

    // The last day still works; the day after, the line is turned off and an open login ends.
    b.router.t["/ip/hotspot/active"]!.push({ ".id": "*B1", user: "rahim.hs", uptime: "1h" });
    const lastDay = new Date(`${add.json["expiresOn"]}T12:00:00Z`);
    await hotspotTick(db.sql, b.tenantId, kek, lastDay);
    expect(b.router.user("rahim.hs")).toMatchObject({ disabled: "no" });
    await hotspotTick(db.sql, b.tenantId, kek, new Date(lastDay.getTime() + 86_400_000));
    expect(b.router.user("rahim.hs")).toMatchObject({ disabled: "yes" });
    expect(b.router.t["/ip/hotspot/active"]).toHaveLength(0);
    expect((await call("GET", "/clients?status=expired", b.token)).json).toMatchObject({ total: 1 });
    expect((await db.admin`SELECT 1 FROM activity_log WHERE tenant_id = ${b.tenantId} AND action = 'hotspot.client.expired'`).length).toBe(1);

    await db.admin`UPDATE hotspot_clients SET expires_on = ${dhakaToday()}::date - 40 WHERE id = ${id}`;
    const pay = { months: 2, method: "cash", requestKey: randomUUID() };
    const renew = await call("POST", `/clients/${id}/renew`, b.token, pay);
    const [want] = await db.admin`SELECT (${dhakaToday()}::date + interval '2 months')::date::text AS day`;
    expect(renew.json).toMatchObject({ amountPaisa: 100000, expiresOn: want!["day"], push: { state: "pushed" } });
    expect((await call("POST", `/clients/${id}/renew`, b.token, pay)).json["expiresOn"]).toBe(want!["day"]); // sent twice, counted once
    expect((await db.admin`SELECT 1 FROM hotspot_sales WHERE hotspot_client_id = ${id}`).length).toBe(2);
    expect(b.router.user("rahim.hs")).toMatchObject({ disabled: "no" });

    const edit = await call("PATCH", `/clients/${id}`, b.token, { name: "Rahim Store", phone: null, packageId: b.monthlyPkg, mac: "aa-bb-cc-dd-ee-ff", password: "new-5678", expiresOn: want!["day"], enabled: false });
    expect(edit.status, JSON.stringify(edit.json)).toBe(200);
    expect(b.router.user("rahim.hs")).toMatchObject({ password: "new-5678", "mac-address": "AA:BB:CC:DD:EE:FF", disabled: "yes" });
    expect((await call("GET", `/clients/${id}/password`, b.token)).json["password"]).toBe("new-5678");
    const log = JSON.stringify(await db.admin`SELECT diff FROM activity_log WHERE tenant_id = ${b.tenantId}`);
    expect(log).not.toContain("new-5678");
    expect(log).not.toContain("pass-1234");

    await call("DELETE", `/clients/${id}`, b.token);
    expect(b.router.user("rahim.hs")).toBeUndefined();
    expect((await call("GET", "/clients?trash=1", b.token)).json).toMatchObject({ total: 1 });
    await call("POST", `/clients/${id}/restore`, b.token);
    expect(b.router.user("rahim.hs")).toBeUndefined(); // restored, but still turned off by hand
    await call("PATCH", `/clients/${id}`, b.token, { name: "Rahim Store", packageId: b.monthlyPkg, expiresOn: want!["day"], enabled: true });
    expect(b.router.user("rahim.hs")).toMatchObject({ password: "new-5678", "mac-address": "00:00:00:00:00:00", disabled: "no" });

    // A user someone made by hand on the router is left alone, and the client says why it is waiting.
    const clash = await call("POST", "/clients", b.token, { ...base, username: "by_hand", expiresOn: want!["day"] });
    expect(clash.json["push"]).toEqual({ state: "pending", reasonKey: "name_taken" });
    expect(b.router.user("by_hand")).toMatchObject({ comment: "do not touch" });
  });

  it("follows a package edit on the router and refuses to delete one in use", async () => {
    const edit = await call("PATCH", `/packages/${b.monthlyPkg}`, b.token, { name: "Monthly 20M", pricePaisa: 60000, downMbps: 20, upMbps: 20, sharedUsers: 2 });
    expect(edit.json["ok"], JSON.stringify(edit.json)).toBe(true);
    const profile = b.router.user("rahim.hs")!["profile"];
    expect(b.router.t["/ip/hotspot/user/profile"]!.find((p) => p["name"] === profile)).toMatchObject({ "rate-limit": "20M/20M", "shared-users": "2" });
    expect((await call("DELETE", `/packages/${b.monthlyPkg}`, b.token)).json["code"]).toBe("hs_package_in_use");
    const spare = await call("POST", "/packages", b.token, { kind: "monthly", name: "Spare", pricePaisa: 0, downMbps: 1, upMbps: 1 });
    expect((await call("POST", "/packages", b.token, { kind: "monthly", name: "SPARE", pricePaisa: 0, downMbps: 1, upMbps: 1 })).json["code"]).toBe("hs_name_taken");
    expect((await call("DELETE", `/packages/${spare.json["id"]}`, b.token)).status).toBe(200);
  });

  it("asks for the permission, hides codes from people who may only look, and never opens to resellers", async () => {
    const [owner] = await db.admin<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE email = 'owner@hs-a.test'`;
    const person = async (email: string, role: string, permissions: string[]) => {
      await db.admin`INSERT INTO users (tenant_id, name, email, role, password_hash, permissions) VALUES (${a.tenantId}, ${email}, ${email}, ${role}, ${owner!.password_hash}, ${permissions}::text[])`;
      return signIn(email);
    };
    const looker = await person("look@hs-a.test", "support", ["hotspot.view"]);
    const nobody = await person("none@hs-a.test", "support", []);
    const manager = await person("mgr@hs-a.test", "manager", []);
    const reseller = await person("res@hs-a.test", "reseller", ["hotspot.view", "hotspot.manage"]);

    const seen = (await call("GET", "/vouchers", looker)).json["items"] as Row[];
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((v) => /^•{5}[2-9A-Z]{3}$/.test(v["code"]!))).toBe(true);
    const full = (await call("GET", "/vouchers", manager)).json["items"] as Row[];
    expect(full.every((v) => /^[2-9A-Z]{8}$/.test(v["code"]!))).toBe(true);
    a.router.t["/ip/hotspot/active"]!.push({ ".id": "*C1", user: full[0]!["code"]!, "mac-address": "AA:BB:CC:00:11:33", uptime: "5s" });
    a.router.t["/ip/hotspot/cookie"]!.push({ ".id": "*K1", user: full[0]!["code"]!, "mac-address": "AA:BB:CC:00:11:33" });
    expect(JSON.stringify((await call("GET", "/active", looker)).json)).not.toContain(full[0]!["code"]!);

    const [batch] = (await call("GET", "/batches", looker)).json["items"] as Row[];
    const kick = { routerId: a.routerId, id: "*C1", user: full[0]!["code"]! };
    for (const token of [looker, nobody, reseller]) {
      for (const [m, p, body] of [
        ["POST", "/vouchers", { packageId: a.voucherPkg, routerId: a.routerId, quantity: 1 }], ["GET", `/batches/${batch!["id"]}/print`, undefined],
        ["POST", "/vouchers/sell", { ids: [seen[0]!["id"]], method: "cash", requestKey: randomUUID() }], ["POST", "/active/kick", kick], ["DELETE", `/packages/${a.voucherPkg}`, undefined],
      ] as const) expect((await call(m, p, token, body)).status, `${m} ${p}`).toBe(403);
    }
    for (const p of ["/dashboard", "/vouchers", "/clients", "/active", "/packages"]) {
      expect((await call("GET", p, nobody)).status).toBe(403);
      expect((await call("GET", p, reseller)).status).toBe(403);
    }
    expect((await call("POST", "/active/kick", manager, kick)).json).toEqual({ removed: 1 });
    expect([a.router.t["/ip/hotspot/active"]!.length, a.router.t["/ip/hotspot/cookie"]!.length]).toEqual([0, 0]);
    const [log] = await db.admin`SELECT diff FROM activity_log WHERE tenant_id = ${a.tenantId} AND action = 'hotspot.active.kicked'`;
    expect(JSON.stringify(log)).not.toContain(full[0]!["code"]!);
  });

  it("keeps two merchants apart, and the super admin away from codes", async () => {
    const [theirs] = (await call("GET", "/vouchers", b.token)).json["items"] as Row[];
    const [client] = (await call("GET", "/clients", b.token)).json["items"] as Row[];
    expect((await call("GET", "/clients", a.token)).json["total"]).toBe(0);
    expect((await call("POST", "/vouchers/sell", a.token, { ids: [theirs!["id"]], method: "cash", requestKey: randomUUID() })).status).toBe(404);
    expect((await call("POST", "/vouchers/status", a.token, { ids: [theirs!["id"]], enabled: false })).json["count"]).toBe(0);
    expect((await call("POST", `/clients/${client!["id"]}/renew`, a.token, { months: 1, method: "cash", requestKey: randomUUID() })).status).toBe(404);
    expect((await call("DELETE", `/clients/${client!["id"]}`, a.token)).status).toBe(404);
    expect((await call("POST", "/vouchers", a.token, { packageId: b.voucherPkg, routerId: a.routerId, quantity: 1 })).json["code"]).toBe("hs_package_off");
    expect((await call("POST", "/vouchers", a.token, { packageId: a.voucherPkg, routerId: b.routerId, quantity: 1 })).status).toBe(404);
    await expect(db.platformSql`SELECT code_enc FROM hotspot_vouchers LIMIT 1`).rejects.toThrow(/permission denied/);
    await expect(db.platformSql`SELECT password_enc FROM hotspot_clients LIMIT 1`).rejects.toThrow(/permission denied/);
  });
});

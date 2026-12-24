import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey } from "@isp/crypto";
import { seedDemoMerchant } from "@isp/db";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let tenantId = "";
let owner = "";
let popId = "";
let otherPopId = "";
let zoneId = "";
let mkt1 = "";
let mkt2 = "";
let oltOn1 = "";
let oltOn2 = "";
let pkg: string[] = [];

type Json = Record<string, any>;
async function call(cookie: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const r = await app.request(path.startsWith("/v1") ? path : `/v1/merchant${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, json: text.startsWith("{") ? JSON.parse(text) : {} };
}
async function login(email: string, password: string) {
  const r = await app.request("/v1/auth/login", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }),
  });
  expect(r.status).toBe(200);
  return r.headers.get("set-cookie")!.split(";")[0]!;
}
async function newReseller(name: string, extra: Json, cookie = owner) {
  const email = `${name}@rework.test`;
  const r = await call(cookie, "POST", "/resellers", { name, email, password: "abc123", ...extra });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return { id: r.json.id as string, cookie: await login(email, "abc123") };
}
const listed = async (id: string) => (await call(owner, "GET", "/resellers")).json.items.find((x: Json) => x.id === id) as Json;
const newClient = (cookie: string, user: string, extra: Json) =>
  call(cookie, "POST", "/clients/full", {
    pppoeUsername: user, pppoePassword: "pw123", name: user, phone: "01711112222", expireDate: "2027-01-10", connectionDate: "2026-11-01", ...extra,
  });
const shares = (resellerId: string) => db.admin<{ kind: string; amount: number }[]>`
  SELECT kind, amount_paisa::int AS amount FROM reseller_ledger WHERE reseller_id = ${resellerId} AND payment_id IS NOT NULL ORDER BY created_at, id`;

beforeAll(async () => {
  db = await startTestDb();
  const kek = generateKey();
  const seed = await seedDemoMerchant(db.admin, kek, { slug: "rework", email: "owner@rework.test", password: "Password!2026" });
  tenantId = seed.tenantId;
  popId = seed.popId;
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  owner = await login("owner@rework.test", "Password!2026");

  const [{ branch_id }] = (await db.admin`SELECT branch_id FROM pops WHERE id = ${popId}`) as any;
  [{ id: otherPopId }] = (await db.admin`INSERT INTO pops (tenant_id, branch_id, name) VALUES (${tenantId}, ${branch_id}, 'Other POP') RETURNING id`) as any;
  [{ id: zoneId }] = (await db.admin`INSERT INTO zones (tenant_id, pop_id, name) VALUES (${tenantId}, ${popId}, 'Merchant Zone') RETURNING id`) as any;
  const router = async (name: string) =>
    ((await db.admin`INSERT INTO routers (tenant_id, branch_id, name, host) VALUES (${tenantId}, ${branch_id}, ${name}, '10.9.9.9') RETURNING id`) as any)[0].id;
  mkt1 = await router("mkt1");
  mkt2 = await router("mkt2");
  for (const [i, price] of [[1, 52500], [2, 80000], [3, 100000]] as const) {
    const [p] = (await db.admin`
      INSERT INTO packages (tenant_id, name, price_paisa, real_speed_mbps, display_speed_mbps, mikrotik_profile)
      VALUES (${tenantId}, ${`RW-${i}`}, ${price}, ${i * 10}, ${i * 10}, ${`rw${i}`}) RETURNING id`) as any;
    pkg.push(p.id);
    await db.admin`
      INSERT INTO router_ppp_profiles ${db.admin([mkt1, mkt2].map((router_id) => ({ tenant_id: tenantId, router_id, profile_name: `rw${i}`, selected_for_sync: true, package_id: p.id })))}`;
  }
  const olt = async (name: string, router_id: string) =>
    ((await db.admin`INSERT INTO olts (tenant_id, branch_id, router_id, name, host) VALUES (${tenantId}, ${branch_id}, ${router_id}, ${name}, '10.9.9.8') RETURNING id`) as any)[0].id;
  oltOn1 = await olt("olt-1", mkt1);
  oltOn2 = await olt("olt-2", mkt2);
});
afterAll(async () => {
  await db?.stop();
});

describe("resellers: MikroTiks, packages, rates, places and trash", () => {
  it("asks for a POP, takes a 6-character password, and gives each MikroTik its own packages", async () => {
    const base = { name: "np", email: "np@rework.test", password: "abc123" };
    const noPop = await call(owner, "POST", "/resellers", base);
    expect([noPop.status, noPop.json.code]).toEqual([400, "pop_required"]);
    expect((await call(owner, "POST", "/resellers", { ...base, popId, password: "abc12" })).status).toBe(400);
    const wrongOlt = await call(owner, "POST", "/resellers", {
      ...base, popId, routerPackages: [{ routerId: mkt1, packages: [{ packageId: pkg[0] }] }], allowedOltIds: [oltOn2],
    });
    expect([wrongOlt.status, wrongOlt.json.code]).toEqual([400, "olt_not_permitted"]);

    const r = await newReseller("multi", {
      popId, promiseDays: 4, allowedOltIds: [oltOn1],
      routerPackages: [
        { routerId: mkt1, packages: [{ packageId: pkg[0] }, { packageId: pkg[1] }] },
        { routerId: mkt2, packages: [{ packageId: pkg[2] }] },
      ],
    });
    const row = await listed(r.id);
    expect(row).toMatchObject({ popId, promiseDays: 4, maxExtendDays: 4, hasOwnMikrotik: false });
    expect(row.packageRates).toHaveLength(3);
    expect(row.abilities).toMatchObject({ oltView: true, oltAdd: false, ownMikrotik: false, zones: true });

    const opts = (await call(r.cookie, "GET", "/hierarchy/options")).json;
    expect(opts.routers.map((x: Json) => x.name)).toEqual(["mkt1", "mkt2"]);
    expect(opts.pops).toEqual([{ id: popId, name: expect.any(String) }]);
    const sees = async (q: string) => (await call(r.cookie, "GET", `/packages${q}`)).json.items.map((p: Json) => p.name).sort();
    expect(await sees("")).toEqual(["RW-1", "RW-2", "RW-3"]);
    expect(await sees(`?routerId=${mkt2}`)).toEqual(["RW-3"]);

    // It sees the MikroTiks it was given and can do nothing with them.
    const given = (await call(r.cookie, "GET", "/my-routers")).json.items;
    expect(given.map((x: Json) => [x.name, x.packages.map((p: Json) => p.name)])).toEqual([["mkt1", ["RW-1", "RW-2"]], ["mkt2", ["RW-3"]]]);
    expect(JSON.stringify(given)).not.toContain("10.9.9.9");
    expect((await call(r.cookie, "PATCH", `/routers/${mkt1}`, { name: "x" })).status).toBe(403);

    const wrong = await newClient(r.cookie, "rw_wrong", { routerId: mkt1, packageId: pkg[2] });
    expect([wrong.status, wrong.json.code]).toEqual([403, "package_not_permitted"]);
    const ok = await newClient(r.cookie, "rw_ok", { routerId: mkt1, packageId: pkg[0] });
    expect(ok.status, JSON.stringify(ok.json)).toBe(201);
    const [cl] = await db.admin`SELECT pop_id, reseller_id FROM clients WHERE id = ${ok.json.id}`;
    expect(cl).toEqual({ pop_id: popId, reseller_id: r.id });

    // The merchant's OLT is there to look at, without its address; nothing on it can be changed.
    const olts = (await call(r.cookie, "GET", "/olts")).json.items;
    expect(olts.map((o: Json) => [o.name, o.host])).toEqual([["olt-1", ""]]);
    expect((await call(r.cookie, "PATCH", `/olts/${oltOn1}`, { name: "x" })).status).toBe(403);
    expect((await call(r.cookie, "GET", `/olts/${oltOn2}/onus`)).status).toBe(403);
    expect((await call(r.cookie, "GET", `/routers/${mkt1}/sessions`)).status).toBe(403);
  });

  it("lets a reseller with its own MikroTik add MikroTik and OLT, and nothing of the merchant's", async () => {
    const r = await newReseller("own", { popId, hasOwnMikrotik: true });
    expect((await listed(r.id)).abilities).toMatchObject({ ownMikrotik: true, oltView: true, oltAdd: true });
    const add = await call(r.cookie, "POST", "/routers", { name: "own-mkt", host: "10.8.8.8", password: "x" });
    expect(add.status, JSON.stringify(add.json)).toBe(201);
    const mine = (await call(r.cookie, "GET", "/routers")).json.items;
    expect(mine.map((x: Json) => [x.name, x.popId])).toEqual([["own-mkt", popId]]);
    expect((await call(r.cookie, "DELETE", `/routers/${mkt1}`)).status).toBe(403);
    expect((await call(r.cookie, "POST", "/routers/test-connection", { routerId: mkt1, host: "10.0.0.1", username: "a", useSavedPassword: true })).status).toBe(403);
    expect((await call(r.cookie, "POST", "/olts", { name: "o", host: "10.8.8.9", routerId: mkt1 })).status).toBe(403);

    // Its packages are its own, even with a name the merchant already uses.
    const sync = await call(r.cookie, "POST", `/routers/${add.json.id}/sync-packages-live`, { profiles: [{ profileName: "rw1", aliasName: "RW-1", priceTaka: 999 }] });
    expect(sync.status, JSON.stringify(sync.json)).toBe(200);
    const [m] = await db.admin`SELECT price_paisa::int AS p FROM packages WHERE id = ${pkg[0]!}`;
    expect(m!["p"]).toBe(52500);
    expect((await call(r.cookie, "GET", `/packages?routerId=${add.json.id}`)).json.items.map((p: Json) => p.resellerId)).toEqual([r.id]);

    // The merchant's client cannot be pushed to it.
    const c = await newClient(owner, "merchant_only", { packageId: pkg[0] });
    expect((await call(r.cookie, "POST", `/routers/${add.json.id}/bulk-push`, { clientIds: [c.json.id] })).status).toBe(403);
    expect((await call(r.cookie, "GET", `/clients/${c.json.id}/profile`)).status).toBeGreaterThanOrEqual(403);
  });

  it("books the merchant's share: fixed amount, percent, whole price and of the collection", async () => {
    const pay = async (cookie: string, clientId: string, amountTaka: number) => {
      const [due] = await db.admin`UPDATE clients SET due_paisa = ${amountTaka * 100} WHERE id = ${clientId} RETURNING id`;
      expect(due).toBeTruthy();
      await db.admin`INSERT INTO payments (tenant_id, client_id, amount_paisa, method, collector_id)
        VALUES (${tenantId}, ${clientId}, ${amountTaka * 100}, 'cash', (SELECT s.user_id FROM sessions s ORDER BY s.created_at DESC LIMIT 1))`;
      void cookie;
    };
    const setup = async (name: string, extra: Json, packageId: string) => {
      const r = await newReseller(name, { popId, ...extra });
      const c = await newClient(r.cookie, `${name}_u`, { routerId: mkt1, packageId });
      expect(c.status, JSON.stringify(c.json)).toBe(201);
      return { ...r, client: c.json.id as string };
    };
    const rp = (rate: Json) => [{ routerId: mkt1, packages: [{ packageId: pkg[0], ...rate }] }];

    // ৳525 package, the merchant keeps ৳120. The reseller took the money, so the reseller owes ৳120.
    const fixed = await setup("fixed", { shareMode: "package", routerPackages: rp({ shareType: "fixed", shareTaka: 120 }) }, pkg[0]!);
    await pay(fixed.cookie, fixed.client, 525);
    expect(await shares(fixed.id)).toEqual([{ kind: "share", amount: 12000 }]);
    // Half the bill carries half the share.
    await pay(fixed.cookie, fixed.client, 262.5);
    expect((await shares(fixed.id))[1]).toEqual({ kind: "share", amount: 6000 });

    const percent = await setup("percent", { shareMode: "package", routerPackages: rp({ shareType: "percent", sharePercent: 35 }) }, pkg[0]!);
    await pay(percent.cookie, percent.client, 525);
    expect(await shares(percent.id)).toEqual([{ kind: "share", amount: 18375 }]);

    const global = await setup("global", { shareMode: "global", sharePercent: 40, routerPackages: rp({}) }, pkg[0]!);
    await pay(global.cookie, global.client, 525);
    expect(await shares(global.id)).toEqual([{ kind: "share", amount: 21000 }]);

    const collection = await setup("collection", { shareMode: "collection", sharePercent: 45, routerPackages: rp({}) }, pkg[0]!);
    await pay(collection.cookie, collection.client, 200);
    expect(await shares(collection.id)).toEqual([{ kind: "share", amount: 9000 }]);

    // The merchant took the money: the reseller has its part coming. A reversal takes the whole entry back.
    await db.admin`INSERT INTO payments (tenant_id, client_id, amount_paisa, method, collector_id)
      VALUES (${tenantId}, ${collection.client}, 10000, 'cash', (SELECT id FROM users WHERE email = 'owner@rework.test'))`;
    expect((await shares(collection.id))[1]).toEqual({ kind: "share", amount: -5500 });
    await db.admin`UPDATE payments SET is_reversed = true WHERE client_id = ${collection.client} AND amount_paisa = 10000`;
    expect((await shares(collection.id)).slice(1)).toEqual([{ kind: "share", amount: -5500 }, { kind: "adjustment", amount: 5500 }]);
    expect((await listed(collection.id)).balancePaisa).toBe(9000);
  });

  it("tells the form which switches exist, and the profile and transfer switches really hold", async () => {
    const form = (await call(owner, "GET", "/resellers/eligible-packages")).json;
    expect(form.parentAbilities).toBeNull();
    expect(form.abilities.find((a: Json) => a.key === "zones")).toMatchObject({ group: "area", roles: ["reseller"], startsOn: ["reseller"] });

    const give = { popId, routerPackages: [{ routerId: mkt1, packages: [{ packageId: pkg[0] }] }] };
    const r = await newReseller("switches", { ...give, permProfile: false });
    const other = await newReseller("switches2", give);
    const sub = await newReseller("switches_sub", { ...give, role: "sub_reseller", parentUserId: r.id, zoneId, popId: undefined });
    const c = (await newClient(r.cookie, "switch_u", { routerId: mkt1, packageId: pkg[0] })).json.id as string;

    const closed = await call(r.cookie, "GET", `/clients/${c}/profile`);
    expect([closed.status, closed.json.code]).toEqual([403, "profile_not_permitted"]);
    const move = (body: Json) => call(r.cookie, "POST", `/clients/${c}/transfer`, body);
    expect((await move({ subResellerId: sub.id })).status).toBe(403);
    expect((await call(owner, "PATCH", `/resellers/${r.id}`, { permProfile: true, permClientTransfer: true })).status).toBe(200);
    expect((await call(r.cookie, "GET", `/clients/${c}/profile`)).status).toBe(200);
    expect((await move({ subResellerId: sub.id })).json).toMatchObject({ resellerId: r.id, subResellerId: sub.id });
    expect((await move({ resellerId: r.id, subResellerId: null })).json).toMatchObject({ resellerId: r.id, subResellerId: null });
    // Never to somebody else, nor to the merchant.
    expect((await move({ resellerId: other.id })).status).toBe(403);
    expect((await move({ resellerId: null })).status).toBe(403);
  });
  it("collects through the real recharge screen and books the share once", async () => {
    const r = await newReseller("recharge", { popId, shareMode: "collection", sharePercent: 50, routerPackages: [{ routerId: mkt1, packages: [{ packageId: pkg[0] }] }] });
    const c = await newClient(r.cookie, "recharge_u", { routerId: mkt1, packageId: pkg[0] });
    await db.admin`UPDATE clients SET due_paisa = 0 WHERE id = ${c.json.id}`;
    const paid = await call(r.cookie, "POST", "/billing/recharge", { clientId: c.json.id, paidAmountTaka: 525, method: "cash" });
    expect(paid.status, JSON.stringify(paid.json)).toBeLessThan(300);
    const [sum] = await db.admin`SELECT SUM(amount_paisa)::int AS s FROM payments WHERE client_id = ${c.json.id} AND NOT from_advance`;
    expect((await shares(r.id)).reduce((s, x) => s + x.amount, 0)).toBe(Math.round(sum!["s"] / 2));
  });

  it("fixes POP and zone: the reseller adds zones and areas, the sub-reseller only areas in its zone", async () => {
    const r = await newReseller("placed", { popId, routerPackages: [{ routerId: mkt1, packages: [{ packageId: pkg[0] }] }] });
    const zone = await call(r.cookie, "POST", "/hierarchy/zones", { name: "R Zone", popId: otherPopId });
    expect([zone.status, zone.json.popId]).toEqual([201, popId]);
    expect((await call(r.cookie, "PATCH", `/hierarchy/zones/${zoneId}`, { name: "mine now" })).status).toBe(403);
    expect((await call(r.cookie, "POST", "/hierarchy/areas", { name: "R Area", zoneId })).status).toBe(201);

    const sub = await newReseller("sub", { role: "sub_reseller", parentUserId: r.id, zoneId: zone.json.id });
    expect(await listed(sub.id)).toMatchObject({ role: "sub_reseller", popId, zoneId: zone.json.id });
    expect((await call(sub.cookie, "POST", "/hierarchy/zones", { name: "no" })).status).toBe(403);
    expect((await call(sub.cookie, "POST", "/hierarchy/areas", { name: "S Area", zoneId })).status).toBe(403);
    const area = await call(sub.cookie, "POST", "/hierarchy/areas", { name: "S Area", zoneId: zone.json.id });
    expect(area.status).toBe(201);
    const mine = (await call(sub.cookie, "GET", "/hierarchy/mine")).json;
    expect(mine.zones.map((z: Json) => z.name)).toEqual(["R Zone"]);

    const c = await newClient(sub.cookie, "sub_u", { routerId: mkt1, packageId: pkg[0], areaId: area.json.id });
    expect(c.status, JSON.stringify(c.json)).toBe(201);
    const [cl] = await db.admin`SELECT pop_id, zone_id, area_id, reseller_id, sub_reseller_id FROM clients WHERE id = ${c.json.id}`;
    expect(cl).toEqual({ pop_id: popId, zone_id: zone.json.id, area_id: area.json.id, reseller_id: r.id, sub_reseller_id: sub.id });

    // When the reseller moves to another POP, its clients follow.
    expect((await call(owner, "PATCH", `/resellers/${r.id}`, { popId: otherPopId })).status).toBe(200);
    const [moved] = await db.admin`SELECT pop_id, zone_id FROM clients WHERE id = ${c.json.id}`;
    expect(moved).toEqual({ pop_id: otherPopId, zone_id: null });
  });

  it("really switches abilities off, for the level below too", async () => {
    const r = await newReseller("abil", { popId, routerPackages: [{ routerId: mkt1, packages: [{ packageId: pkg[0] }] }] });
    const sub = await newReseller("abilsub", { role: "sub_reseller", parentUserId: r.id, zoneId });
    const off = await call(owner, "PATCH", `/resellers/${r.id}`, { abilities: { clientsAdd: false, zones: false } });
    expect(off.status, JSON.stringify(off.json)).toBe(200);
    expect((await listed(sub.id)).abilities.clientsAdd).toBe(false);
    for (const who of [r, sub]) expect((await newClient(who.cookie, "nope", { routerId: mkt1, packageId: pkg[0] })).status).toBe(403);
    expect((await call(r.cookie, "POST", "/hierarchy/zones", { name: "Z9" })).status).toBe(403);
    expect((await call(owner, "PATCH", `/resellers/${r.id}`, { abilities: { clientsAdd: true } })).status).toBe(200);
    expect((await newClient(r.cookie, "abil_yes", { routerId: mkt1, packageId: pkg[0] })).status).toBe(201);
  });

  it("keeps a trash bin for clients per reseller, and for reseller accounts", async () => {
    const a = await newReseller("bina", { popId, routerPackages: [{ routerId: mkt1, packages: [{ packageId: pkg[0] }] }] });
    const b = await newReseller("binb", { popId, routerPackages: [{ routerId: mkt1, packages: [{ packageId: pkg[0] }] }] });
    const c = await newClient(a.cookie, "bin_u", { routerId: mkt1, packageId: pkg[0] });
    expect((await call(a.cookie, "DELETE", `/clients/${c.json.id}`)).status).toBe(200);
    const inBin = async (cookie: string) => (await call(cookie, "GET", "/trash")).json.items.map((x: Json) => x.pppoeUsername);
    expect(await inBin(a.cookie)).toEqual(["bin_u"]);
    expect(await inBin(b.cookie)).toEqual([]);
    expect(await inBin(owner)).toContain("bin_u");
    expect((await call(b.cookie, "POST", `/trash/clients/${c.json.id}/restore`)).status).toBe(404);
    expect((await call(a.cookie, "DELETE", `/trash/clients/${c.json.id}`)).status).toBe(403);
    expect((await call(a.cookie, "POST", `/trash/clients/${c.json.id}/restore`)).status).toBe(200);

    expect((await call(owner, "DELETE", `/resellers/${a.id}`)).status).toBe(409); // still has a client
    expect((await call(owner, "DELETE", `/resellers/${b.id}`)).status).toBe(200);
    expect(await listed(b.id)).toBeUndefined();
    expect((await call(b.cookie, "GET", "/trash")).status).toBe(401);
    expect((await call(owner, "GET", "/trash/resellers")).json.items.map((x: Json) => x.id)).toEqual([b.id]);
    expect((await call(owner, "POST", `/trash/resellers/${b.id}/restore`)).status).toBe(200);
    expect((await listed(b.id)).active).toBe(true);
    // Switching the panel off is not deleting.
    expect((await call(owner, "PATCH", `/resellers/${b.id}/panel-status`, { panelStatus: "off" })).status).toBe(200);
    expect((await listed(b.id)).panelStatus).toBe("off");
  });

  it("gives the BTRC report in its 15 columns, empty where nothing is known", async () => {
    const r = (await call(owner, "GET", "/clients/btrc-report?status=all")).json;
    expect(r.columns).toHaveLength(15);
    const row = r.items.find((x: Json) => x.client_username === "rw_ok");
    expect(row).toMatchObject({ client_type: "Home", connection_type: "Wired", bandwidth_allocation: "10", client_mobile: "+8801711112222", selling_price_bdt_excluding_vat: "525" });
    expect((await call(owner, "GET", "/clients/btrc-report?status=all&to=2020-03-31")).json.items).toEqual([]);
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey, hashPassword } from "@isp/crypto";
import { seedDemoMerchant } from "@isp/db";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let tenantId = "";
let owner = "";
let packageId = "";

type Json = Record<string, any>;
async function call(cookie: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Json }> {
  const r = await app.request(path.startsWith("/v1") ? path : `/v1/merchant${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, json: text.startsWith("{") ? JSON.parse(text) : {} };
}
async function login(email: string, password: string) {
  const r = await app.request("/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  expect(r.status).toBe(200);
  return r.headers.get("set-cookie")!.split(";")[0]!;
}
const ok = async (p: Promise<{ status: number; json: Json }>, status = 201) => {
  const r = await p;
  expect(r.status, JSON.stringify(r.json)).toBe(status);
  return r.json;
};
const newItem = async (name: string, unit = "pcs", extra: Json = {}) => (await ok(call(owner, "POST", "/inventory/types", { name, unit, ...extra }))).id as string;
const buy = (itemTypeId: string, qty: number, unitCostTaka = 10) => ok(call(owner, "POST", "/inventory/move", { itemTypeId, qty, reason: "purchase", unitCostTaka }));
const left = async (id: string) => Number((await call(owner, "GET", "/inventory/stock")).json.items.find((x: Json) => x.id === id).balance);
const newClient = (user: string, extra: Json = {}, cookie = owner) =>
  call(cookie, "POST", "/clients/full", {
    pppoeUsername: user, pppoePassword: "pw123", name: user, phone: "01711112222", expireDate: "2027-01-10", connectionDate: "2026-12-01", packageId, ...extra,
  });
const metres = async (id: string) => (await call(owner, "GET", `/clients/${id}/profile`)).json.client.fiberMetersUsed;
const logged = async (action: string) => (await db.admin`SELECT 1 FROM activity_log WHERE tenant_id = ${tenantId} AND action = ${action}`).length;

beforeAll(async () => {
  db = await startTestDb();
  const kek = generateKey();
  const seed = await seedDemoMerchant(db.admin, kek, { slug: "stockisp", email: "owner@stock.test", password: "Password!2026" });
  await seedDemoMerchant(db.admin, kek, { slug: "otherisp", email: "owner@other.test", password: "Password!2026" });
  tenantId = seed.tenantId;
  packageId = seed.packageIds[0]!;
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  owner = await login("owner@stock.test", "Password!2026");
});
afterAll(() => db?.stop());

describe("items and the ready list", () => {
  it("adds only what was chosen, once, without any stock", async () => {
    expect((await call(owner, "GET", "/inventory/stock")).json.items).toEqual([]);
    const own = await newItem("ONU");
    const first = await ok(call(owner, "POST", "/inventory/catalog", { keys: ["onu.bdcom", "fiber.2-core", "tj-box.8"] }));
    expect(first.added).toBe(5); // BDCOM, Fiber Cable, 2 Core, TJ Box, 8 Port: the merchant's own ONU is used
    expect((await ok(call(owner, "POST", "/inventory/catalog", { keys: ["onu.bdcom", "fiber.2-core", "tj-box.8"] }))).added).toBe(0);
    const { items } = (await call(owner, "GET", "/inventory/stock")).json;
    expect(items).toHaveLength(6);
    expect(items.every((x: Json) => Number(x.balance) === 0)).toBe(true);
    expect(items.find((x: Json) => x.name === "BDCOM")).toMatchObject({ parentId: own, categoryKind: "onu" });
    expect(items.find((x: Json) => x.name === "8 Port")).toMatchObject({ parent: "TJ Box", tjPorts: 8 });
    const cat = (await call(owner, "GET", "/inventory/catalog")).json.categories;
    expect(cat.find((x: Json) => x.key === "fiber")).toMatchObject({ added: true });
    expect(cat.find((x: Json) => x.key === "office")).toMatchObject({ added: false });
    expect((await call(owner, "POST", "/inventory/catalog", { keys: ["nope"] })).json.code).toBe("catalog_line_unknown");
  });

  it("edits, counts and deletes; what has history is hidden and comes back from the trash", async () => {
    const cat = await newItem("Office", "packet");
    const id = await newItem("Tissue", "packet", { parentId: cat, lowStockAt: 5 });
    expect((await call(owner, "DELETE", `/inventory/types/${cat}`)).json.code).toBe("item_has_subs");
    await buy(id, 20);
    expect((await call(owner, "PATCH", `/inventory/types/${id}`, { unit: "box" })).json.code).toBe("item_unit_fixed");
    await ok(call(owner, "PATCH", `/inventory/types/${id}`, { name: "Tissue Box", sellPriceTaka: 35.5 }), 200);
    expect((await call(owner, "DELETE", `/inventory/types/${id}`)).json.code).toBe("item_has_stock");
    await ok(call(owner, "POST", `/inventory/types/${id}/count`, { counted: 17, note: "shelf" }), 200);
    expect(await left(id)).toBe(17);
    await ok(call(owner, "POST", `/inventory/types/${id}/count`, { counted: 0 }), 200);
    await ok(call(owner, "DELETE", `/inventory/types/${id}`), 200);
    expect((await call(owner, "GET", "/inventory/stock")).json.items.some((x: Json) => x.id === id)).toBe(false);
    expect((await call(owner, "POST", "/inventory/types", { name: "Tissue Box", unit: "packet", parentId: cat })).json.code).toBe("item_in_trash");
    const [gone] = (await call(owner, "GET", "/trash/items?section=inventory")).json.items;
    expect(gone.name).toBe("Office / Tissue Box");
    await ok(call(owner, "POST", `/trash/items/${gone.id}/restore`), 200);
    expect((await call(owner, "GET", "/inventory/stock")).json.items.find((x: Json) => x.id === id)).toMatchObject({ name: "Tissue Box", sellPricePaisa: "3550" });
    expect((await call(owner, "GET", `/inventory/ledger?itemId=${cat}&reason=adjust`)).json.items).toHaveLength(2);
  });
});

describe("sales", () => {
  it("takes stock once, gives it back once, and reports only what stands", async () => {
    const item = await newItem("Router X");
    await buy(item, 10, 1000);
    const sale = { itemTypeId: item, qty: 3, unitPriceTaka: 1500, method: "bkash", buyerName: "Karim Store", buyerPhone: "01799998888" };
    expect((await call(owner, "POST", "/inventory/sales", { ...sale, buyerName: "" })).json.code).toBe("buyer_missing");
    const once = await ok(call(owner, "POST", "/inventory/sales", sale, { "idempotency-key": "press-1" }));
    const twice = await ok(call(owner, "POST", "/inventory/sales", sale, { "idempotency-key": "press-1" }));
    expect(twice).toMatchObject({ id: once.id, repeated: true });
    expect(await left(item)).toBe(7);

    const both = await Promise.all([1, 2].map(() => call(owner, "POST", "/inventory/sales", sale, { "idempotency-key": "press-2" })));
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(both[0]!.json.id).toBe(both[1]!.json.id);
    expect(await left(item)).toBe(4);

    const short = await call(owner, "POST", "/inventory/sales", { ...sale, qty: 5 });
    expect(short.status).toBe(422);
    expect(short.json).toMatchObject({ code: "stock_short", item: "Router X", have: 4, need: 5 });
    expect((await call(owner, "GET", "/inventory/sales")).json.items).toHaveLength(2); // the refused one left nothing behind

    const report = async (q = "") => (await call(owner, "GET", `/inventory/sales?categoryId=${item}${q}`)).json;
    expect((await report()).totals).toMatchObject({ count: 2, amountPaisa: 900_000, profitPaisa: 300_000, withoutCost: 0 });
    const cancels = await Promise.all([1, 2].map(() => call(owner, "POST", `/inventory/sales/${once.id}/cancel`, { reason: "returned by customer" })));
    expect(cancels.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await left(item)).toBe(7);
    expect((await report()).totals).toMatchObject({ count: 1, cancelled: 1, amountPaisa: 450_000 });
    expect((await report("&buyer=karim&method=bkash")).items).toHaveLength(2);
    expect((await report("&method=cash")).items).toHaveLength(0);
    expect((await report("&to=2020-01-01")).items).toHaveLength(0);
    expect((await call(owner, "GET", "/inventory/profit")).json.items.find((x: Json) => x.id === item).profitPaisa).toBe("150000");
    expect(await logged("inventory.sold")).toBe(2);
    expect(await logged("inventory.sale_cancelled")).toBe(1);
    // For the accounts total: one row per sale.
    const [sum] = await db.admin`SELECT SUM(amount_paisa)::int AS s FROM inventory_sales WHERE tenant_id = ${tenantId} AND cancelled_at IS NULL`;
    expect(sum!.s).toBe(450_000);
  });
});

describe("items used on a client", () => {
  it("saves metres without stock when the merchant keeps no fiber in stock, and says so", async () => {
    const c = await ok(newClient("nofiber", { fiberMetersUsed: 80 }));
    expect(await metres(c.id)).toBe(80);
    expect((await ok(call(owner, "PATCH", `/clients/${c.id}`, { fiberMetersUsed: 90 }), 200)).fiberStock).toBe("not_tracked");
    const { items } = (await call(owner, "GET", "/inventory/stock")).json;
    expect(items.some((x: Json) => /drop/i.test(x.name))).toBe(false); // no item is made up behind the merchant's back
  });

  it("moves only the difference, refuses what is not there, and returns the cable it came from", async () => {
    const { items } = (await call(owner, "GET", "/inventory/stock")).json;
    const fiber = items.find((x: Json) => x.name === "Fiber Cable").id as string;
    const core2 = items.find((x: Json) => x.name === "2 Core").id as string;
    const core4 = await newItem("4 Core", "meter", { parentId: fiber });
    const utp = await newItem("Cat6 cable", "meter");
    await buy(utp, 300);
    await buy(core2, 200);
    await buy(core4, 100);

    const c = await ok(newClient("fiber1", { fiberMetersUsed: 70, fiberItemTypeId: core4 }));
    expect([await left(core2), await left(core4), await left(utp)]).toEqual([200, 30, 300]);
    const edit = (fiberMetersUsed: number, extra: Json = {}) => call(owner, "PATCH", `/clients/${c.id}`, { fiberMetersUsed, ...extra });
    expect((await ok(edit(90), 200)).fiberStock).toBe("moved");
    expect(await left(core4)).toBe(10);
    const short = await edit(101);
    expect(short.status).toBe(422);
    expect(short.json).toMatchObject({ code: "stock_short", have: 10, need: 11, unit: "meter" });
    expect(await metres(c.id)).toBe(90);
    expect(await left(core4)).toBe(10);
    await ok(edit(60), 200);
    expect(await left(core4)).toBe(40);
    await ok(edit(60), 200);
    expect(await left(core4)).toBe(40);
    await ok(edit(50, { fiberItemTypeId: core2 }), 200); // it was 2 core all along
    expect([await left(core2), await left(core4)]).toEqual([150, 100]);
    await ok(edit(0), 200);
    expect([await left(core2), await left(core4)]).toEqual([200, 100]);
    expect((await call(owner, "PATCH", `/clients/${c.id}`, { fiberMetersUsed: 5, fiberItemTypeId: utp })).json.code).toBe("fiber_item_invalid");

    // A refused new connection leaves no client behind.
    expect((await newClient("fiber2", { fiberMetersUsed: 500 })).status).toBe(422);
    expect((await call(owner, "GET", "/clients?q=fiber2")).json.items).toHaveLength(0);
  });

  it("gives an ONU to a client, takes it back at most once, and lists both", async () => {
    const onu = (await call(owner, "GET", "/inventory/stock")).json.items.find((x: Json) => x.name === "BDCOM").id as string;
    const core2 = (await call(owner, "GET", "/inventory/stock")).json.items.find((x: Json) => x.name === "2 Core").id as string;
    await buy(onu, 2);
    const c = await ok(newClient("onu1", { stockItems: [{ itemTypeId: onu, qty: 1 }] }));
    expect(await left(onu)).toBe(1);
    await ok(call(owner, "POST", `/inventory/clients/${c.id}/give`, { itemTypeId: core2, qty: 40 }));
    expect(await metres(c.id)).toBe(40); // the profile's metres and the stock tell the same story
    const held = (await call(owner, "GET", `/inventory/clients/${c.id}`)).json;
    expect(held.items.map((x: Json) => [x.name, x.qty])).toEqual([["2 Core", 40], ["BDCOM", 1]]);
    const back = await Promise.all([1, 2].map(() => call(owner, "POST", `/inventory/clients/${c.id}/return`, { itemTypeId: onu, qty: 1 })));
    expect(back.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(back.find((r) => r.status === 422)!.json.code).toBe("return_too_much");
    expect(await left(onu)).toBe(2);
  });

  it("a reseller's own cable does not touch the merchant's stock", async () => {
    const { items } = (await call(owner, "GET", "/inventory/stock")).json;
    const core2 = items.find((x: Json) => x.name === "2 Core").id as string;
    const before = await left(core2);
    const [pop] = await db.admin`SELECT id FROM pops WHERE tenant_id = ${tenantId} LIMIT 1`;
    await ok(call(owner, "POST", "/resellers", { name: "Rs", email: "rs@stock.test", password: "abc123", popId: pop!.id }));
    const rs = await login("rs@stock.test", "abc123");
    expect((await call(rs, "GET", "/inventory/stock")).status).toBe(403);
    expect((await call(rs, "GET", "/store/orders")).status).toBe(403);
    const made = await newClient("rsclient", { fiberMetersUsed: 9000 }, rs);
    if (made.status === 201) expect(await metres(made.json.id)).toBe(9000);
    else expect(made.json.code).not.toBe("stock_short");
    expect(await left(core2)).toBe(before);
  });
});

describe("store of the customer app", () => {
  it("orders reach the merchant; delivered takes stock once, cancelled gives it back", async () => {
    const item = await newItem("Home Router", "pcs", { sellPriceTaka: 1800 });
    await buy(item, 5, 1200);
    const router = (await ok(call(owner, "POST", "/store/products", { name: "WiFi Router", priceTaka: 1800, itemTypeId: item, photoUrl: "https://example.test/r.jpg" }))).id;
    const visit = (await ok(call(owner, "POST", "/store/products", { name: "Setup visit", priceTaka: 200 }))).id;
    const hidden = (await ok(call(owner, "POST", "/store/products", { name: "Old router", priceTaka: 500, visible: false }))).id;
    expect((await call(owner, "POST", "/store/products", { name: "wifi router", priceTaka: 1 })).json.code).toBe("product_name_taken");
    expect((await call(owner, "POST", "/store/products", { name: "Bad", priceTaka: 1, photoUrl: "javascript:alert(1)" })).status).toBe(400);

    const c = await ok(newClient("shopper"));
    const other = await ok(newClient("stranger"));
    const token = async (pppoe: string) => (await ok(call("", "POST", "/v1/public/portal-login", { pppoe, slug: "stockisp", password: "pw123" }), 200)).token as string;
    const mine = { "x-portal-token": await token("shopper") };
    const theirs = { "x-portal-token": await token("stranger") };
    const order = (lines: Json[], extra: Record<string, string> = {}) => call("", "POST", "/v1/public/portal-store/orders", { lines, note: "after 6 pm" }, { ...mine, ...extra });

    expect((await call("", "GET", "/v1/public/portal-store")).status).toBe(401);
    expect((await call("", "GET", "/v1/public/portal-store", undefined, mine)).json).toMatchObject({ open: false, products: [] });
    expect((await order([{ productId: router, qty: 1 }])).json.code).toBe("store_closed");
    await db.admin`INSERT INTO portal_feature_settings (tenant_id, allow_store) VALUES (${tenantId}, true) ON CONFLICT (tenant_id) DO UPDATE SET allow_store = true`;

    const shop = (await call("", "GET", "/v1/public/portal-store", undefined, mine)).json;
    expect(shop.products.map((p: Json) => [p.name, p.pricePaisa, p.inStock])).toEqual([["Setup visit", "20000", true], ["WiFi Router", "180000", true]]);
    expect(JSON.stringify(shop)).not.toMatch(/balance|cost/i);
    expect((await order([{ productId: hidden, qty: 1 }])).json.code).toBe("product_gone");
    expect((await order([{ productId: router, qty: 6 }])).json.code).toBe("product_out_of_stock");
    const placed = await ok(order([{ productId: router, qty: 2 }, { productId: visit, qty: 1 }], { "idempotency-key": "o1" }));
    expect((await ok(order([{ productId: router, qty: 2 }, { productId: visit, qty: 1 }], { "idempotency-key": "o1" }))).id).toBe(placed.id);
    expect(placed.amountPaisa).toBe(380_000);
    expect(await left(item)).toBe(5);
    expect((await call("", "GET", "/v1/public/portal-store", undefined, theirs)).json.orders).toEqual([]);
    expect((await call("", "POST", `/v1/public/portal-store/orders/${placed.id}/cancel`, undefined, theirs)).status).toBe(404);

    const list = (await call(owner, "GET", "/store/orders?status=new")).json;
    expect(list.items[0]).toMatchObject({ customerName: "shopper", clientId: c.id, note: "after 6 pm", status: "new" });
    const step = (status: string, extra: Json = {}) => call(owner, "PATCH", `/store/orders/${placed.id}`, { status, ...extra });
    await ok(step("confirmed"), 200);
    expect((await call("", "POST", `/v1/public/portal-store/orders/${placed.id}/cancel`, undefined, mine)).json.code).toBe("order_taken");
    expect((await step("delivered")).json.code).toBe("order_method");
    const twice = await Promise.all([step("delivered", { method: "cash" }), step("delivered", { method: "cash" })]);
    expect(twice.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await left(item)).toBe(3);
    const sales = (await call(owner, "GET", `/inventory/sales?clientId=${c.id}`)).json;
    expect(sales.totals).toMatchObject({ count: 2, amountPaisa: 380_000 });
    expect((await call(owner, "POST", `/inventory/sales/${sales.items[0].id}/cancel`, { reason: "wrong door" })).json.code).toBe("sale_from_order");
    await ok(step("cancelled", { note: "brought back" }), 200);
    expect((await step("cancelled")).json.code).toBe("order_step");
    expect(await left(item)).toBe(5);
    expect((await call(owner, "GET", `/inventory/sales?clientId=${c.id}`)).json.totals).toMatchObject({ count: 0, cancelled: 2, amountPaisa: 0 });
    expect(await logged("store.order_delivered")).toBe(1);

    const second = await ok(order([{ productId: visit, qty: 1 }]));
    await ok(call("", "POST", `/v1/public/portal-store/orders/${second.id}/cancel`, undefined, mine), 200);
    expect((await call("", "GET", "/v1/public/portal-store", undefined, mine)).json.orders[0]).toMatchObject({ status: "cancelled", cancelledByCustomer: true });

    // A product that was ordered can go to the trash; the order keeps its name and price.
    await ok(call(owner, "DELETE", `/store/products/${router}`), 200);
    const kept = (await call(owner, "GET", "/store/orders")).json.items.find((o: Json) => o.id === placed.id);
    expect(kept.lines.map((l: Json) => l.name)).toContain("WiFi Router");
    expect(other.id).toBeTruthy();
  });
});

describe("assets", () => {
  it("categories are the merchant's own, stay deleted, and filter together with the condition", async () => {
    expect((await call(owner, "GET", "/assets/categories")).json.items).toEqual([]);
    expect((await ok(call(owner, "POST", "/assets/categories/common"))).added).toBe(8);
    const cats = async () => (await call(owner, "GET", "/assets/categories")).json.items as Json[];
    const id = (name: string) => cats().then((l) => l.find((x) => x.name === name)!.id as string);
    await ok(call(owner, "DELETE", `/assets/categories/${await id("Vehicle")}`), 200);
    expect((await cats()).some((x) => x.name === "Vehicle")).toBe(false);

    const asset = (tag: string, categoryName: string, condition: string) => call(owner, "POST", "/assets", { assetTag: tag, name: tag, categoryName, condition });
    const a1 = (await ok(asset("AS-1", "Tools", "needs_repair"))).id;
    await ok(asset("AS-2", "Tools", "lost"));
    await ok(asset("AS-3", "Router", "lost"));
    expect((await asset("AS-3", "Router", "good")).json.code).toBe("asset_tag_taken");
    const tools = await id("Tools");
    await ok(call(owner, "PATCH", `/assets/categories/${tools}`, { name: "Hand tools" }), 200);
    const tags = async (q: string) => (await call(owner, "GET", `/assets?${q}`)).json.items.map((x: Json) => x.assetTag).sort();
    expect(await tags(`categoryId=${tools}`)).toEqual(["AS-1", "AS-2"]);
    expect(await tags("condition=lost")).toEqual(["AS-2", "AS-3"]);
    expect(await tags(`categoryId=${tools}&condition=lost`)).toEqual(["AS-2"]);
    expect((await call(owner, "GET", `/assets?categoryId=${tools}`)).json.items[0].categoryName).toBe("Hand tools");
    expect((await call(owner, "PATCH", `/assets/categories/${tools}`, { name: "Router" })).json.code).toBe("asset_category_taken");
    expect((await call(owner, "DELETE", `/assets/categories/${tools}`)).json.code).toBe("asset_category_used");

    await ok(call(owner, "POST", `/assets/${a1}/move`, { toLocation: "Office" }), 200);
    await ok(call(owner, "DELETE", `/assets/${a1}`), 200);
    const gone = (await call(owner, "GET", "/trash/items?section=assets")).json.items.find((x: Json) => x.name.startsWith("AS-1"));
    await ok(call(owner, "POST", `/trash/items/${gone.id}/restore`), 200);
    expect((await call(owner, "GET", `/assets/${a1}/movements`)).json.items).toHaveLength(1);
  });
});

describe("who may do what", () => {
  it("staff need the permission, and another merchant sees nothing", async () => {
    const hash = await hashPassword("Staff!20261");
    const [branch] = await db.admin`SELECT id FROM branches WHERE tenant_id = ${tenantId} LIMIT 1`;
    for (const [email, perms] of [["none@stock.test", []], ["look@stock.test", ["inventory.view"]]] as const) {
      await db.admin`
        INSERT INTO users (tenant_id, branch_id, email, name, role, password_hash, permissions)
        VALUES (${tenantId}, ${branch!.id}, ${email}, 'Staff', 'collector', ${hash}, ${perms as unknown as string[]})`;
    }
    const none = await login("none@stock.test", "Staff!20261");
    const look = await login("look@stock.test", "Staff!20261");
    const item = (await call(owner, "GET", "/inventory/stock")).json.items[0].id;
    const sale = { itemTypeId: item, qty: 1, unitPriceTaka: 1, method: "cash", buyerName: "X" };
    for (const p of ["/inventory/stock", "/inventory/sales", "/inventory/catalog", "/store/products", "/store/orders"]) {
      expect((await call(none, "GET", p)).status, p).toBe(403);
      expect((await call(look, "GET", p)).status, p).toBe(200);
    }
    for (const [m, p, b] of [
      ["POST", "/inventory/sales", sale], ["POST", "/inventory/catalog", { keys: ["office"] }], ["PATCH", `/inventory/types/${item}`, { name: "Z" }],
      ["DELETE", `/inventory/types/${item}`, undefined], ["POST", "/store/products", { name: "Z", priceTaka: 1 }],
    ] as const) expect((await call(look, m, p, b)).status, p).toBe(403);
    expect((await call(look, "POST", "/assets/categories", { name: "Z" })).status).toBe(403);

    const rival = await login("owner@other.test", "Password!2026");
    expect((await call(rival, "GET", "/inventory/sales")).json.items).toEqual([]);
    expect((await call(rival, "GET", "/store/orders")).json.items).toEqual([]);
    expect((await call(rival, "PATCH", `/inventory/types/${item}`, { name: "Mine" })).json.code).toBe("item_missing");
    expect((await call(rival, "POST", "/inventory/sales", sale)).json.code).toBe("item_missing");
    const [saleRow] = await db.admin`SELECT id FROM inventory_sales WHERE tenant_id = ${tenantId} AND cancelled_at IS NULL LIMIT 1`;
    expect((await call(rival, "POST", `/inventory/sales/${saleRow!.id}/cancel`, { reason: "theirs" })).json.code).toBe("sale_missing");
  });
});

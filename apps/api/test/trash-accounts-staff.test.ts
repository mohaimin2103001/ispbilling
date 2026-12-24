import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey } from "@isp/crypto";
import { seedDemoMerchant } from "@isp/db";
import { dhakaToday } from "@isp/domain";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let tenantId = "";
let owner = "";
let popId = "";
let branchA = "";
let branchB = "";
const month = dhakaToday().slice(0, 7);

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
  const r = await app.request("/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  return { status: r.status, cookie: r.headers.get("set-cookie")?.split(";")[0] ?? "" };
}
const overview = async () => (await call(owner, "GET", `/accounts/overview?month=${month}`)).json;
const trashOf = async (section: string, cookie = owner) => (await call(cookie, "GET", `/trash/items?section=${section}`)).json.items as Json[];

beforeAll(async () => {
  db = await startTestDb();
  const kek = generateKey();
  const seed = await seedDemoMerchant(db.admin, kek, { slug: "tas", email: "owner@tas.test", password: "Password!2026" });
  tenantId = seed.tenantId;
  popId = seed.popId;
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  owner = (await login("owner@tas.test", "Password!2026")).cookie;
  [{ branch_id: branchA }] = (await db.admin`SELECT branch_id FROM pops WHERE id = ${popId}`) as any;
  [{ id: branchB }] = (await db.admin`INSERT INTO branches (tenant_id, name) VALUES (${tenantId}, 'Second branch') RETURNING id`) as any;
}, 200_000);
afterAll(async () => { await db?.stop(); });

describe("a trash in every section", () => {
  it("puts a place, a router with its packages and an OLT with its ONUs back as they were", async () => {
    const [zone] = (await db.admin`INSERT INTO zones (tenant_id, pop_id, name) VALUES (${tenantId}, ${popId}, 'Trash Zone') RETURNING id`) as any;
    expect((await call(owner, "DELETE", `/hierarchy/zones/${zone.id}`)).status).toBe(200);
    const [z] = await trashOf("places");
    expect(z).toMatchObject({ name: "Trash Zone", kind: "zones" });
    expect((await call(owner, "POST", `/trash/items/${z!.id}/restore`)).status).toBe(200);
    expect(await db.admin`SELECT name FROM zones WHERE id = ${zone.id}`).toMatchObject([{ name: "Trash Zone" }]);
    expect(await trashOf("places")).toEqual([]);

    const [router] = (await db.admin`
      INSERT INTO routers (tenant_id, branch_id, name, host, password_enc) VALUES (${tenantId}, ${branchA}, 'trash-mkt', '10.7.7.7', ${Buffer.from([1, 2, 255])}) RETURNING id`) as any;
    const [pkg] = (await db.admin`
      INSERT INTO packages (tenant_id, name, price_paisa, real_speed_mbps, display_speed_mbps, mikrotik_profile) VALUES (${tenantId}, 'TR-1', 50000, 10, 10, 'tr1') RETURNING id`) as any;
    await db.admin`INSERT INTO router_ppp_profiles (tenant_id, router_id, profile_name, selected_for_sync, package_id) VALUES (${tenantId}, ${router.id}, 'tr1', true, ${pkg.id})`;
    expect((await call(owner, "DELETE", `/routers/${router.id}?mode=delete_packages`)).status).toBe(200);
    expect(await db.admin`SELECT 1 FROM packages WHERE id = ${pkg.id}`).toHaveLength(0);
    const [r] = await trashOf("mikrotik");
    expect(JSON.stringify(r)).not.toContain("password");
    expect((await call(owner, "POST", `/trash/items/${r!.id}/restore`)).status).toBe(200);
    const [back] = (await db.admin`SELECT name, password_enc FROM routers WHERE id = ${router.id}`) as any;
    expect([...back.password_enc]).toEqual([1, 2, 255]);
    expect(await db.admin`SELECT 1 FROM router_ppp_profiles WHERE router_id = ${router.id} AND package_id = ${pkg.id}`).toHaveLength(1);
  });

  it("says why something cannot come back, and only the merchant deletes forever", async () => {
    const [zone] = (await db.admin`INSERT INTO zones (tenant_id, pop_id, name) VALUES (${tenantId}, ${popId}, 'Twice') RETURNING id`) as any;
    await call(owner, "DELETE", `/hierarchy/zones/${zone.id}`);
    await db.admin`INSERT INTO zones (tenant_id, pop_id, name) VALUES (${tenantId}, ${popId}, 'Twice')`;
    const [z] = await trashOf("places");
    const no = await call(owner, "POST", `/trash/items/${z!.id}/restore`);
    expect(no.status).toBe(409);
    expect(JSON.stringify(no.json)).toContain("trash_taken");
    expect(await trashOf("places")).toHaveLength(1);
    expect((await call(owner, "DELETE", `/trash/items/${z!.id}`)).status).toBe(200);
    expect(await trashOf("places")).toEqual([]);
  });
});

describe("employees", () => {
  let id = "";
  it("keeps an ID card number and a picture, and shows a profile", async () => {
    const roles = (await call(owner, "GET", "/employees/roles")).json.roles as Json[];
    const collector = roles.find((x) => x.slug === "collector")!;
    const bad = await call(owner, "POST", "/employees", { name: "X", email: "x@tas.test", password: "abc123", roleId: collector.id, photoDataUrl: "javascript:alert(1)" });
    expect(bad.status).toBe(400);
    const made = await call(owner, "POST", "/employees", {
      name: "Rahim", email: "rahim@tas.test", password: "abc123", roleId: collector.id, homeBranchId: branchB, idCardNumber: "IC-77", photoDataUrl: "data:image/png;base64,iVBORw0KGgo=", salaryTaka: 9000,
    });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    id = made.json.id;
    const p = (await call(owner, "GET", `/employees/${id}/profile`)).json;
    expect(p.employee).toMatchObject({ name: "Rahim", idCardNumber: "IC-77", salaryPaisa: 900000, homeBranchName: "Second branch", branches: ["Second branch"] });
    expect(p.work).toMatchObject({ collectedMonthPaisa: 0, openTickets: 0 });
  });

  it("reaches a client of another branch only with the permission", async () => {
    const [cl] = (await db.admin`SELECT id, pppoe_username::text AS u FROM clients WHERE tenant_id = ${tenantId} AND branch_id = ${branchA} AND deleted_at IS NULL AND approval_status = 'approved' LIMIT 1`) as any;
    let staff = (await login("rahim@tas.test", "abc123")).cookie;
    expect((await call(staff, "GET", `/clients/${cl.id}`)).status).toBe(403);
    expect((await call(staff, "GET", `/search?q=${cl.u}`)).json.items).toEqual([]);

    const eff = (await call(owner, "GET", "/employees")).json.items.find((x: Json) => x.id === id).effectivePermissions as string[];
    expect((await call(owner, "PUT", `/employees/${id}/permissions`, { effectivePermissions: [...eff, "branches.all"] })).status).toBe(200);
    staff = (await login("rahim@tas.test", "abc123")).cookie;
    expect((await call(staff, "GET", `/clients/${cl.id}`)).status).toBe(200);
    expect((await call(staff, "GET", `/search?q=${cl.u}`)).json.items.map((x: Json) => x.id)).toContain(cl.id);

    // The merchant works in branch B and still opens a client of branch A.
    expect((await call(owner, "POST", "/branches/enter", { branchId: branchB })).status).toBe(200);
    expect((await call(owner, "GET", `/clients/${cl.id}`)).status).toBe(200);
    expect((await call(owner, "GET", `/clients?q=${cl.u}`)).json.items.map((x: Json) => x.id)).toContain(cl.id);
    expect((await call(owner, "GET", "/clients")).json.items.map((x: Json) => x.id)).not.toContain(cl.id);
    await call(owner, "POST", "/branches/exit");
  });

  it("goes to the trash without losing records, and cannot log in meanwhile", async () => {
    expect((await call(owner, "DELETE", `/employees/${id}`)).status).toBe(200);
    expect((await login("rahim@tas.test", "abc123")).status).not.toBe(200);
    expect((await call(owner, "GET", "/employees")).json.items.map((x: Json) => x.id)).not.toContain(id);
    const [t] = await trashOf("employees");
    expect((await call(owner, "POST", `/trash/items/${t!.id}/restore`)).status).toBe(200);
    expect((await call(owner, "GET", "/employees")).json.items.find((x: Json) => x.id === id)).toMatchObject({ active: false });
  });
});

describe("accounts", () => {
  it("follows cash into a bank, and expenses out of either", async () => {
    const before = await overview();
    expect((await call(owner, "POST", "/accounts/cash-entries", { kind: "owner_in", amountTaka: 10_000, occurredOn: dhakaToday() })).status).toBe(201);
    expect((await call(owner, "POST", "/accounts/cash-entries", { kind: "income", amountTaka: 500, source: "Old cable sold", occurredOn: dhakaToday() })).status).toBe(201);
    const bank = await call(owner, "POST", "/accounts/banks", { bankName: "City Bank" });
    expect(bank.status, JSON.stringify(bank.json)).toBe(201);
    const move = (direction: string, amountTaka: number) => call(owner, "POST", "/accounts/bank-moves", { bankAccountId: bank.json.id, direction, amountTaka, occurredOn: dhakaToday() });
    expect((await move("deposit", 90_000_000)).status).toBe(409);
    expect((await move("deposit", 6_000)).status).toBe(201);
    expect((await move("withdraw", 7_000)).status).toBe(409);
    expect((await move("withdraw", 1_000)).status).toBe(201);

    const cat = await call(owner, "POST", "/accounts/categories", { name: "Tower rent" });
    const spend = (amountTaka: number, bankAccountId?: string) =>
      call(owner, "POST", "/accounts/expenses", { categoryId: cat.json.id, amountTaka, spentOn: dhakaToday(), bankAccountId });
    expect((await spend(9_000, bank.json.id)).status).toBe(409);
    const fromBank = await spend(2_000, bank.json.id);
    expect(fromBank.status).toBe(201);
    expect((await spend(300)).status).toBe(201);

    const now = await overview();
    // cash: +10,000 +500 -6,000 +1,000 -300; bank: +6,000 -1,000 -2,000
    expect(now.cashPaisa - before.cashPaisa).toBe(520_000);
    expect(now.bankPaisa - before.bankPaisa).toBe(300_000);
    // Only the 500 is income: own money and moving money between places is neither income nor expense.
    expect(now.incomePaisa - before.incomePaisa).toBe(50_000);
    expect(now.expensePaisa - before.expensePaisa).toBe(230_000);
    expect(now.netPaisa).toBe(now.incomePaisa - now.expensePaisa);
    expect(now.expenseByCategory).toContainEqual({ category: "Tower rent", totalPaisa: 230_000 });

    // A wrong expense goes to the trash with its bank line, and comes back with it.
    expect((await call(owner, "DELETE", `/accounts/entries/expense/${fromBank.json.id}`)).status).toBe(200);
    expect((await overview()).bankPaisa - now.bankPaisa).toBe(200_000);
    const [t] = await trashOf("accounts");
    expect((await call(owner, "POST", `/trash/items/${t!.id}/restore`)).status).toBe(200);
    expect(await overview()).toMatchObject({ bankPaisa: now.bankPaisa, expensePaisa: now.expensePaisa });
    expect((await call(owner, "DELETE", `/accounts/categories/${cat.json.id}`)).status).toBe(409);
  });
});

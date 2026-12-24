import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey } from "@isp/crypto";
import { seedDemoMerchant } from "@isp/db";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let owner = "";
let packageId = "";
let popId = "";
type Json = Record<string, any>;

async function call(cookie: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Json; text: string }> {
  const r = await app.request(path.startsWith("/v1") ? path : `/v1/merchant${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, text, json: text.startsWith("{") ? JSON.parse(text) : {} };
}
const login = async (email: string, password: string) =>
  (await app.request("/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) })).headers.get("set-cookie")!.split(";")[0]!;
const report = async (qs = "") => (await call(owner, "GET", `/clients/btrc-report?status=all${qs}`)).json;
const person = (user: string) => ({ pppoeUsername: user, pppoePassword: "pw1234", name: user, phone: "01711112222", packageId, expireDate: "2027-01-10" });

beforeAll(async () => {
  db = await startTestDb();
  const kek = generateKey();
  const seed = await seedDemoMerchant(db.admin, kek, { slug: "btrc", email: "owner@btrc.test", password: "Password!2026" });
  packageId = seed.packageIds[0]!;
  popId = seed.popId;
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  owner = await login("owner@btrc.test", "Password!2026");
}, 200_000);
afterAll(async () => { await db?.stop(); });

describe("connection date and the BTRC report", () => {
  it("adds nobody without a connection date, by any of the ways to add a client", async () => {
    for (const path of ["/clients/less-info", "/clients/full", "/clients"]) {
      expect((await call(owner, "POST", path, { ...person("nodate"), billDay: 5 })).status, path).toBe(400);
    }
    const head = (await call(owner, "GET", "/clients/bulk-csv/template")).text.trim();
    const row = (user: string, date: string) => ["", user, "pw1234", packageId, "28-12-2026", "5", popId, "", "", "", "", "", user, "01799887766", "", "", "", "", "", "", "", "pppoe", date, "", "fixed_date", "regular"].join(",");
    const up = await call(owner, "POST", "/clients/bulk-csv/upload", { mode: "new", csvText: `${head}\n${row("csv_no", "")}\n${row("csv_yes", "15/03/2024")}` });
    expect(up.json, up.text).toMatchObject({ approvedCount: 1, rejectedCount: 1 });
    expect(up.json.rejectedRows[0].reason).toContain("Connection Date");
  });

  it("writes the three fixed columns, the date as year-month-day, and plain numbers", async () => {
    const made = await call(owner, "POST", "/clients/less-info", { ...person("withdate"), connectionDate: "2024-02-09" });
    expect(made.status, made.text).toBe(201);
    const r = await report();
    const row = r.items.find((x: Json) => x.client_username === "withdate");
    expect(row).toMatchObject({
      client_type: "Home", connection_type: "Wired", bandwidth_distribution_point: "NOC", connectivity_type: "Shared", activation_date: "2024-02-09", client_mobile: expect.stringContaining("1711112222"),
    });
    expect(row.bandwidth_allocation).toMatch(/^\d+$/);
    expect(row.selling_price_bdt_excluding_vat).toMatch(/^\d+(\.\d*[1-9])?$/);
    expect((await report("&clientType=none")).items[0].client_type).toBeNull();

    const bulk = await call(owner, "POST", "/clients/bulk/run", { action: "connection_date", clientIds: [made.json.id], connectionDate: "2023-01-05" });
    expect(bulk.json.succeededCount, bulk.text).toBe(1);
    expect((await call(owner, "PATCH", `/clients/${made.json.id}`, { email: "w@d.test" })).status).toBe(200);
    expect((await report()).items.find((x: Json) => x.client_username === "withdate").activation_date).toBe("2023-01-05");
  });

  it("turns a new connection ticket into a client that has a password and the date", async () => {
    const topics = (await call(owner, "GET", "/tickets/topics")).json.items as Json[];
    const tk = await call(owner, "POST", "/tickets", { topicId: topics.find((x) => x.isNewConnection)?.id ?? topics[0]!.id, subject: "New line", applicantName: "Karim", applicantPhone: "01711113333", applicantAddress: "Road 1" });
    expect(tk.status, tk.text).toBe(201);
    const id = tk.json.id ?? tk.json.ticketId;
    const made = await call(owner, "POST", `/tickets/${id}/create-client`, { pppoeUsername: "karim01", pppoePassword: "pw1234", packageId, expireDate: "2027-01-10", connectionDate: "2026-12-20" });
    expect(made.status, made.text).toBe(201);
    const [cl] = await db.admin`
      SELECT to_char(c.connection_date, 'YYYY-MM-DD') AS d, c.branch_id IS NOT NULL AS branch, s.client_id IS NOT NULL AS secret
      FROM clients c LEFT JOIN client_secrets s ON s.client_id = c.id WHERE c.id = ${made.json.clientId}`;
    expect(cl).toEqual({ d: "2026-12-20", branch: true, secret: true });
  });
});

describe("documents", () => {
  it("gives the picture to everyone who sees the client, and both NID sides only with the permission", async () => {
    const id = (await call(owner, "POST", "/clients/less-info", { ...person("docs1"), connectionDate: "2026-12-01" })).json.id as string;
    const pic = "data:image/png;base64,iVBORw0KGgo=";
    for (const docType of ["photo", "nid_front", "nid_back"]) expect((await call(owner, "POST", `/clients/${id}/documents`, { docType, dataUrl: pic })).status).toBe(200);
    const mine = (await call(owner, "GET", `/clients/${id}/profile`)).json;
    expect(mine.client).toMatchObject({ photoDataUrl: pic, nidDocDataUrl: pic, tradeLicenseDocBase64: pic, mayOpenNid: true });

    const roles = (await call(owner, "GET", "/employees/roles")).json.roles as Json[];
    const emp = await call(owner, "POST", "/employees", { name: "S", email: "s@btrc.test", password: "abc123", roleId: roles.find((x) => x.slug === "collector")!.id });
    expect(emp.status, emp.text).toBe(201);
    const eff = (await call(owner, "GET", "/employees")).json.items.find((x: Json) => x.id === emp.json.id).effectivePermissions as string[];
    await call(owner, "PUT", `/employees/${emp.json.id}/permissions`, { effectivePermissions: [...eff.filter((x) => x !== "clients.edit.nid"), "clients.view", "branches.all"] });
    const seen = await call(await login("s@btrc.test", "abc123"), "GET", `/clients/${id}/profile`);
    expect(seen.status, seen.text).toBe(200);
    expect(seen.json.client).toMatchObject({ photoDataUrl: pic, nidDocDataUrl: null, tradeLicenseDocBase64: null, mayOpenNid: false });
    expect(seen.json.documents).toEqual({ photo: true, nid: true, tradeLicense: true });
  });
});

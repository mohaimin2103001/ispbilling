import { generateKey } from "@isp/crypto";
import { seedDemoMerchant } from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

type Json = Record<string, any>;

let db: TestDb;
let app: ReturnType<typeof createApp>;
let kek: Buffer;

beforeAll(async () => {
  db = await startTestDb();
  kek = generateKey();
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
}, 120_000);

afterAll(async () => {
  await db.stop();
});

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

describe("Employee Section Rebuild — Employees, Roles, Permissions, Scope & Payroll", () => {
  it("supports custom roles, copy permissions, employee code generation, username login, permission overrides, scope checks, and payroll account deduction", async () => {
    const seed = await seedDemoMerchant(db.admin, kek, {
      slug: "emp-rebuild",
      email: "owner@emprebuild.test",
      password: "DemoMerchant!2026",
    });

    const loginOwner = await call("POST", "/v1/auth/login", {
      body: { email: "owner@emprebuild.test", password: "DemoMerchant!2026" },
    });
    expect(loginOwner.status).toBe(200);
    const mToken = loginOwner.json.token as string;

    // 1. Add second branch for Branch Access testing
    const br2Res = await call("POST", "/v1/merchant/hierarchy/branches", {
      token: mToken,
      body: { name: "Dhaka Branch", address: "Mirpur-10" },
    });
    expect(br2Res.status).toBe(201);
    const branch2Id = br2Res.json.id as string;

    // 2. Roles tab: Merchant is fixed; create custom role copied from Collector
    const rolesInit = await call("GET", "/v1/merchant/employees/roles", { token: mToken });
    expect(rolesInit.status).toBe(200);
    const merchantRole = (rolesInit.json.roles as any[]).find((r) => r.slug === "merchant");
    const collectorRole = (rolesInit.json.roles as any[]).find((r) => r.slug === "collector");
    expect(merchantRole.isSystem).toBe(true);
    expect((await call("PATCH", `/v1/merchant/employees/roles/${merchantRole.id}`, { token: mToken, body: { name: "Owner Renamed" } })).status).toBe(403);
    expect((await call("DELETE", `/v1/merchant/employees/roles/${merchantRole.id}`, { token: mToken })).status).toBe(403);

    const customRoleRes = await call("POST", "/v1/merchant/employees/roles", {
      token: mToken,
      body: {
        name: "Field Lead",
        description: "Collects bills and handles tickets",
        copyFromRoleId: collectorRole.id,
      },
    });
    expect(customRoleRes.status).toBe(201);
    const fieldLeadId = customRoleRes.json.id as string;
    expect(customRoleRes.json.permissions).toEqual(expect.arrayContaining(["clients.view", "billing.collect"]));

    // 3. Create Employee with 4 groups (Personal, Login & ID, Job, Salary) + single ticked Branch2 (NOT Home Branch1)
    const createEmp = await call("POST", "/v1/merchant/employees", {
      token: mToken,
      body: {
        name: "Karim Ahmed",
        phone: "01711223344",
        email: "karim@emprebuild.test",
        presentAddress: "Rajshahi",
        nidNumber: "1990123456789",
        joiningDate: "2026-12-01",
        username: "karim_lead",
        password: "EmpLogin!2026",
        roleId: fieldLeadId,
        homeBranchId: seed.branchId,
        branchIds: [branch2Id],
        specificClientsOnly: true,
        clientIds: [seed.clientIds.due!],
        salaryTaka: 18000,
      },
    });
    expect(createEmp.status).toBe(201);
    expect(createEmp.json.employeeCode).toBe("EMP-001");
    expect(createEmp.json.username).toBe("karim_lead");
    const empId = createEmp.json.id as string;

    // Deleting a role with 1 assigned employee is blocked with count
    const delRoleBlocked = await call("DELETE", `/v1/merchant/employees/roles/${fieldLeadId}`, { token: mToken });
    expect(delRoleBlocked.status).toBe(409);
    expect(String(delRoleBlocked.json.title)).toContain("1");

    // 4. Login with Username (karim_lead) and Password
    const empLogin = await call("POST", "/v1/auth/login", {
      body: { email: "karim_lead", password: "EmpLogin!2026" },
    });
    expect(empLogin.status).toBe(200);
    const empToken = empLogin.json.token as string;

    // Ticked only Branch 2 -> entering Home Branch 1 is rejected (403)
    const enterBr1 = await call("POST", "/v1/merchant/branches/enter", {
      token: empToken,
      body: { branchId: seed.branchId },
    });
    expect(enterBr1.status).toBe(403);

    // Grant Branch 1 access & enter it -> Specific-clients restriction still restricts to only assigned client (due)
    expect((await call("PATCH", `/v1/merchant/employees/${empId}`, { token: mToken, body: { branchIds: [seed.branchId, branch2Id] } })).status).toBe(200);
    expect((await call("POST", "/v1/merchant/branches/enter", { token: empToken, body: { branchId: seed.branchId } })).status).toBe(200);

    const okProfile = await call("GET", `/v1/merchant/clients/${seed.clientIds.due}/profile`, { token: empToken });
    expect(okProfile.status).toBe(200);
    const blockedProfile = await call("GET", `/v1/merchant/clients/${seed.clientIds.active}/profile`, { token: empToken });
    expect(blockedProfile.status).toBe(404);

    // Global Search only shows assigned client within accessible branches (and stays available)
    const searchActive = await call("GET", "/v1/merchant/search?q=Active", { token: empToken });
    expect(searchActive.status).toBe(200);
    expect(searchActive.json.items.length).toBe(0);

    // 5. Override permissions for this employee: grant `clients.list` & `clients.lock`, revoke `billing.collect`
    const overrideRes = await call("PUT", `/v1/merchant/employees/${empId}/permissions`, {
      token: mToken,
      body: {
        effectivePermissions: ["dashboard.view", "clients.view", "clients.list", "clients.lock", "collection.view"],
      },
    });
    expect(overrideRes.status).toBe(200);
    expect(overrideRes.json.extraPermissions).toEqual(expect.arrayContaining(["clients.list", "clients.lock"]));
    expect(overrideRes.json.revokedPermissions).toEqual(["billing.collect"]);

    // Verify backend enforces override immediately: collection is 403, list & lock are allowed
    const deniedCollect = await call("POST", "/v1/merchant/billing/collect-v2", {
      token: empToken,
      headers: { "idempotency-key": "emp-override-deny" },
      body: { clientId: seed.clientIds.due, amountTaka: 500, method: "cash" },
    });
    expect(deniedCollect.status).toBe(403);
    const allowedLock = await call("POST", `/v1/merchant/clients/${seed.clientIds.due}/lock`, { token: empToken });
    expect(allowedLock.status).toBe(200);

    // 6. Deactivate blocks login & kills session; Reactivate restores login
    expect((await call("POST", `/v1/merchant/employees/${empId}/deactivate`, { token: mToken })).status).toBe(200);
    expect((await call("GET", "/v1/auth/me", { token: empToken })).status).toBe(401);
    expect((await call("POST", "/v1/auth/login", { body: { email: "karim_lead", password: "EmpLogin!2026" } })).status).toBe(401);
    expect((await call("POST", `/v1/merchant/employees/${empId}/reactivate`, { token: mToken })).status).toBe(200);
    expect((await call("POST", "/v1/auth/login", { body: { email: "karim_lead", password: "EmpLogin!2026" } })).status).toBe(200);

    // 7. Payroll tab: lists active employee with Salary 18000; set Advance 3000 -> Payable 15000
    const bankRes = await call("POST", "/v1/merchant/accounts/banks", {
      token: mToken,
      body: { accountName: "Payroll Bank", accountNo: "PB-01", bankName: "BRAC Bank", openingBalanceTaka: 20000 },
    });
    expect(bankRes.status).toBe(201);
    const bankId = bankRes.json.id as string;

    // Attempting to pay 15000 from Cash when Cash balance = 0 is blocked with clear reason
    const failCash = await call("POST", "/v1/merchant/employees/payroll/pay", {
      token: mToken,
      body: { userId: empId, month: "2026-12", advanceTaka: 3000, accountType: "cash" },
    });
    expect(failCash.status).toBe(400);
    expect(String(failCash.json.title)).toMatch(/Insufficient balance/i);

    // Pay 15000 from BRAC Bank (balance 20000 -> 5000) -> succeeds + creates Salary expense under Home Branch
    const okBank = await call("POST", "/v1/merchant/employees/payroll/pay", {
      token: mToken,
      body: { userId: empId, month: "2026-12", advanceTaka: 3000, accountType: "bank", bankAccountId: bankId },
    });
    expect(okBank.status).toBe(200);
    expect(okBank.json.status).toBe("paid");

    // Paying twice for the same month is blocked (409)
    const payTwice = await call("POST", "/v1/merchant/employees/payroll/pay", {
      token: mToken,
      body: { userId: empId, month: "2026-12", accountType: "bank", bankAccountId: bankId },
    });
    expect(payTwice.status).toBe(409);

    // Bank balance deducted to 5000 & Salary expense entry exists in Accounts under Home Branch
    const banksAfter = await call("GET", "/v1/merchant/accounts/banks", { token: mToken });
    const pbRow = (banksAfter.json.items as any[]).find((b) => b.id === bankId);
    expect(pbRow.balancePaisa).toBe(500000);

    const expAfter = await call("GET", "/v1/merchant/accounts/expenses?month=2026-12", { token: mToken });
    const salExp = (expAfter.json.items as any[]).find((x) => x.category === "Salary");
    expect(salExp).toBeTruthy();
    expect(salExp.amountPaisa).toBe(1500000);
    expect(salExp.note).toContain("EMP-001");
    expect(salExp.branchName).toBe("Rajshahi Main Branch");
  });
});

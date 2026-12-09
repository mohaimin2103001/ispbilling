import { generateKey, hashPassword } from "@isp/crypto";
import { seedDemoMerchant, tenantTx } from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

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
async function call(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = {};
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

describe("56 Finalized Decisions — API & Business Rules", () => {
  it("verifies recharge coupon/partial cap, dashboard target vs achievement, tickets, payroll, banks, reseller cap, branch limits & portal approval", async () => {
    const seed = await seedDemoMerchant(db.admin, kek, {
      slug: "decisions-56",
      email: "owner@d56.test",
      password: "DemoMerchant!2026",
    });

    const login = await call("POST", "/v1/auth/login", {
      body: { email: "owner@d56.test", password: "DemoMerchant!2026", rememberMe: true },
    });
    expect(login.status).toBe(200);
    const token = login.json.token as string;

    // 1. Public branding works without auth
    const branding = await call("GET", "/v1/auth/branding?slug=decisions-56");
    expect(branding.status).toBe(200);
    expect(branding.json.companyName).toBeTruthy();

    // 2. Dashboard Target vs Achievement excludes Free clients
    const dash = await call("GET", "/v1/merchant/billing/dashboard", { token });
    expect(dash.status).toBe(200);
    expect(dash.json.targetVsAchievement).toBeDefined();
    expect(dash.json.targetVsAchievement.billableClients).toBeGreaterThan(0);
    expect(dash.json.targetVsAchievement.remainingPaisa).toBe(
      Math.max(0, dash.json.targetVsAchievement.targetPaisa - dash.json.targetVsAchievement.achievedPaisa),
    );

    // 3. Coupon + Recharge (Part 10 2026-12-09: coupons enabled on all methods including Cash; partial due cap default 200 Taka)
    const cpn = await call("POST", "/v1/merchant/billing/coupons", {
      token,
      body: { code: "BKASH50", discountTaka: 50 },
    });
    expect(cpn.status).toBe(201);

    const cashCpnOk = await call("POST", "/v1/merchant/billing/coupons/validate", {
      token,
      body: { code: "BKASH50", method: "cash", billTaka: 1000 },
    });
    expect(cashCpnOk.status).toBe(200);
    expect(cashCpnOk.json.payablePaisa).toBe(95000);

    // Partial due > 200 fails
    const partialOverFail = await call("POST", "/v1/merchant/billing/recharge", {
      token,
      body: {
        clientId: seed.clientIds.due,
        method: "bkash_personal",
        couponCode: "BKASH50",
        paidAmountTaka: 100, // much more than 200 short
      },
    });
    expect(partialOverFail.status).toBe(400);

    // Partial due <= 200 with Coupon succeeds on bKash
    const rechOk = await call("POST", "/v1/merchant/billing/recharge", {
      token,
      body: {
        clientId: seed.clientIds.due,
        method: "bkash_personal",
        couponCode: "BKASH50",
        paidAmountTaka: 800,
      },
    });
    expect(rechOk.status).toBe(201);
    expect(rechOk.json.discountPaisa).toBe(5000);
    expect(rechOk.json.couponCode).toBe("BKASH50");

    // 4. Due separation (Normal vs VIP) + Special Lists (Free / VIP / Advance)
    const dueRes = await call("GET", "/v1/merchant/billing/due", { token });
    expect(dueRes.status).toBe(200);
    expect(Array.isArray(dueRes.json.normalDue)).toBe(true);
    expect(Array.isArray(dueRes.json.vipDue)).toBe(true);
    expect(dueRes.json.summary.totalDuePaisa).toBe(
      dueRes.json.summary.normalTotalPaisa + dueRes.json.summary.vipTotalPaisa,
    );

    const spec = await call("GET", "/v1/merchant/billing/special-lists", { token });
    expect(spec.status).toBe(200);
    expect(spec.json.vip.length).toBeGreaterThan(0);
    expect(spec.json.free.length).toBeGreaterThan(0);

    // 5. Tickets: Cable Team Work (no clientId) + Pending + Soft Delete
    const topics = await call("GET", "/v1/merchant/tickets/topics", { token });
    const topicId = topics.json.items[0].id as string;
    const cableTk = await call("POST", "/v1/merchant/tickets", {
      token,
      body: {
        ticketType: "cable_team_work",
        areaLocation: "Binodpur Main DP",
        workDescription: "Replace 12-core splice closure",
        topicId,
        subject: "Core fiber splice repair",
      },
    });
    expect(cableTk.status).toBe(201);
    const pendRes = await call("POST", `/v1/merchant/tickets/${cableTk.json.id}/status`, {
      token,
      body: { status: "pending" },
    });
    expect(pendRes.status).toBe(200);
    const delTk = await call("DELETE", `/v1/merchant/tickets/${cableTk.json.id}`, { token });
    expect(delTk.status).toBe(200);
    const listTk = await call("GET", "/v1/merchant/tickets", { token });
    expect(listTk.json.items.some((x: any) => x.id === cableTk.json.id)).toBe(false);

    // 6. Employee Specific Client Access + Branch Manager + Payroll + Merchant-Only Settings Gate
    const empPass = await hashPassword("Employee!2026");
    const [emp] = await tenantTx(db.admin, { tenantId: seed.tenantId }, (tx) => tx<{ id: string }[]>`
      INSERT INTO users (tenant_id, branch_id, home_branch_id, specific_clients_only, email, name, role, permissions, password_hash)
      VALUES (${seed.tenantId}, ${seed.branchId}, ${seed.branchId}, true, 'emp@d56.test', 'Scoped Emp', 'manager',
              ARRAY['clients.view', 'billing.view', 'settings.view'], ${empPass})
      RETURNING id`);
    await tenantTx(db.admin, { tenantId: seed.tenantId }, (tx) => tx`
      INSERT INTO employee_clients (tenant_id, user_id, client_id)
      VALUES (${seed.tenantId}, ${emp!.id}, ${seed.clientIds.active})`);

    const empLogin = await call("POST", "/v1/auth/login", {
      body: { email: "emp@d56.test", password: "Employee!2026" },
    });
    const empToken = empLogin.json.token as string;
    const scopedClients = await call("GET", "/v1/merchant/clients", { token: empToken });
    expect(scopedClients.status).toBe(200);
    expect(scopedClients.json.items.length).toBe(1);
    expect(scopedClients.json.items[0].id).toBe(seed.clientIds.active);

    // Employee NEVER sees Merchant-only My Package / User Limit
    const empPlanFail = await call("GET", "/v1/merchant/settings/account-plan", { token: empToken });
    expect(empPlanFail.status).toBe(403);

    // Notify employee with 0 cash in hand returns 400
    const notifyZero = await call("POST", `/v1/merchant/accounts/cash-balances/${emp!.id}/notify`, { token, body: {} });
    expect(notifyZero.status).toBe(400);

    // Payroll save & pay
    const pr = await call("POST", "/v1/merchant/employees/payroll", {
      token,
      body: { userId: emp!.id, month: "2026-12", salaryTaka: 15000, advanceTaka: 2000 },
    });
    expect(pr.status).toBe(201);
    const prPay = await call("POST", `/v1/merchant/employees/payroll/${pr.json.id}/pay`, {
      token,
      body: { amountTaka: 13000 },
    });
    expect(prPay.status).toBe(200);
    expect(prPay.json.status).toBe("paid");

    // 7. Bank Accounts + Income + Fund Transfer + Statement
    const b1 = await call("POST", "/v1/merchant/accounts/banks", {
      token,
      body: { accountName: "Main Ops", accountNo: "1001", bankName: "DBBL", branchName: "Motijheel", openingBalanceTaka: 10000 },
    });
    const b2 = await call("POST", "/v1/merchant/accounts/banks", {
      token,
      body: { accountName: "Reserve", accountNo: "2002", bankName: "City Bank", openingBalanceTaka: 2000 },
    });
    expect(b1.status).toBe(201);
    expect(b2.status).toBe(201);

    const ft = await call("POST", "/v1/merchant/accounts/fund-transfers", {
      token,
      body: { fromAccountId: b1.json.id, toAccountId: b2.json.id, amountTaka: 3000, reference: "TX-01" },
    });
    expect(ft.status).toBe(201);

    const banksAfter = await call("GET", "/v1/merchant/accounts/banks", { token });
    const row1 = banksAfter.json.items.find((x: any) => x.id === b1.json.id);
    const row2 = banksAfter.json.items.find((x: any) => x.id === b2.json.id);
    expect(row1.balancePaisa).toBe(700000);
    expect(row2.balancePaisa).toBe(500000);

    // 8. Reseller 3-day extend cap & Collect Payment sharing live reseller_ledger
    const resAdd = await call("POST", "/v1/merchant/resellers", {
      token,
      body: { name: "Reseller D56", email: "r56@d56.test", password: "ResellerPass!2026", maxExtendDays: 3 },
    });
    expect(resAdd.status).toBe(201);
    await call("POST", `/v1/merchant/resellers/${resAdd.json.id}/ledger`, {
      token,
      body: { kind: "invoice", amountTaka: 5000, reason: "Monthly wholesale invoice" },
    });
    const resDue = await call("GET", "/v1/merchant/billing/due/resellers", { token });
    expect(resDue.json.items.find((r: any) => r.id === resAdd.json.id).duePaisa).toBe(500000);

    const colRes = await call("POST", `/v1/merchant/resellers/${resAdd.json.id}/collect-payment`, {
      token,
      body: { amountTaka: 2000 },
    });
    expect(colRes.status).toBe(201);
    expect(colRes.json.newDuePaisa).toBe(300000);

    // 9. Super Admin max_branches enforcement & Branch Add without phone
    const sPatch = await call("PATCH", "/v1/merchant/billing/settings", { token, body: { maxBranches: 1 } });
    expect(sPatch.status).toBe(200);
    const brLimitFail = await call("POST", "/v1/merchant/hierarchy/branches", {
      token,
      body: { name: "Blocked Second Branch", address: "Dhaka" },
    });
    expect(brLimitFail.status).toBe(403);

    // 10. Customer Portal Offer & Package Change Request Approval
    const pkgList = await call("GET", "/v1/merchant/packages", { token });
    const offerRes = await call("POST", "/v1/merchant/customer-app/offers", {
      token,
      body: { title: "Eid Offer", description: "20Mbps Upgrade", priceTaka: 900, packageId: pkgList.json.items[1]?.id },
    });
    expect(offerRes.status).toBe(201);
    if (pkgList.json.items.length >= 2) {
      const pcr = await call("POST", "/v1/merchant/customer-app/package-requests", {
        token,
        body: { clientId: seed.clientIds.active, toPackageId: pkgList.json.items[1].id },
      });
      expect(pcr.status).toBe(201);
      const approvePcr = await call("POST", `/v1/merchant/customer-app/package-requests/${pcr.json.id}/resolve`, {
        token,
        body: { decision: "approved" },
      });
      expect(approvePcr.status).toBe(200);
    }
  });
});

import { generateKey } from "@isp/crypto";
import { checkAbnormalBandwidthAlerts, evaluateAreaDownIncidents, seedDemoMerchant, tenantTx } from "@isp/db";
import { classifyRxPower, dhakaToday, lookupBangladeshMacVendor } from "@isp/domain";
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
  return { status: res.status, json, text };
}

describe("Dec 10-14 Complete Decisions & Modules", () => {
  it("verifies domain BD OUI lookup & 4-tier optical RX signal grading", () => {
    expect(lookupBangladeshMacVendor("50:C7:BF:11:22:33")).toBe("TP-Link");
    expect(lookupBangladeshMacVendor("C8-3A-35-AA-BB-CC")).toBe("Tenda");
    expect(lookupBangladeshMacVendor("DE:AD:BE:EF:00:01")).toBeNull();

    expect(classifyRxPower("online", -18)).toBe("good");
    expect(classifyRxPower("online", -25.5)).toBe("weak");
    expect(classifyRxPower("online", -29.2)).toBe("bad");
    expect(classifyRxPower("online", -9.5)).toBe("too_strong");
    expect(classifyRxPower("online", 0)).toBe("unknown");
    expect(classifyRxPower("online", -55)).toBe("unknown");
  });

  it("verifies VAT calculation, payment refund, sensitive permissions, reseller CSV pending, BTRC export, SMS preview, CGNAT/commands, OLT extra & write-guard, GIS, incidents, schedules, assets, white-label, vouchers, referrals, ranking & AI assistant", async () => {
    const seed = await seedDemoMerchant(db.admin, kek, {
      slug: "dec14-isp",
      email: "owner@dec14.test",
      password: "DemoMerchant!2026",
    });
    // The demo router's address is private: some networks refuse it at once, others keep it hanging.
    await db.admin`UPDATE routers SET host = '127.0.0.1', api_port = 1`;

    const login = await call("POST", "/v1/auth/login", {
      body: { email: "owner@dec14.test", password: "DemoMerchant!2026", rememberMe: true },
    });
    expect(login.status).toBe(200);
    const token = login.json.token as string;

    // 1. VAT 5% enabled + Payment Refund (partial + full expiry rollback)
    const vatSave = await call("PATCH", "/v1/merchant/settings/invoice", {
      token,
      body: { vatEnabled: true, vatPercent: 5 },
    });
    expect(vatSave.status).toBe(200);

    const activeId = seed.clientIds.active;
    const dueId = seed.clientIds.due;
    const preProfile = await call("GET", `/v1/merchant/clients/${dueId}/profile`, { token });
    expect(preProfile.status, preProfile.text).toBe(200);
    const pkgPaisa = Number(preProfile.json.client?.packagePricePaisa ?? 100000);
    const discPaisa = Number(preProfile.json.client?.discountPaisa ?? 0);
    const billPaisa = Math.max(0, pkgPaisa - discPaisa);
    const vatInclusiveTaka = Math.round((billPaisa * 1.05) / 100);
    const [preCli] = await db.admin<{ expires_on: string }[]>`
      SELECT to_char(expires_on, 'YYYY-MM-DD') AS expires_on FROM clients WHERE id = ${dueId}`;

    const rech = await call("POST", "/v1/merchant/billing/recharge", {
      token,
      headers: { "idempotency-key": `dec14-rech-${Date.now()}` },
      body: { clientId: dueId, paidAmountTaka: vatInclusiveTaka, method: "cash" },
    });
    expect(rech.status, rech.text).toBe(201);
    expect(rech.json.vatPaisa).toBe(Math.round((billPaisa * 5) / 100));

    const vatRep = await call("GET", `/v1/merchant/billing/vat-report?month=${dhakaToday().slice(0, 7)}`, { token });
    expect(vatRep.status).toBe(200);
    expect(vatRep.json.items.length).toBeGreaterThan(0);

    const dueProfile = await call("GET", `/v1/merchant/clients/${dueId}/profile`, { token });
    const latestPay = dueProfile.json.payments[0];
    expect(latestPay).toBeDefined();

    // Full refund rolls back current-month expiry
    const refundFull = await call("POST", `/v1/merchant/payments/${latestPay.id}/refund`, {
      token,
      body: {
        amountTaka: Math.round(Number(latestPay.amountPaisa) / 100),
        method: "cash",
        reason: "Client cancelled subscription same day",
      },
    });
    expect(refundFull.status, refundFull.text).toBe(201);
    expect(refundFull.json.rolledBackValidity).toBe(true);
    const [postCli] = await db.admin<{ expires_on: string; status: string }[]>`
      SELECT to_char(expires_on, 'YYYY-MM-DD') AS expires_on, status FROM clients WHERE id = ${dueId}`;
    expect(postCli!.expires_on <= preCli!.expires_on).toBe(true);

    const refundsList = await call("GET", "/v1/merchant/billing/refunds", { token });
    expect(refundsList.status).toBe(200);
    expect(refundsList.json.items.length).toBeGreaterThan(0);

    // 2. Sensitive field permission enforcement for limited employee
    const empRes = await call("POST", "/v1/merchant/employees", {
      token,
      body: {
        name: "Limited Staff",
        email: "limited@dec14.test",
        password: "StaffPass!2026",
        phone: "01711111222",
        role: "support",
        homeBranchId: seed.branchId,
        salaryTaka: 12000,
        permissions: ["dashboard.view", "clients.view", "clients.edit"],
      },
    });
    expect(empRes.status, empRes.text).toBe(201);
    const empId = empRes.json.id as string;
    const staffLogin = await call("POST", "/v1/auth/login", {
      body: { email: "limited@dec14.test", password: "StaffPass!2026" },
    });
    const staffToken = staffLogin.json.token as string;

    const patchNidForbidden = await call("PATCH", `/v1/merchant/clients/${activeId}`, {
      token: staffToken,
      body: { nidNumber: "1990123456789" },
    });
    expect(patchNidForbidden.status).toBe(403);

    const aiForbidden = await call("POST", "/v1/merchant/ai-assistant/ask", {
      token: staffToken,
      body: { question: "How to recharge?" },
    });
    expect(aiForbidden.status).toBe(403);

    // Grant AI permission -> works
    const grantAi = await call("PATCH", `/v1/merchant/employees/${empId}`, {
      token,
      body: { permissions: ["dashboard.view", "clients.view", "clients.edit", "ai_assistant.use"] },
    });
    expect(grantAi.status, grantAi.text).toBe(200);
    const aiOk = await call("POST", "/v1/merchant/ai-assistant/ask", {
      token: staffToken,
      body: { question: "কিভাবে রিচার্জ করবো?" },
    });
    expect(aiOk.status, aiOk.text).toBe(200);
    expect(aiOk.json.answer).toContain("রিচার্জ");

    // 3. BTRC Export CSV + Due areasWithDue + SMS Templates & Preview
    const btrc = await call("GET", "/v1/merchant/clients/btrc-export", { token });
    expect(btrc.status).toBe(200);
    expect(btrc.text).toContain("client_type,connection_type,client_username,bandwidth_distribution_point,connectivity_type,activation_date,bandwidth_allocation,allocated_ip,division,district,thana,address,client_mobile,client_email,selling_price_bdt_excluding_vat");

    const dueList = await call("GET", "/v1/merchant/billing/due", { token });
    expect(dueList.status).toBe(200);
    expect(Array.isArray(dueList.json.areasWithDue)).toBe(true);

    const smsTpls = await call("GET", "/v1/merchant/sms/templates", { token });
    expect(smsTpls.status).toBe(200);
    expect(smsTpls.json.variables.some((v: any) => v.key === "paid_amount")).toBe(true);

    const smsPrev = await call("POST", "/v1/merchant/sms/preview", {
      token,
      body: { body: "Dear {name}, paid {paid_amount}, bill {monthly_bill}, due {due_amount}" },
    });
    expect(smsPrev.status).toBe(200);
    expect(smsPrev.json.rendered).toContain("৮০০");
    expect(smsPrev.json.rendered).toContain("২০০");
    expect(smsPrev.json.rendered).not.toContain("{paid_amount}");

    // 4. Reseller CSV Pending Approval + Mandatory Reject Reason
    const resRes = await call("POST", "/v1/merchant/resellers", {
      token,
      body: {
        name: "Karim Reseller",
        email: "karim@dec14.test",
        password: "ResellerPass!2026",
        allowedRouterId: seed.routerId,
        allowedPackageIds: [seed.packageIds[0]!],
      },
    });
    expect(resRes.status, resRes.text).toBe(201);
    const resLogin = await call("POST", "/v1/auth/login", {
      body: { email: "karim@dec14.test", password: "ResellerPass!2026" },
    });
    const resToken = resLogin.json.token as string;
    const resellerId = resRes.json.id as string;
    const csvTmpl = await call("GET", "/v1/merchant/clients/bulk-csv/template", { token: resToken });
    const pendingRow = ["", "r_csv_u1", "pass1234", seed.packageIds[0]!, "28-12-2026", "5", seed.popId, "", "", "", resellerId, "", "CSV Reseller", "01799887766", "", "", "", "", "", "", "", "pppoe", "2026-11-01", "", "fixed_date", "regular"].join(",");
    const resCsvUp = await call("POST", "/v1/merchant/clients/bulk-csv/upload", {
      token: resToken,
      body: { mode: "new", csvText: `${csvTmpl.text.trim()}\n${pendingRow}` },
    });
    expect(resCsvUp.status, resCsvUp.text).toBe(200);
    expect(resCsvUp.json.pendingApproval).toBe(true);
    expect(resCsvUp.json.approvedCount, resCsvUp.text).toBe(1);

    const pendingList = await call("GET", "/v1/merchant/reseller-csv-pending", { token });
    expect(pendingList.status).toBe(200);
    expect(pendingList.json.items.some((x: any) => x.pppoeUsername === "r_csv_u1" && x.approvalStatus === "pending")).toBe(true);
    const pendingCid = pendingList.json.items.find((x: any) => x.pppoeUsername === "r_csv_u1").id as string;

    const rejNoReason = await call("POST", "/v1/merchant/reseller-csv-pending/resolve", {
      token,
      body: { clientIds: [pendingCid], decision: "rejected", reason: "" },
    });
    expect(rejNoReason.status).toBe(400);

    const rejOk = await call("POST", "/v1/merchant/reseller-csv-pending/resolve", {
      token,
      body: { clientIds: [pendingCid], decision: "rejected", reason: "NID mismatch" },
    });
    expect(rejOk.status).toBe(200);

    // 5. Router Health, CGNAT Tunnel & Command Queue + MAC Binding + OLT Extra/Write Guard
    const tun = await call("PATCH", `/v1/merchant/routers/${seed.routerId}/connection-config`, {
      token,
      body: { connectionMode: "tunnel", wanPingTarget: "8.8.8.8" },
    });
    expect(tun.status).toBe(200);
    expect(tun.json.script).toContain("AutoNovaQ-Tunnel");

    const cmds = await call("GET", "/v1/merchant/routers/commands", { token });
    expect(cmds.status).toBe(200);
    expect(Array.isArray(cmds.json.items)).toBe(true);

    const macBind = await call("POST", `/v1/merchant/clients/${activeId}/mac-bind`, {
      token,
      body: { bind: true, macAddress: "50:C7:BF:11:22:33", mode: "block" },
    });
    expect(macBind.status, macBind.text).toBe(200);
    expect(macBind.json.macBound).toBe(true);

    const oltList = await call("GET", "/v1/merchant/olts", { token });
    const oltId = oltList.json.items?.[0]?.id as string | undefined;
    if (oltId) {
      const onusRes = await call("GET", `/v1/merchant/olts/${oltId}/onus`, { token });
      expect(onusRes.status).toBe(200);
      expect(onusRes.json.writeVerified).toBe(false);
      const firstOnu = onusRes.json.items?.[0]?.id as string | undefined;
      if (firstOnu) {
        const ctrl = await call("POST", `/v1/merchant/olts/onus/${firstOnu}/control`, {
          token,
          body: { action: "reboot" },
        });
        expect(ctrl.status).toBe(400);
      }
    }

    // 6. Field Schedule (double-book warning) + Assets (Maintenance -> Expense + Dispose)
    const sched1 = await call("POST", "/v1/merchant/schedules", {
      token,
      body: {
        technicianId: empId,
        scheduledDate: "2026-12-20",
        slotStart: "10:00",
        slotEnd: "12:00",
        title: "New Fiber Drop",
      },
    });
    expect(sched1.status).toBe(201);
    expect(sched1.json.doubleBookedWarning).toBe(false);

    const sched2 = await call("POST", "/v1/merchant/schedules", {
      token,
      body: {
        technicianId: empId,
        scheduledDate: "2026-12-20",
        slotStart: "11:00",
        slotEnd: "13:00",
        title: "ONU Swap",
      },
    });
    expect(sched2.status).toBe(201);
    expect(sched2.json.doubleBookedWarning).toBe(true);

    const assetCreate = await call("POST", "/v1/merchant/assets", {
      token,
      body: {
        assetTag: "AST-2026-01",
        name: "Core OLT chassis",
        categoryName: "Network",
        purchasePriceTaka: 80000,
        usefulLifeYears: 5,
      },
    });
    expect(assetCreate.status).toBe(201);
    const assetId = assetCreate.json.id as string;

    const maint = await call("POST", `/v1/merchant/assets/${assetId}/maintenance`, {
      token,
      body: { serviceDate: "2026-12-14", workDone: "PSU fan replacement", costTaka: 500 },
    });
    expect(maint.status).toBe(201);

    const disp = await call("POST", `/v1/merchant/assets/${assetId}/dispose`, {
      token,
      body: { reason: "Upgraded to 16-port OLT", saleTaka: 25000 },
    });
    expect(disp.status).toBe(200);

    // 7. White-Label + Public Expire Lookup + GIS + Telegram + Area Down + Abnormal BW check
    const wl = await call("PATCH", "/v1/merchant/settings/white-label", {
      token,
      body: { brandColor: "#14532d", subdomainSlug: "dec14isp" },
    });
    expect(wl.status).toBe(200);

    const pubLookup = await call(
      "GET",
      `/v1/public/expire-lookup?slug=dec14-isp&pppoe=${encodeURIComponent(String(preProfile.json.client.pppoeUsername))}`,
    );
    expect(pubLookup.status, pubLookup.text).toBe(200);
    expect(pubLookup.json.brandColor).toBe("#14532d");

    const gis = await call("GET", "/v1/merchant/gis/nodes", { token });
    expect(gis.status).toBe(200);
    expect(typeof gis.json.unpinnedClientCount).toBe("number");

    await tenantTx(db.sql, { tenantId: seed.tenantId, userId: seed.merchantUserId, role: "merchant" }, async (tx) => {
      await evaluateAreaDownIncidents(tx, seed.tenantId);
      await checkAbnormalBandwidthAlerts(tx, seed.tenantId);
    });

    // 8. Offer Vouchers (6-char, 3-wrong lock -> unlock, printed bearer), Referrals, Client Ranking
    const issueOffer = await call("POST", "/v1/merchant/vouchers/issue", {
      token,
      body: {
        kind: "pppoe_offer",
        title: "Winter 100 Off",
        discountType: "fixed",
        discountValueTakaOrPct: 100,
        clientIds: [activeId],
      },
    });
    expect(issueOffer.status, issueOffer.text).toBe(201);
    const issuedCode = issueOffer.json.vouchers[0].plainCodeOnce as string;
    expect(issuedCode.length).toBe(6);

    // 3 wrong tries lock activeId
    for (let i = 0; i < 3; i++) {
      const bad = await call("POST", "/v1/merchant/vouchers/validate", {
        token,
        body: { clientId: activeId, code: "WRONG1" },
      });
      expect(bad.status).toBe(400);
    }
    const lockedOut = await call("POST", "/v1/merchant/vouchers/validate", {
      token,
      body: { clientId: activeId, code: issuedCode },
    });
    expect(lockedOut.status).toBe(400);

    const unlk = await call("POST", `/v1/merchant/vouchers/locks/${activeId}/unlock`, { token });
    expect(unlk.status).toBe(200);

    const validNow = await call("POST", "/v1/merchant/vouchers/validate", {
      token,
      body: { clientId: activeId, code: issuedCode, door: "portal" },
    });
    expect(validNow.status).toBe(200);
    expect(validNow.json.discountPaisa).toBe(10000);

    const printed = await call("POST", "/v1/merchant/vouchers/issue", {
      token,
      body: {
        kind: "printed",
        title: "Pamphlet Promo",
        discountType: "percent",
        discountValueTakaOrPct: 10,
        quantity: 3,
      },
    });
    expect(printed.status, printed.text).toBe(201);
    expect(printed.json.vouchers.length).toBe(3);

    const ref = await call("POST", "/v1/merchant/vouchers/referrals", {
      token,
      body: { referrerClientId: activeId, referredClientId: dueId, bonusTaka: 200 },
    });
    expect(ref.status).toBe(201);

    const ranking = await call("GET", "/v1/merchant/vouchers/ranking", { token });
    expect(ranking.status).toBe(200);
    expect(Array.isArray(ranking.json.items)).toBe(true);
  });
});

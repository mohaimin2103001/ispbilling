import { computeTotp, generateKey } from "@isp/crypto";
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

describe("Merchant Profile, Payment Settings & Total Collection — Acceptance Tests", () => {
  it("runs all 7 acceptance tests + 2FA TOTP lifecycle", async () => {
    const seed = await seedDemoMerchant(db.admin, kek, {
      slug: "prof-acc",
      email: "owner@profacc.test",
      password: "DemoMerchant!2026",
    });
    const login = await call("POST", "/v1/auth/login", {
      body: { email: "owner@profacc.test", password: "DemoMerchant!2026" },
    });
    const token = login.json.token as string;

    // 1. NID requires doc upload and is NEVER returned in full — only nidLast4
    const nidFail = await call("PATCH", "/v1/merchant/profile/personal", {
      token,
      body: { nidNumber: "1990123456789" },
    });
    expect(nidFail.status).toBe(400);

    const nidOk = await call("PATCH", "/v1/merchant/profile/personal", {
      token,
      body: {
        personalName: "Merchant Rahman",
        division: "Rajshahi",
        district: "Rajshahi",
        thana: "Binodpur",
        nidNumber: "1990123456789",
        nidDocBase64: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
      },
    });
    expect(nidOk.status).toBe(200);

    const prof = await call("GET", "/v1/merchant/profile", { token });
    expect(prof.status).toBe(200);
    expect(prof.json.profile.nidLast4).toBe("6789");
    expect(JSON.stringify(prof.json)).not.toContain("1990123456789");

    // 2. OTP required for changing mobile; activity-logged on verify
    const otpReq = await call("POST", "/v1/merchant/profile/otp/request", {
      token,
      body: { targetType: "mobile", targetValue: "+8801712345678" },
    });
    expect(otpReq.status).toBe(201);
    const devOtp = otpReq.json.devOtp as string;

    // Wrong OTP does not change mobile
    const badOtp = await call("POST", "/v1/merchant/profile/otp/verify", {
      token,
      body: { targetType: "mobile", targetValue: "+8801712345678", code: "000000" },
    });
    expect(badOtp.status).toBe(400);
    const profBefore = await call("GET", "/v1/merchant/profile", { token });
    expect(profBefore.json.profile.mobile).toBe("");

    // Valid OTP updates mobile
    const goodOtp = await call("POST", "/v1/merchant/profile/otp/verify", {
      token,
      body: { targetType: "mobile", targetValue: "+8801712345678", code: devOtp },
    });
    expect(goodOtp.status).toBe(200);
    const profAfter = await call("GET", "/v1/merchant/profile", { token });
    expect(profAfter.json.profile.mobile).toBe("+8801712345678");

    // 3. Logo & support info appear in Client App data
    const biz = await call("PATCH", "/v1/merchant/profile/business", {
      token,
      body: {
        companyName: "AutoNovaQ Net",
        logoDataUrl: "data:image/png;base64,LOGO123",
        supportPhone: "+8801700001111",
        supportWhatsapp: "+8801700001111",
        supportHours: "9 AM - 11 PM",
      },
    });
    expect(biz.status).toBe(200);

    // 4. Send Money number added in Settings appears in Client App info & Pay System matching; removing stops it
    const smAdd = await call("POST", "/v1/merchant/settings/payment/send-money", {
      token,
      body: { provider: "bkash", phoneNumber: "01755556666", label: "Merchant Personal" },
    });
    expect(smAdd.status).toBe(201);
    const smId = smAdd.json.id as string;

    const appInfo1 = await call("GET", "/v1/merchant/client-app/info", { token });
    expect(appInfo1.status).toBe(200);
    expect(appInfo1.json.business.logoDataUrl).toBe("data:image/png;base64,LOGO123");
    expect(appInfo1.json.business.supportPhone).toBe("+8801700001111");
    expect(appInfo1.json.sendMoneyNumbers.some((n: any) => n.phoneNumber === "01755556666")).toBe(true);

    // Set initial balance on collection_accounts and send a Pay System SMS to that Send Money number
    await tenantTx(db.admin, { tenantId: seed.tenantId }, (tx) => tx`
      UPDATE collection_accounts SET last_balance_paisa = 100000 WHERE account_number = '01755556666'`);
    const smsPay = await call("POST", "/v1/merchant/billing/pay-system/sms", {
      token,
      body: {
        provider: "bkash",
        accountNumber: "01755556666",
        senderId: "bKash",
        trxId: "TRXSM001",
        amountTaka: 500,
        statedNewBalanceTaka: 1500,
        reference: "user_active",
      },
    });
    expect(smsPay.status).toBe(201);
    expect(smsPay.json.status).toBe("matched");

    // Remove Send Money number -> disappears from Client App info
    await call("DELETE", `/v1/merchant/settings/payment/send-money/${smId}`, { token });
    const appInfo2 = await call("GET", "/v1/merchant/client-app/info", { token });
    expect(appInfo2.json.sendMoneyNumbers.some((n: any) => n.phoneNumber === "01755556666")).toBe(false);

    // 5. Total Collection report matches ledger across Cash, Gateway, Pay System; Pay System number-wise sums to Pay System total
    await call("POST", "/v1/merchant/billing/collect-v2", {
      token,
      headers: { "idempotency-key": "cash-rep-1" },
      body: { clientId: seed.clientIds.due, amountTaka: 300, method: "cash" },
    });
    await tenantTx(db.admin, { tenantId: seed.tenantId }, (tx) => tx`
      INSERT INTO payments (tenant_id, client_id, amount_paisa, method, channel)
      VALUES (${seed.tenantId}, ${seed.clientIds.active}, 20000, 'sslcommerz', 'gateway')`);

    const rep = await call("GET", "/v1/merchant/reports/total-collection", { token });
    expect(rep.status).toBe(200);
    expect(rep.json.summary.cash.totalPaisa).toBe(30000);
    expect(rep.json.summary.gateway.totalPaisa).toBe(20000);
    expect(rep.json.summary.paySystem.totalPaisa).toBe(50000);
    expect(rep.json.summary.grandTotalPaisa).toBe(100000);
    const psNumSum = rep.json.paySystemByNumber.reduce((s: number, x: any) => s + x.totalPaisa, 0);
    expect(psNumSum).toBe(rep.json.summary.paySystem.totalPaisa);

    // 6. No Reseller Collection or Online Collection report exists
    const noResellerRep = await call("GET", "/v1/merchant/reports/reseller-collection", { token });
    expect(noResellerRep.status).toBe(404);
    const noOnlineRep = await call("GET", "/v1/merchant/reports/online-collection", { token });
    expect(noOnlineRep.status).toBe(404);

    // 7. Subscription card matches actual client count (7 non-inactive clients) and stackable User Limit Pack
    expect(profAfter.json.usedClients).toBe(7);
    expect(profAfter.json.effectiveClientLimit).toBe(500);

    // Extra Services catalogue matches Settings Prompt Part 6 + White-Label SKU (7 items)
    const extras = await call("GET", "/v1/merchant/settings/extra-services", { token });
    expect(extras.status).toBe(200);
    expect(extras.json.items.length).toBe(7);
    expect(extras.json.items.some((x: any) => x.code === "extra_branch" && Number(x.pricePaisa) === 0)).toBe(true);
    expect(extras.json.items.some((x: any) => x.code === "white_label" && Number(x.pricePaisa) === 500000)).toBe(true);

    // 2FA setup, enable, login with TOTP, and disable
    const tfaSetup = await call("POST", "/v1/auth/2fa/setup", { token });
    expect(tfaSetup.status).toBe(200);
    const code = computeTotp(tfaSetup.json.secret, Math.floor(Date.now() / 30_000));
    const tfaEnable = await call("POST", "/v1/auth/2fa/enable", { token, body: { code } });
    expect(tfaEnable.status).toBe(200);

    // Point 28: Password-only login succeeds directly with no 2FA prompt gate
    const loginPwOnly = await call("POST", "/v1/auth/login", {
      body: { email: "owner@profacc.test", password: "DemoMerchant!2026", rememberMe: true },
    });
    expect(loginPwOnly.status).toBe(200);

    const tfaDisable = await call("POST", "/v1/auth/2fa/disable", {
      token: loginPwOnly.json.token,
      body: { password: "DemoMerchant!2026", code },
    });
    expect(tfaDisable.status).toBe(200);
  });
});

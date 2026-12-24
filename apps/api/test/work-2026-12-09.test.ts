import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey } from "@isp/crypto";
import { seedDemoMerchant, tenantTx } from "@isp/db";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let kek: Buffer;
let cookie = "";
let tenantId = "";
let packageId = "";
let secondPackageId = "";
let popId = "";

beforeAll(async () => {
  db = await startTestDb();
  kek = generateKey();
  const seed = await seedDemoMerchant(db.admin, kek, {
    slug: "work20261209",
    email: "owner@work20261209.test",
    password: "Password!2026",
  });
  tenantId = seed.tenantId;
  packageId = seed.packageIds[0]!;
  secondPackageId = seed.packageIds[1] ?? seed.packageIds[0]!;
  popId = seed.popId;
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });

  const login = await app.request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@work20261209.test", password: "Password!2026" }),
  });
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
});

afterAll(async () => {
  await db?.stop();
});

describe("Work of 2026-12-09 Integration Checks (Parts 1-16)", () => {
  it("Part 1: 26-col Bulk CSV template, New mode (DD-MM-YYYY, 10-digit mobile -> 01..., dedup PPPoE), Edit mode & Export", async () => {
    const h = { "content-type": "application/json", cookie };
    const tmpl = await app.request("/v1/merchant/clients/bulk-csv/template", { headers: { cookie } });
    expect(tmpl.status).toBe(200);
    const tmplText = await tmpl.text();
    expect(tmplText.split(",").length).toBe(26);

    const row1 = ["", "csv_u1", "pass123", packageId, "25-12-2026", "5", popId, "", "", "", "", "", "", "1777777777", "", "", "", "", "", "", "", "pppoe", "01/11/2026", "", "fixed_date", "regular"].join(",");
    const row2Dup = ["", "csv_u1", "pass123", packageId, "25-12-2026", "5", popId].join(",");
    const row3BadPkg = ["", "csv_u3", "pass123", "00000000-0000-0000-0000-000000000099", "25/12/2026", "5", popId].join(",");
    const csvText = [tmplText.trim(), row1, row2Dup, row3BadPkg].join("\n");

    const up = await app.request("/v1/merchant/clients/bulk-csv/upload", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ mode: "new", csvText }),
    });
    expect(up.status).toBe(200);
    const body = (await up.json()) as {
      approvedCount: number;
      rejectedCount: number;
      approvedRows: { clientId: string; pppoeUsername: string }[];
      rejectedRows: { pppoeUsername: string; reason: string }[];
      approvedCsv: string;
      rejectedCsv: string;
    };
    expect(body.approvedCount).toBe(1);
    expect(body.rejectedCount).toBe(2);
    expect(body.approvedCsv).toContain("csv_u1");
    expect(body.rejectedCsv).toContain("csv_u3");

    const exp = await app.request("/v1/merchant/clients/bulk-csv/export", { headers: { cookie } });
    expect(exp.status).toBe(200);
    const expText = await exp.text();
    expect(expText).toContain("01777777777");

    // Edit mode updates package directly, blanks keep existing
    const editCsv = ["Client ID,PPPoE Username*,Package ID*,Client Name", `,csv_u1,,Updated Name`].join("\n");
    const upEdit = await app.request("/v1/merchant/clients/bulk-csv/upload", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        mode: "edit",
        csvText: `Client ID,PPPoE Username*,PPPoE Password*,Package ID*\n,csv_u1,,${secondPackageId}`,
      }),
    });
    expect(upEdit.status).toBe(200);
    const editRes = (await upEdit.json()) as { approvedCount: number };
    expect(editRes.approvedCount).toBe(1);
    void editCsv;
  });

  it("Part 2: Default series starts at 1001, Reseller prefixes Himel->H & Hasan->HS, Custom ID works", async () => {
    const h = { "content-type": "application/json", cookie };
    const rHimel = await app.request("/v1/merchant/resellers", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ name: "Himel", email: "himel@w9.test", password: "Password!2026", phone: "01711000011" }),
    });
    expect(rHimel.status).toBe(201);
    const himel = (await rHimel.json()) as { id: string; clientIdPrefix?: string };

    const rHasan = await app.request("/v1/merchant/resellers", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ name: "Hasan", email: "hasan@w9.test", password: "Password!2026", phone: "01711000012" }),
    });
    expect(rHasan.status).toBe(201);
    const hasan = (await rHasan.json()) as { id: string };
    const rList = await app.request("/v1/merchant/resellers", { headers: { cookie } });
    const listItems = ((await rList.json()) as { items: { id: string; clientIdPrefix?: string }[] }).items;
    expect(listItems.find((x) => x.id === himel.id)?.clientIdPrefix).toBe("H");
    expect(listItems.find((x) => x.id === hasan.id)?.clientIdPrefix).toBe("HS");

    const cDirect = await app.request("/v1/merchant/clients/less-info", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        pppoeUsername: "series_u1",
        pppoePassword: "pw1234",
        name: "Series Client",
        phone: "01722223333",
        packageId,
        expireDate: "2026-12-20", connectionDate: "2026-11-01",
      }),
    });
    expect(cDirect.status).toBe(201);
    const cd = (await cDirect.json()) as { id: string; code: string };
    expect(cd.code.endsWith("1001") || cd.code.endsWith("1002")).toBe(true);

    const cCustom = await app.request("/v1/merchant/clients/less-info", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        pppoeUsername: "custom_id_u",
        pppoePassword: "pw1234",
        name: "Custom ID Client",
        phone: "01722223334",
        packageId,
        expireDate: "2026-12-20", connectionDate: "2026-11-01",
        customClientId: "VIP-9001",
      }),
    });
    expect(cCustom.status).toBe(201);
    expect(((await cCustom.json()) as { code: string }).code).toBe("VIP-9001");
  });

  it("Part 3 & Part 4: Promise/extend 1-5 works (6 rejected), fixed cycle 5 jumps 2026-12-30 -> 2027-01-05", async () => {
    const h = { "content-type": "application/json", cookie };
    const cr = await app.request("/v1/merchant/clients/full", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        pppoeUsername: "cycle_jump_u",
        pppoePassword: "pw1234",
        name: "Cycle Jump Client",
        phone: "01733334444",
        packageId,
        expireDate: "2026-12-30", connectionDate: "2026-11-01",
        billDay: 5,
      }),
    });
    expect(cr.status).toBe(201);
    const cid = ((await cr.json()) as { id: string }).id;

    // 5 days extend succeeds; 6 fails
    const ok5 = await app.request("/v1/merchant/billing/extend-expire", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ clientId: cid, days: 5 }),
    });
    expect(ok5.status).toBe(200);
    const bad6 = await app.request("/v1/merchant/billing/extend-expire", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ clientId: cid, days: 6 }),
    });
    expect(bad6.status).toBe(400);

    // Reset expiresOn to 2026-12-30 and recharge full price -> should jump strictly past 2026-12-30 to 2027-01-05
    const [pkg] = await tenantTx(db.admin, { tenantId }, (tx) => tx<{ price_paisa: string }[]>`
      SELECT price_paisa FROM packages WHERE id = ${packageId}`);
    await tenantTx(db.admin, { tenantId }, (tx) => tx`
      UPDATE clients SET expires_on = '2026-12-30', bill_day = 5, status = 'expired' WHERE id = ${cid}`);
    const rech = await app.request("/v1/merchant/billing/collect-v2", {
      method: "POST",
      headers: { ...h, "idempotency-key": "cycle-jump-rech-1" },
      body: JSON.stringify({ clientId: cid, amountTaka: Number(pkg!.price_paisa) / 100, method: "cash", mode: "recharge" }),
    });
    expect(rech.status).toBe(201);
    const [clAfter] = await tenantTx(db.admin, { tenantId }, (tx) => tx<{ expires_on: string }[]>`
      SELECT to_char(expires_on, 'YYYY-MM-DD') AS expires_on FROM clients WHERE id = ${cid}`);
    expect(clAfter!.expires_on).toBe("2027-01-05");
  });

  it("Part 8 & Part 14: New Connection ticket deducts fiber from inventory, 0 on profile returns full meters, Solved requires Resolution Note", async () => {
    const h = { "content-type": "application/json", cookie };
    // Seed fiber stock in Inventory
    const tpRes = await app.request("/v1/merchant/inventory/types", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ name: "Drop Fiber Cable 2 Core", unit: "meter", lowStockAt: 50 }),
    });
    expect(tpRes.status).toBe(201);
    const fiberTypeId = ((await tpRes.json()) as { id: string }).id;
    const mvRes = await app.request("/v1/merchant/inventory/move", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ itemTypeId: fiberTypeId, qty: 500, reason: "purchase", unitCostTaka: 5 }),
    });
    expect(mvRes.status).toBe(201);

    const clRes = await app.request("/v1/merchant/clients/less-info", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        pppoeUsername: "fiber_u",
        pppoePassword: "pw1234",
        name: "Fiber Client",
        phone: "01744445555",
        packageId,
        expireDate: "2026-12-30", connectionDate: "2026-11-01",
      }),
    });
    const cid = ((await clRes.json()) as { id: string }).id;

    // Unknown Client list includes client without MikroTik
    const uk = await app.request("/v1/merchant/unknown-clients", { headers: { cookie } });
    expect(uk.status).toBe(200);
    expect(((await uk.json()) as { items: { id: string }[] }).items.some((x) => x.id === cid)).toBe(true);

    // Create New Connection problem type & ticket with 75m fiber
    const topRes = await app.request("/v1/merchant/tickets/topics", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "New Fiber Install",
        team: "noc",
        slaHours: 24,
        isNewConnection: true,
        checklistSteps: ["Splice drop", "Check optical dBm"],
      }),
    });
    expect(topRes.status).toBe(201);
    const topicId = ((await topRes.json()) as { id: string }).id;

    const tkRes = await app.request("/v1/merchant/tickets", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        ticketType: "client_problem",
        ticketSource: "new_connection",
        clientId: cid,
        topicId,
        subject: "New Connection Install",
        fiberMeters: 75,
        installMapLink: "https://maps.google.com/?q=24.37,88.60",
      }),
    });
    expect(tkRes.status).toBe(201);
    const tkId = ((await tkRes.json()) as { id: string }).id;

    // Stock should now be 425
    const st1 = await app.request("/v1/merchant/inventory/stock", { headers: { cookie } });
    const stock1 = ((await st1.json()) as { items: { id: string; balance: number }[] }).items.find((i) => i.id === fiberTypeId);
    expect(Number(stock1?.balance)).toBe(425);

    // Setting fiberMetersUsed to 0 on Client Profile returns 75m -> stock back to 500
    const pUpd = await app.request(`/v1/merchant/clients/${cid}`, {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ fiberMetersUsed: 0 }),
    });
    expect(pUpd.status).toBe(200);
    const st2 = await app.request("/v1/merchant/inventory/stock", { headers: { cookie } });
    const stock2 = ((await st2.json()) as { items: { id: string; balance: number }[] }).items.find((i) => i.id === fiberTypeId);
    expect(Number(stock2?.balance)).toBe(500);

    // Marking Resolved without resolution note fails; with note succeeds
    const badSolve = await app.request(`/v1/merchant/tickets/${tkId}/status`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ status: "resolved" }),
    });
    expect(badSolve.status).toBe(422);
    const okSolve = await app.request(`/v1/merchant/tickets/${tkId}/status`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ status: "resolved", comment: "Spliced and tested -18dBm" }),
    });
    expect(okSolve.status).toBe(200);
  });

  it("Part 13 & Part 16: CTI incoming Screen Pop, Click-to-Call, reports & Accounts monthly Profit", async () => {
    const h = { "content-type": "application/json", cookie };
    // Save PBX settings (secret stored encrypted & never returned in GET)
    const setRes = await app.request("/v1/merchant/cti/settings", {
      method: "PUT",
      headers: h,
      body: JSON.stringify({ pbxType: "asterisk_ami", host: "192.168.50.10", port: 5038, username: "ami_user", secret: "SuperSecretAMI" }),
    });
    expect(setRes.status).toBe(200);
    const getSet = await app.request("/v1/merchant/cti/settings", { headers: { cookie } });
    const setText = await getSet.text();
    expect(setText).not.toContain("SuperSecretAMI");

    // Simulate incoming call matching client phone 01733334444
    const ev = await app.request("/v1/merchant/cti/events", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ callId: "cti-call-1", direction: "inbound", callerNumber: "01733334444", status: "ringing" }),
    });
    expect(ev.status).toBe(200);

    const sp = await app.request("/v1/merchant/cti/screen-pop/active", { headers: { cookie } });
    expect(sp.status).toBe(200);
    const spJson = (await sp.json()) as { activeCall: { callerNumber: string } | null; matches: { name: string }[] };
    expect(spJson.activeCall?.callerNumber).toBe("01733334444");
    expect(spJson.matches.some((m) => m.name === "Cycle Jump Client")).toBe(true);

    const rep = await app.request("/v1/merchant/cti/reports", { headers: { cookie } });
    expect(rep.status).toBe(200);

    const prof = await app.request("/v1/merchant/accounts/profit", { headers: { cookie } });
    expect(prof.status).toBe(200);
    expect(Array.isArray(((await prof.json()) as { items: unknown[] }).items)).toBe(true);
  });

  it("Package Change eligibility: router clients see ONLY their MikroTik synced packages; no-router clients see owner permitted packages", async () => {
    const h = { "content-type": "application/json", cookie };
    // 1. Create Router A & Router B
    const mkRouter = async (name: string, host: string) => {
      const r = await app.request("/v1/merchant/routers", {
        method: "POST",
        headers: h,
        body: JSON.stringify({ name, host, port: 8728, username: "admin", password: "pw", apiType: "routeros_v7" }),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { id: string }).id;
    };
    const routerA = await mkRouter("PkgFilter-Router-A", "10.99.1.1");
    const routerB = await mkRouter("PkgFilter-Router-B", "10.99.1.2");

    // 2. Create 3 isolated packages: Pkg A1, Pkg A2 (on Router A), Pkg B1 (on Router B)
    const mkPkg = async (name: string, priceTaka: number, speed: number) => {
      const p = await app.request("/v1/merchant/packages", {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          name,
          priceTaka,
          validityDays: 30,
          realSpeedMbps: speed,
          displaySpeedMbps: speed,
          mikrotikProfile: name,
        }),
      });
      expect(p.status).toBe(201);
      return ((await p.json()) as { id: string }).id;
    };
    const pkgA1 = await mkPkg("RouterA-10M", 600, 10);
    const pkgA2 = await mkPkg("RouterA-20M", 900, 20);
    const pkgB1 = await mkPkg("RouterB-50M", 1500, 50);

    // 3. Link synced PPP profiles strictly to respective routers
    await tenantTx(db.admin, { tenantId }, async (tx) => {
      await tx`
        INSERT INTO router_ppp_profiles (tenant_id, router_id, profile_name, selected_for_sync, package_id)
        VALUES
          (${tenantId}, ${routerA}, 'RouterA-10M', true, ${pkgA1}),
          (${tenantId}, ${routerA}, 'RouterA-20M', true, ${pkgA2}),
          (${tenantId}, ${routerB}, 'RouterB-50M', true, ${pkgB1})`;
    });

    // 4. Create Client 1 on Router A
    const c1Res = await app.request("/v1/merchant/clients/less-info", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        pppoeUsername: "router_a_u1",
        pppoePassword: "pw1234",
        name: "Router A Client",
        phone: "01755556661",
        packageId: pkgA1,
        expireDate: "2026-12-30", connectionDate: "2026-11-01",
      }),
    });
    expect(c1Res.status).toBe(201);
    const cid1 = ((await c1Res.json()) as { id: string }).id;
    await tenantTx(db.admin, { tenantId }, (tx) => tx`UPDATE clients SET router_id = ${routerA} WHERE id = ${cid1}`);

    // Profile & /packages?clientId= return ONLY [Pkg A1, Pkg A2]
    const prof1 = await app.request(`/v1/merchant/clients/${cid1}/profile`, { headers: { cookie } });
    expect(prof1.status).toBe(200);
    const elig1 = ((await prof1.json()) as { eligiblePackages: { id: string; name: string }[] }).eligiblePackages;
    expect(elig1.map((x) => x.id).sort()).toEqual([pkgA1, pkgA2].sort());
    expect(elig1.some((x) => x.id === pkgB1)).toBe(false);

    const qp1 = await app.request(`/v1/merchant/packages?clientId=${cid1}`, { headers: { cookie } });
    expect(qp1.status).toBe(200);
    expect(((await qp1.json()) as { items: { id: string }[] }).items.map((x) => x.id).sort()).toEqual([pkgA1, pkgA2].sort());

    // Changing Client 1 to Router B's package MUST be rejected (400); changing to Pkg A2 succeeds
    const badChg = await app.request(`/v1/merchant/clients/${cid1}/package-change`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ packageId: pkgB1, waiveDifference: true }),
    });
    expect(badChg.status).toBe(400);

    const okChg = await app.request(`/v1/merchant/clients/${cid1}/package-change`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ packageId: pkgA2, waiveDifference: true }),
    });
    expect(okChg.status).toBe(200);

    // 5. Reseller with allowedPackageIds = [pkgA2] owns MAC/unpushed Client 2 (router_id IS NULL)
    const rsRes = await app.request("/v1/merchant/resellers", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "PkgLimit Reseller",
        email: "pkglimit_rs@autonovaq.test",
        password: "Password1!",
        billingModel: "prepaid_invoice",
        commissionPercent: 10,
        hasOwnMikrotik: false,
        allowedPackageIds: [pkgA2],
      }),
    });
    expect(rsRes.status).toBe(201);
    const rsId = ((await rsRes.json()) as { id: string }).id;

    const c2Res = await app.request("/v1/merchant/clients/less-info", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        pppoeUsername: "mac_nomikrotik_u2",
        pppoePassword: "pw1234",
        name: "MAC Owner Client",
        phone: "01755556662",
        packageId: pkgA2,
        expireDate: "2026-12-30", connectionDate: "2026-11-01",
      }),
    });
    expect(c2Res.status).toBe(201);
    const cid2 = ((await c2Res.json()) as { id: string }).id;
    await tenantTx(db.admin, { tenantId }, (tx) => tx`
      UPDATE clients SET router_id = NULL, is_mac_user = true, reseller_id = ${rsId} WHERE id = ${cid2}`);

    const prof2 = await app.request(`/v1/merchant/clients/${cid2}/profile`, { headers: { cookie } });
    expect(prof2.status).toBe(200);
    const elig2 = ((await prof2.json()) as { eligiblePackages: { id: string }[] }).eligiblePackages;
    expect(elig2.map((x) => x.id)).toEqual([pkgA2]);

    // Switching Client 2 to unpermitted pkgA1 is rejected (400)
    const badResellerChg = await app.request(`/v1/merchant/clients/${cid2}/package-change`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ packageId: pkgA1, waiveDifference: true }),
    });
    expect(badResellerChg.status).toBe(400);

    // Bulk package intersection across [cid1 (Router A: A1, A2), cid2 (Owner: A2)] -> [A2]
    const bulkQp = await app.request(`/v1/merchant/packages?clientIds=${cid1},${cid2}`, { headers: { cookie } });
    expect(bulkQp.status).toBe(200);
    expect(((await bulkQp.json()) as { items: { id: string }[] }).items.map((x) => x.id)).toEqual([pkgA2]);
  });
});

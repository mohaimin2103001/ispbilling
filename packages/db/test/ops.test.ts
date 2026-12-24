import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addExpense, createItemType, expenseMonth, markSmsFailed, monthSummary, moveStock, profitByType, queueSms, sendTemplated,
  stockBalance, stockReport, tenantTx, topUpSmsWallet, walletBalance,
} from "../src/index.js";
import { seedTenant, startTestDb, type TestDb } from "./harness.js";

let db: TestDb;
beforeAll(async () => {
  db = await startTestDb();
}, 180_000);
afterAll(async () => {
  await db?.stop();
});
const ctx = (tenantId: string) => ({ tenantId });

describe("inventory", () => {
  it("allows only two levels of types", async () => {
    const t = await seedTenant(db.admin, "inv-a", 0);
    const fiber = await tenantTx(db.sql, ctx(t.tenantId), (tx) => createItemType(tx, t.tenantId, { name: "Fiber", unit: "meter" }));
    const core2 = await tenantTx(db.sql, ctx(t.tenantId), (tx) => createItemType(tx, t.tenantId, { name: "2-core", unit: "meter", parentId: fiber }));
    await expect(tenantTx(db.sql, ctx(t.tenantId), (tx) => createItemType(tx, t.tenantId, { name: "deep", unit: "meter", parentId: core2 }))).rejects.toThrow(/2 levels/);
    await expect(tenantTx(db.sql, ctx(t.tenantId), (tx) => createItemType(tx, t.tenantId, { name: "Fiber", unit: "meter" }))).rejects.toThrow(); // duplicate top-level
  });

  it("keeps a +/- ledger, refuses negative stock, and flags low stock once", async () => {
    const t = await seedTenant(db.admin, "inv-b", 1);
    const id = await tenantTx(db.sql, ctx(t.tenantId), (tx) => createItemType(tx, t.tenantId, { name: "ONU", unit: "pcs", lowStockAt: 3 }));
    const mv = (m: Parameters<typeof moveStock>[3]) => tenantTx(db.sql, ctx(t.tenantId), (tx) => moveStock(tx, t.tenantId, null, m));
    expect(await mv({ itemTypeId: id, qty: 10, reason: "purchase", unitCostPaisa: 100_000 })).toMatchObject({ balance: 10, lowStock: false });
    expect(await mv({ itemTypeId: id, qty: 6, reason: "issue", clientId: t.clientIds[0]!, note: "AA:BB:CC" })).toMatchObject({ balance: 4, lowStock: false });
    expect(await mv({ itemTypeId: id, qty: 1, reason: "issue" })).toMatchObject({ balance: 3, lowStock: true });
    expect(await mv({ itemTypeId: id, qty: 1, reason: "issue" })).toMatchObject({ balance: 2, lowStock: false }); // alert is not repeated
    await expect(mv({ itemTypeId: id, qty: 5, reason: "issue" })).rejects.toThrow(/insufficient stock/);
    expect(await mv({ itemTypeId: id, qty: 1, reason: "return" })).toMatchObject({ balance: 3 });
    const alerts = await db.admin`SELECT 1 FROM outbox WHERE tenant_id = ${t.tenantId} AND topic = 'notify.telegram'`;
    expect(alerts).toHaveLength(1);
    const report = await tenantTx(db.sql, ctx(t.tenantId), (tx) => stockReport(tx));
    expect(report[0]).toMatchObject({ name: "ONU", low: true });
  });

  it("concurrent issues can never oversell", async () => {
    const t = await seedTenant(db.admin, "inv-c", 0);
    const id = await tenantTx(db.sql, ctx(t.tenantId), (tx) => createItemType(tx, t.tenantId, { name: "Patch cord", unit: "pcs" }));
    await tenantTx(db.sql, ctx(t.tenantId), (tx) => moveStock(tx, t.tenantId, null, { itemTypeId: id, qty: 5, reason: "purchase" }));
    const res = await Promise.allSettled(
      Array.from({ length: 10 }, () => tenantTx(db.sql, ctx(t.tenantId), (tx) => moveStock(tx, t.tenantId, null, { itemTypeId: id, qty: 1, reason: "issue" }))),
    );
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => stockBalance(tx, id))).toBe(0);
  });

  it("the app role cannot rewrite stock history; profit uses average purchase cost", async () => {
    const t = await seedTenant(db.admin, "inv-d", 0);
    const id = await tenantTx(db.sql, ctx(t.tenantId), (tx) => createItemType(tx, t.tenantId, { name: "Router", unit: "pcs" }));
    await tenantTx(db.sql, ctx(t.tenantId), async (tx) => {
      await moveStock(tx, t.tenantId, null, { itemTypeId: id, qty: 10, reason: "purchase", unitCostPaisa: 100_000 });
      await moveStock(tx, t.tenantId, null, { itemTypeId: id, qty: 4, reason: "sell", sellPricePaisa: 150_000 });
    });
    await expect(tenantTx(db.sql, ctx(t.tenantId), (tx) => tx`UPDATE stock_ledger SET qty = 1`)).rejects.toThrow(/permission denied/);
    const p = await tenantTx(db.sql, ctx(t.tenantId), (tx) => profitByType(tx));
    expect(p[0]).toMatchObject({ name: "Router", soldQty: "4.000", revenuePaisa: "600000", costPaisa: "400000", profitPaisa: "200000" });
  });
});

describe("expenses and accounts", () => {
  it("totals reset each month while history stays queryable", async () => {
    const t = await seedTenant(db.admin, "acc-a", 1);
    const [cat] = await db.admin<{ id: string }[]>`INSERT INTO expense_categories (tenant_id, name) VALUES (${t.tenantId}, 'Rent') RETURNING id`;
    const add = (amt: number, on: string) => tenantTx(db.sql, ctx(t.tenantId), (tx) => addExpense(tx, t.tenantId, null, { categoryId: cat!.id, amountPaisa: amt, spentOn: on }));
    await add(500_000, "2026-11-05");
    await add(200_000, "2026-11-20");
    await add(300_000, "2026-12-01");
    await expect(add(0, "2026-12-02")).rejects.toThrow(/positive/);
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => expenseMonth(tx, "2026-11"))).toMatchObject({ totalPaisa: 700_000 });
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => expenseMonth(tx, "2026-12"))).toMatchObject({ totalPaisa: 300_000 });
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => expenseMonth(tx, "2027-01"))).toMatchObject({ totalPaisa: 0 });

    await db.admin`INSERT INTO payments (tenant_id, client_id, amount_paisa, method, received_at) VALUES (${t.tenantId}, ${t.clientIds[0]!}, 1000000, 'cash', '2026-12-03T05:00:00Z')`;
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => monthSummary(tx, "2026-12"))).toMatchObject({
      month: "2026-12", incomePaisa: 1_000_000, expensePaisa: 300_000, netPaisa: 700_000,
      incomeBySource: [{ source: "bills", totalPaisa: 1_000_000 }, { source: "hotspot", totalPaisa: 0 }, { source: "sales", totalPaisa: 0 }, { source: "other", totalPaisa: 0 }],
    });
  });
});

describe("sms wallet", () => {
  // Our own gateway has to be there before anything is sold; nothing is delivered in this file.
  beforeAll(async () => {
    await db.admin`INSERT INTO platform_message_gateways (channel, name, config_enc) VALUES ('sms', 'Test', '\\x00')`;
  });

  it("debits exact segments, treats Bangla as UCS-2, refuses when broke, and refunds failures once", async () => {
    const t = await seedTenant(db.admin, "sms-a", 1);
    const c = t.clientIds[0]!;
    await tenantTx(db.sql, ctx(t.tenantId), (tx) => topUpSmsWallet(tx, t.tenantId, 1_000));
    const send = (body: string) => tenantTx(db.sql, ctx(t.tenantId), (tx) => queueSms(tx, t.tenantId, { to: "01712345678", body, clientId: c }));

    const en = await send("Your bill is due");
    expect(en).toMatchObject({ encoding: "GSM-7", segments: 1, costPaisa: 40, balancePaisa: 960 });
    const bn = await send("আপনার বিল বাকি আছে");
    expect(bn).toMatchObject({ encoding: "UCS-2", segments: 1, costPaisa: 40 });
    const long = await send("ক".repeat(140)); // 140 UCS-2 chars = 3 segments
    expect(long).toMatchObject({ segments: 3, costPaisa: 120 });

    await expect(send("x".repeat(160 * 20))).rejects.toThrow(/insufficient/); // 21 segments * 40 > balance
    await expect(tenantTx(db.sql, ctx(t.tenantId), (tx) => queueSms(tx, t.tenantId, { to: "12345", body: "hi" }))).rejects.toThrow(/invalid/);

    const before = (await tenantTx(db.sql, ctx(t.tenantId), (tx) => walletBalance(tx))).balancePaisa;
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => markSmsFailed(tx, t.tenantId, en.id))).toBe(true);
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => markSmsFailed(tx, t.tenantId, en.id))).toBe(false); // refunded once only
    expect((await tenantTx(db.sql, ctx(t.tenantId), (tx) => walletBalance(tx))).balancePaisa).toBe(before + 40);

    // wallet txns reconcile exactly to the balance
    const [sum] = await db.admin`SELECT SUM(delta_paisa) s FROM sms_wallet_txns WHERE tenant_id = ${t.tenantId}`;
    expect(Number(sum!.s)).toBe(before + 40);
  });

  it("concurrent sends can never overdraw the wallet", async () => {
    const t = await seedTenant(db.admin, "sms-b", 1);
    await tenantTx(db.sql, ctx(t.tenantId), (tx) => topUpSmsWallet(tx, t.tenantId, 200)); // exactly 5 messages
    const res = await Promise.allSettled(
      Array.from({ length: 12 }, () => tenantTx(db.sql, ctx(t.tenantId), (tx) => queueSms(tx, t.tenantId, { to: "01712345678", body: "hello" }))),
    );
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    expect((await tenantTx(db.sql, ctx(t.tenantId), (tx) => walletBalance(tx))).balancePaisa).toBe(0);
  });

  it("renders Bangla templates and alerts once on low balance", async () => {
    const t = await seedTenant(db.admin, "sms-c", 1);
    await db.admin`UPDATE clients SET name = 'রহিম' WHERE id = ${t.clientIds[0]!}`;
    await tenantTx(db.sql, ctx(t.tenantId), (tx) => topUpSmsWallet(tx, t.tenantId, 20_000));
    await db.admin`UPDATE sms_wallets SET low_balance_paisa = 19_990 WHERE tenant_id = ${t.tenantId}`;
    const r = await tenantTx(db.sql, ctx(t.tenantId), (tx) => sendTemplated(tx, t.tenantId, "bill_reminder", t.clientIds[0]!, { due: 800, expiry: "2027-01-10" }));
    expect(r.lowBalance).toBe(true);
    const [m] = await db.admin`SELECT body FROM sms_messages WHERE id = ${r.id}`;
    expect(m!.body).toContain("রহিম");
    expect(m!.body).toContain("800");
    expect(m!.body).not.toContain("{");
  });
});

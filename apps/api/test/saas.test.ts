import { generateKey } from "@isp/crypto";
import { createPlatformAdmin, migrate } from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedTenant, startTestDb, type TestDb } from "../../../packages/db/test/harness.js";
import { createApp } from "../src/app.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
const mails: { to: string; text: string }[] = [];
const PW = "Str0ng-Test-Pass!";
const jar: Record<string, string> = {};

beforeAll(async () => {
  db = await startTestDb();
  await createPlatformAdmin(db.admin, { email: "boss@platform.test", name: "Boss", role: "owner", password: PW });
  await createPlatformAdmin(db.admin, { email: "bill@platform.test", name: "Bill", role: "billing", password: PW });
  await createPlatformAdmin(db.admin, { email: "help@platform.test", name: "Help", role: "support", password: PW });
  app = createApp({
    sql: db.sql, platformSql: db.platformSql, kek: generateKey(), webOrigin: "http://localhost:3000", secureCookies: false, trustProxy: "proxy",
    mailer: { send: async (m) => void mails.push(m) },
  });
  for (const who of ["boss", "bill", "help"]) {
    const r = await req("POST", "/v1/platform/login", { body: { email: `${who}@platform.test`, password: PW } });
    expect(r.status).toBe(200);
    jar[who] = r.cookie;
  }
});
afterAll(() => db.stop());

async function req(method: string, path: string, o: { body?: unknown; as?: string; token?: string; cookie?: string; ip?: string } = {}) {
  const res = await app.request(path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(o.ip ? { "x-forwarded-for": o.ip } : {}),
      ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      ...(o.as ? { cookie: jar[o.as]! } : o.cookie ? { cookie: o.cookie } : {}),
    },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0]!, setCookie: res.headers.get("set-cookie") ?? "" };
}

let n = 0;
/** A merchant who signed up on the public page. */
async function signUp(over: Record<string, unknown> = {}) {
  n++;
  const body = { companyName: `Net ${n}`, ownerName: "Owner", email: `owner${n}@net.test`, phone: `017120000${String(n).padStart(2, "0")}`, password: PW, acceptTerms: true, ...over };
  const r = await req("POST", "/v1/public/signup", { body, ip: `103.10.0.${n}` });
  const [t] = r.json?.slug ? await db.admin<{ id: string }[]>`SELECT id FROM tenants WHERE slug = ${r.json.slug}` : [];
  return { ...r, body, token: r.json?.token as string, tenantId: t?.id as string };
}
const pkg = async (tenantId: string) =>
  (await db.admin<{ id: string }[]>`
    INSERT INTO packages (tenant_id, name, price_paisa, real_speed_mbps, display_speed_mbps, mikrotik_profile)
    VALUES (${tenantId}, 'p', 80000, 10, 10, 'p10') RETURNING id`)[0]!.id;
const addClient = (tenantId: string, packageId: string, i: number | string) => db.admin`
  INSERT INTO clients (tenant_id, code, name, phone, pppoe_username, package_id, bill_day)
  VALUES (${tenantId}, ${`C${i}`}, 'c', '+8801700000000', ${`${tenantId.slice(-6)}-${i}`}, ${packageId}, 1)`;

describe("public sign-up", () => {
  it("creates a merchant on a 30-day trial and signs them in", async () => {
    const m = await signUp({ companyName: "Rajshahi Net & Co." });
    expect(m.status, m.text).toBe(201);
    expect(m.json.slug).toBe("rajshahi-net-co");
    const me = await req("GET", "/v1/auth/me", { token: m.token });
    expect(me.json).toMatchObject({ role: "merchant", clientLimit: 500, plan: { code: "business", state: "trial" }, support: null });
    expect(new Date(me.json.plan.endsAt).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    // A brand-new account can use the main screens straight away.
    for (const p of ["/clients", "/packages", "/billing/dashboard", "/olts", "/profile", "/subscription", "/announcements", "/settings/account-plan"]) {
      const r = await req("GET", `/v1/merchant${p}`, { token: m.token });
      expect(r.status, `${p}: ${r.text}`).toBe(200);
    }
  });

  it("refuses duplicates, bad input, bots, and closed sign-up", async () => {
    const m = await signUp();
    expect((await signUp({ email: m.body.email })).json.code).toBe("email_taken");
    expect((await signUp({ phone: m.body.phone })).json.code).toBe("phone_taken");
    expect((await signUp({ slug: m.json.slug })).json.code).toBe("slug_taken");
    expect((await signUp({ slug: "admin" })).json.code).toBe("slug_invalid");
    expect((await signUp({ phone: "12345" })).json.code).toBe("phone_invalid");
    expect((await signUp({ acceptTerms: false })).status).toBe(400);
    await db.admin`UPDATE platform_settings SET signup_open = false`;
    expect((await signUp()).status).toBe(403);
    await db.admin`UPDATE platform_settings SET signup_open = true`;
  });
});

describe("plans", () => {
  it("are enforced by the database, also when two people add at the same moment", async () => {
    const { tenantId, packageId } = await seedTenant(db.admin, "limit-a", 1);
    await db.admin`UPDATE tenants SET client_limit_override = 3 WHERE id = ${tenantId}`;
    const r = await Promise.allSettled([1, 2, 3, 4, 5].map((i) => addClient(tenantId, packageId, `x${i}`)));
    expect(r.filter((x) => x.status === "fulfilled").length).toBe(2);
    const failed = r.find((x) => x.status === "rejected") as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ code: "PT402", message: "plan_limit:clients:3" });
    // Restoring from the trash counts too, editing does not.
    await db.admin`UPDATE clients SET deleted_at = now() WHERE tenant_id = ${tenantId} AND code = 'C-1'`;
    await addClient(tenantId, packageId, "y");
    await expect(db.admin`UPDATE clients SET deleted_at = NULL WHERE tenant_id = ${tenantId} AND code = 'C-1'`).rejects.toMatchObject({ code: "PT402" });
    await db.admin`UPDATE clients SET name = 'renamed' WHERE tenant_id = ${tenantId}`;
  });

  it("fall back to Free when a trial ends, and explain it to the merchant", async () => {
    const m = await signUp();
    await db.admin`UPDATE tenants SET trial_ends_at = now() - interval '1 minute' WHERE id = ${m.tenantId}`;
    const me = await req("GET", "/v1/auth/me", { token: m.token });
    expect(me.json.plan).toMatchObject({ code: "free", state: "trial_ended" });
    expect(me.json.clientLimit).toBe(50);
    const olts = await req("GET", "/v1/merchant/olts", { token: m.token });
    expect(olts.status).toBe(402);
    expect(olts.json).toMatchObject({ code: "plan_feature", feature: "olt" });
    expect((await req("GET", "/v1/merchant/clients", { token: m.token })).status).toBe(200);
    expect((await req("GET", "/v1/merchant/subscription", { token: m.token })).status).toBe(200);
    // Second branch: over the Free limit, reported with a code the screen understands.
    const br = await req("POST", "/v1/merchant/hierarchy/branches", { token: m.token, body: { name: "Second", address: "Dhaka" } });
    expect(br.status, br.text).toBe(402);
    expect(br.json).toMatchObject({ code: "plan_limit", resource: "branches", limit: 1 });
  });

  it("give a paid plan 7 days of grace, then Free", async () => {
    const { tenantId } = await seedTenant(db.admin, "grace-a", 0);
    const state = async (ago: string) => {
      await db.admin`UPDATE tenants SET plan_expires_at = now() - ${ago}::interval WHERE id = ${tenantId}`;
      return (await db.admin`SELECT state, plan_code FROM tenant_entitlements(${tenantId})`)[0];
    };
    expect(await state("-1 day")).toMatchObject({ state: "active", plan_code: "business" });
    expect(await state("6 days")).toMatchObject({ state: "grace", plan_code: "business" });
    expect(await state("8 days")).toMatchObject({ state: "expired", plan_code: "free" });
  });

  it("switch on only after we confirm the money, and only once", async () => {
    const m = await signUp();
    const pay = { kind: "plan", planCode: "growth", cycle: "monthly", method: "bkash", trxId: "abc12345", senderNumber: "01712000099" };
    const sent = await req("POST", "/v1/merchant/subscription/payments", { token: m.token, body: pay });
    expect(sent.status, sent.text).toBe(201);
    expect(sent.json).toMatchObject({ amountPaisa: 150_000, status: "pending" });
    expect((await req("GET", "/v1/auth/me", { token: m.token })).json.plan.code).toBe("business");
    // The same bKash transaction cannot pay twice, not even for someone else.
    const other = await signUp();
    expect((await req("POST", "/v1/merchant/subscription/payments", { token: other.token, body: { ...pay, trxId: "ABC12345" } })).json.code).toBe("trx_used");

    expect((await req("POST", `/v1/platform/payments/${sent.json.id}/approve`, { as: "help", body: {} })).status).toBe(403);
    const both = await Promise.all([1, 2].map(() => req("POST", `/v1/platform/payments/${sent.json.id}/approve`, { as: "bill", body: {} })));
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    const me = await req("GET", "/v1/auth/me", { token: m.token });
    expect(me.json.plan).toMatchObject({ code: "growth", state: "active" });
    const days = (new Date(me.json.plan.endsAt).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(27);
    expect(days).toBeLessThan(32);
    expect((await req("GET", "/v1/merchant/gis/nodes", { token: m.token })).status).toBe(402);
  });

  it("never let a merchant mark their own payment as paid or switch on a paid service", async () => {
    const m = await signUp();
    const t = await req("POST", "/v1/merchant/settings/extra-services/white_label/toggle", { token: m.token, body: { active: true } });
    expect(t.json.code).toBe("payment_needed");
    await expect(
      db.sql.begin(async (tx) => {
        await tx`SELECT set_config('app.tenant_id', ${m.tenantId}, true)`;
        await tx`INSERT INTO platform_payments (tenant_id, amount_paisa, description, status) VALUES (${m.tenantId}, 100, 'x', 'paid')`;
      }),
    ).rejects.toThrow(/row-level security/);
    await expect(
      db.sql.begin(async (tx) => {
        await tx`SELECT set_config('app.tenant_id', ${m.tenantId}, true)`;
        await tx`UPDATE tenants SET plan_code = 'enterprise' WHERE id = ${m.tenantId}`;
      }),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("super admin", () => {
  it("is closed to merchants and to people without a session", async () => {
    const m = await signUp();
    for (const p of ["/overview", "/merchants", "/audit", "/settings", "/team"]) {
      expect((await req("GET", `/v1/platform${p}`)).status).toBe(401);
      expect((await req("GET", `/v1/platform${p}`, { token: m.token })).status).toBe(401);
    }
    const login = await req("POST", "/v1/platform/login", { body: { email: "boss@platform.test", password: PW } });
    expect(login.setCookie).toMatch(/HttpOnly/i);
    expect(login.setCookie).toMatch(/SameSite=Strict/i);
    expect(login.setCookie).toMatch(/Path=\/v1\/platform/);
  });

  it("sees every merchant, their people and their customers", async () => {
    const a = await seedTenant(db.admin, "watch-a", 3);
    const o = await req("GET", "/v1/platform/overview", { as: "help" });
    expect(o.status, o.text).toBe(200);
    expect(o.json.merchants.total).toBeGreaterThan(2);
    expect(o.json.growth).toHaveLength(30);
    const list = await req("GET", "/v1/platform/merchants?q=watch-a", { as: "help" });
    for (const by of ["merchant", "state", "plan", "clients", "ends", "active", "joined", "nope"]) {
      const r = await req("GET", `/v1/platform/merchants?pageSize=500&by=${by}&dir=desc`, { as: "help" });
      expect(r.status, by).toBe(200);
      expect(r.json.pageSize).toBe(500);
    }
    for (const path of [`merchants/${a.tenantId}/clients`, "payments"]) {
      for (const by of ["name", "pppoe", "package", "reseller", "status", "expires", "due", "merchant", "what", "amount", "trx", "time"]) {
        const r = await req("GET", `/v1/platform/${path}?pageSize=200&by=${by}&dir=desc`, { as: "help" });
        expect(r.status, ` ${by}`).toBe(200);
      }
    }
    expect(list.json).toMatchObject({ total: 1, items: [{ id: a.tenantId, clients: 3, state: "active" }] });
    for (const p of ["", "/users", "/clients", "/logins"]) {
      const r = await req("GET", `/v1/platform/merchants/${a.tenantId}${p}`, { as: "help" });
      expect(r.status, r.text).toBe(200);
      expect(r.text).not.toMatch(/password|token_hash|scrypt/);
    }
    const s = await req("GET", "/v1/platform/search?q=watch-a-user2", { as: "help" });
    expect(s.json.clients).toHaveLength(1);
    for (const p of ["/activity", "/payments?status=all", "/plans", "/announcements", "/tickets?status=all", "/audit", "/settings"]) {
      const r = await req("GET", `/v1/platform${p}`, { as: "help" });
      expect(r.status, `${p} ${r.text}`).toBe(200);
    }
  });

  it("cannot read passwords or keys, even straight from the database", async () => {
    for (const q of ["SELECT password_hash FROM users", "SELECT token_hash FROM sessions", "SELECT * FROM client_secrets", "SELECT * FROM tenant_keys", "SELECT * FROM webhook_secrets", "SELECT nid_enc FROM merchant_profiles"]) {
      await expect(db.platformSql.unsafe(q), q).rejects.toThrow(/permission denied/);
    }
    for (const q of ["UPDATE platform_audit_log SET action = 'x'", "DELETE FROM platform_audit_log", "DELETE FROM clients", "UPDATE payments SET amount_paisa = 1"]) {
      await expect(db.platformSql.unsafe(q), q).rejects.toThrow(/permission denied/);
    }
    for (const q of ["SELECT * FROM platform_admins", "SELECT * FROM platform_audit_log", "SELECT * FROM password_reset_tokens", "UPDATE plans SET client_limit = 1"]) {
      await expect(db.sql.unsafe(q), q).rejects.toThrow(/permission denied/);
    }
  });

  it("creates a merchant with a one-time password link", async () => {
    const made = await req("POST", "/v1/platform/merchants", { as: "boss", body: { companyName: "Made Net", slug: "made-net", ownerName: "Mo", email: "mo@made.test", planCode: "growth" } });
    expect(made.status, made.text).toBe(201);
    const token = new URL(made.json.setPasswordUrl).searchParams.get("token")!;
    expect((await req("POST", "/v1/public/reset-password", { body: { token, password: "Another-Pass-1" } })).status).toBe(200);
    expect((await req("POST", "/v1/public/reset-password", { body: { token, password: "Another-Pass-2" } })).json.code).toBe("link_invalid");
    expect((await req("POST", "/v1/auth/login", { body: { email: "mo@made.test", password: "Another-Pass-1" } })).status).toBe(200);
    expect((await req("POST", "/v1/platform/merchants", { as: "bill", body: {} })).status).toBe(403);
  });

  it("suspends and reactivates; the merchant is signed out and told why", async () => {
    const m = await signUp();
    expect((await req("POST", `/v1/platform/merchants/${m.tenantId}/suspend`, { as: "boss", body: { reason: "Unpaid" } })).status).toBe(200);
    expect((await req("GET", "/v1/auth/me", { token: m.token })).status).toBe(401);
    const login = (password: string) => req("POST", "/v1/auth/login", { body: { email: m.body.email, password } });
    expect((await login("wrong-password")).status).toBe(401);
    expect((await login(PW)).json.code).toBe("suspended");
    expect((await req("POST", `/v1/platform/merchants/${m.tenantId}/reactivate`, { as: "boss" })).status).toBe(200);
    expect((await login(PW)).status).toBe(200);
  });

  it("changes plan, limits and single modules, with a record in both logs", async () => {
    const m = await signUp();
    const url = `/v1/platform/merchants/${m.tenantId}/subscription`;
    const r = await req("PATCH", url, { as: "boss", body: { planCode: "growth", status: "active", endsAt: null, clientLimitOverride: 700, featureOverrides: { gis_map: true, olt: false } } });
    expect(r.status, r.text).toBe(200);
    const me = await req("GET", "/v1/auth/me", { token: m.token });
    expect(me.json.clientLimit).toBe(700);
    expect(me.json.plan.features).toContain("gis_map");
    expect(me.json.plan.features).not.toContain("olt");
    expect((await req("PATCH", url, { as: "bill", body: { featureOverrides: {} } })).status).toBe(403);
    expect((await req("PATCH", url, { as: "boss", body: { planCode: "nope" } })).status).toBe(400);
    const audit = await req("GET", `/v1/platform/audit?merchant=${m.tenantId}`, { as: "boss" });
    expect(audit.json.items[0]).toMatchObject({ action: "merchant.subscription_changed", adminName: "Boss" });
    const act = await db.admin`SELECT 1 FROM activity_log WHERE tenant_id = ${m.tenantId} AND action = 'subscription.changed_by_platform'`;
    expect(act).toHaveLength(1);
    const verify = await req("GET", "/v1/merchant/activity/verify", { token: m.token });
    expect(verify.status).toBe(200);
    expect(JSON.stringify(verify.json)).toMatch(/true/);
  });

  it("support sign-in only looks, unless an owner gives a reason", async () => {
    const m = await signUp();
    const url = `/v1/platform/merchants/${m.tenantId}/support-login`;
    const ro = await req("POST", url, { as: "help", body: { reason: "Ticket 12" } });
    expect(ro.status, ro.text).toBe(200);
    const cookie = ro.cookie;
    expect((await req("GET", "/v1/auth/me", { cookie })).json.support).toEqual({ readOnly: true });
    expect((await req("PATCH", "/v1/merchant/profile/personal", { cookie, body: { personalName: "Hacked" } })).json.code).toBe("read_only");
    expect((await req("POST", "/v1/auth/logout", { cookie })).status).toBe(200);
    expect((await req("POST", url, { as: "help", body: { readOnly: false, reason: "please" } })).status).toBe(403);
    const full = await req("POST", url, { as: "boss", body: { readOnly: false, reason: "Asked by phone" } });
    expect((await req("PATCH", "/v1/merchant/profile/personal", { cookie: full.cookie, body: { personalName: "Fixed" } })).status).toBe(200);
    expect((await req("POST", "/v1/merchant/profile/change-password", { cookie: full.cookie, body: {} })).json.code).toBe("support_session");
    expect(await db.admin`SELECT 1 FROM activity_log WHERE tenant_id = ${m.tenantId} AND action = 'support.signed_in'`).toHaveLength(2);
  });

  it("tops up SMS balance, unlocks people and makes reset links", async () => {
    const m = await signUp();
    const top = await req("POST", `/v1/platform/merchants/${m.tenantId}/sms-topup`, { as: "bill", body: { amountTaka: 500, note: "Paid cash" } });
    expect(top.json.balancePaisa, top.text).toBe(50_000);
    const [u] = await db.admin<{ id: string }[]>`UPDATE users SET hard_locked = true WHERE tenant_id = ${m.tenantId} RETURNING id`;
    const login = () => req("POST", "/v1/auth/login", { body: { email: m.body.email, password: PW } });
    expect((await login()).status).toBe(423);
    expect((await req("POST", `/v1/platform/users/${u!.id}/unlock`, { as: "help" })).status).toBe(200);
    expect((await login()).status).toBe(200);
    const link = await req("POST", `/v1/platform/users/${u!.id}/reset-link`, { as: "help" });
    expect(link.json.url).toContain("/reset-password/?token=");
    expect((await req("POST", `/v1/platform/users/${u!.id}/active`, { as: "boss", body: { active: false } })).status).toBe(200);
    expect((await req("GET", "/v1/auth/me", { token: m.token })).status).toBe(401);
  });

  it("answers support requests and shows announcements to the right plans", async () => {
    const m = await signUp();
    const t = await req("POST", "/v1/merchant/platform-support", { token: m.token, body: { subject: "Router help", body: "It does not connect" } });
    expect(t.status, t.text).toBe(201);
    expect((await req("POST", `/v1/platform/tickets/${t.json.id}/reply`, { as: "help", body: { body: "Check port 8728" } })).status).toBe(200);
    const mine = await req("GET", "/v1/merchant/platform-support", { token: m.token });
    expect(mine.json.items[0]).toMatchObject({ status: "answered", messages: [{ fromPlatform: false }, { fromPlatform: true, authorName: "Help" }] });
    const other = await signUp();
    expect((await req("GET", "/v1/merchant/platform-support", { token: other.token })).json.items).toEqual([]);
    expect((await req("POST", `/v1/merchant/platform-support/${t.json.id}/reply`, { token: other.token, body: { body: "x" } })).status).toBe(404);

    const ann = (planCodes: string[] | null, titleEn: string) => req("POST", "/v1/platform/announcements", { as: "boss", body: { titleEn, titleBn: "নোটিশ", planCodes } });
    await ann(["free"], "Only free");
    expect((await ann(null, "Everyone")).status).toBe(201);
    const seen = await req("GET", "/v1/merchant/announcements", { token: m.token });
    expect(seen.json.items.map((x: any) => x.titleEn)).toEqual(["Everyone"]);
  });

  it("locks after 5 wrong passwords and keeps at least one owner", async () => {
    await createPlatformAdmin(db.admin, { email: "lock@platform.test", name: "Lock", role: "support", password: PW });
    const login = (password: string) => req("POST", "/v1/platform/login", { body: { email: "lock@platform.test", password } });
    for (let i = 0; i < 5; i++) expect((await login("nope")).status).toBe(401);
    expect((await login(PW)).status).toBe(423);

    const made = await req("POST", "/v1/platform/team", { as: "boss", body: { email: "two@platform.test", name: "Two", role: "owner", password: PW } });
    expect(made.status, made.text).toBe(201);
    const two = await req("POST", "/v1/platform/login", { body: { email: "two@platform.test", password: PW } });
    // A password chosen by someone else must be replaced first.
    expect((await req("GET", "/v1/platform/overview", { cookie: two.cookie })).json.code).toBe("must_change_password");
    expect((await req("POST", "/v1/platform/password", { cookie: two.cookie, body: { current: PW, next: "My-Own-Pass-99" } })).status).toBe(200);
    const [boss] = await db.admin<{ id: string }[]>`SELECT id FROM platform_admins WHERE email = 'boss@platform.test'`;
    expect((await req("PATCH", `/v1/platform/team/${boss!.id}`, { as: "boss", body: { active: false } })).json.code).toBe("own_account");
    expect((await req("PATCH", `/v1/platform/team/${made.json.id}`, { as: "boss", body: { role: "support" } })).status).toBe(200);
  });
});

describe("password reset by email", () => {
  it("gives the same answer for unknown emails and signs out old sessions", async () => {
    const m = await signUp();
    const a = await req("POST", "/v1/public/forgot-password", { body: { email: m.body.email } });
    const b = await req("POST", "/v1/public/forgot-password", { body: { email: "nobody@net.test" } });
    expect(a.text).toBe(b.text);
    await expect.poll(() => mails.filter((x) => x.to === m.body.email).length).toBe(1);
    const token = /token=(\S+)/.exec(mails.at(-1)!.text)![1]!;
    expect((await req("POST", "/v1/public/reset-password", { body: { token, password: "Brand-New-Pass-1" } })).status).toBe(200);
    expect((await req("GET", "/v1/auth/me", { token: m.token })).status).toBe(401);
  });
});

it("old super admin key endpoints are gone, and migrations can run again safely", async () => {
  const r = await app.request("/v1/auth/super/notifications", { headers: { "x-super-admin-key": "dev-super-admin-key" } });
  expect(r.status).toBe(404);
  const o = db.admin.options;
  await migrate(`postgres://postgres:pw@localhost:${o.port[0]}/isp`);
});

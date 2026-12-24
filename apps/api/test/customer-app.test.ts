import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { generateKey } from "@isp/crypto";
import { seedDemoMerchant, type DemoSeedResult } from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";
import { createApp } from "../src/app.js";
import { createTunnelGateway, sessionLabel, tunnelOpenUrl } from "../src/lib/tunnel-gateway.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let gateway: ReturnType<typeof createTunnelGateway>;
let seed: DemoSeedResult;
let staffCookie = "";
let api: ReturnType<typeof serve>;
let base = "";
let router: Server;
let routerPort = 0;
const seen: { url: string; headers: Record<string, unknown>; body: string }[] = [];

beforeAll(async () => {
  process.env.TUNNEL_PUBLIC_URL = "http://{session}.localhost:8788";
  db = await startTestDb();
  const kek = generateKey();
  seed = await seedDemoMerchant(db.admin, kek, { slug: "app-test", email: "owner@app.test", password: "Password!2026" });
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  gateway = createTunnelGateway({ sql: db.sql });
  api = serve({ fetch: app.fetch, port: 0 });
  await new Promise((r) => setTimeout(r, 200));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const login = await app.request("/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "owner@app.test", password: "Password!2026" }) });
  staffCookie = login.headers.get("set-cookie")!.split(";")[0]!;

  // A home router: absolute links, redirect to its own IP, two cookies, a login form.
  router = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ url: req.url!, headers: req.headers, body });
      if (req.url === "/") return res.writeHead(302, { location: "http://192.168.0.1/login.htm" }).end();
      if (req.url === "/login.htm") {
        res.writeHead(200, { "content-type": "text/html", "set-cookie": ["A=1; Path=/; Domain=192.168.0.1", "B=2; Path=/"] });
        return res.end('<script src="http://192.168.0.1/js/app.js"></script><form action="/cgi/login">');
      }
      res.writeHead(200, { "content-type": "text/plain" }).end(`${req.method} ${req.url} ${body}`);
    });
  }).listen(0);
  routerPort = (router.address() as AddressInfo).port;
});
afterAll(async () => {
  router?.close();
  api?.close();
  await db?.stop();
});

const call = async (method: string, path: string, token?: string, body?: unknown, extra: Record<string, string> = {}) => {
  const r = await app.request(`/v1/customer${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: (await r.json()) as any };
};
const login = (identifier: string, password = "pass1234", isp = "app-test") => call("POST", "/login", undefined, { isp, identifier, password });
const tokenFor = async (id: string, pw?: string) => (await login(id, pw)).body.token as string;

describe("customer sign-in", () => {
  it("accepts PPPoE username, client code or mobile, and refuses everything else the same way", async () => {
    for (const id of ["user_active", "USER_ACTIVE", "C-00001", "01711000001"]) expect((await login(id)).status).toBe(200);
    const wrong = await login("user_active", "nope");
    const nobody = await login("ghost", "nope");
    expect([wrong.status, nobody.status]).toEqual([401, 401]);
    expect(wrong.body).toEqual(nobody.body);
    expect((await login("user_active", "pass1234", "other-isp")).status).toBe(404);
    expect((await call("GET", "/me/summary")).status).toBe(401);
    expect((await call("GET", "/me/summary", "garbage")).status).toBe(401);
  });

  it("locks a connection after 5 wrong passwords, even for the right one", async () => {
    for (let i = 0; i < 5; i++) expect((await login("user_free", `bad${i}`)).status).toBe(401);
    expect((await login("user_free")).status).toBe(423);
  });

  it("joins connections on a shared number only when the same password opens them", async () => {
    await db.admin`UPDATE clients SET phone = '+8801711999999' WHERE pppoe_username IN ('user_vip', 'user_due')`;
    const both = await login("user_vip");
    expect(both.body.connections).toHaveLength(2);
    const t = both.body.token;
    const due = both.body.connections.find((x: any) => x.pppoeUsername === "user_due").id;
    expect((await call("POST", "/me/password", t, { currentPassword: "pass1234", newPassword: "changed-pass-1" }, { "x-connection-id": due })).status).toBe(200);
    expect((await login("user_vip")).body.connections).toHaveLength(1);
    expect((await login("user_due", "pass1234")).status).toBe(401);
    expect((await login("user_due", "changed-pass-1")).status).toBe(200);
  });
});

describe("customer data", () => {
  it("shows Payable = (Bill − Discount) + VAT − Advance and never a balance", async () => {
    await db.admin`UPDATE clients SET advance_paisa = 12000 WHERE id = ${seed.clientIds["active"]!}`;
    const t = await tokenFor("user_active");
    const s = (await call("GET", "/me/summary", t)).body;
    expect([s.billPaisa, s.advancePaisa, s.payablePaisa, s.duePaisa]).toEqual([50000, 12000, 38000, 0]);
    expect(JSON.stringify(s).toLowerCase()).not.toContain("balance");
    expect(s.online).toBeNull(); // the ISP router was never polled: unknown, not offline

    await db.admin`INSERT INTO merchant_profiles (tenant_id, vat_enabled, vat_percent) VALUES (${seed.tenantId}, true, 5)
                   ON CONFLICT (tenant_id) DO UPDATE SET vat_enabled = true, vat_percent = 5`;
    await db.admin`UPDATE clients SET discount_paisa = 10000 WHERE id = ${seed.clientIds["active"]!}`;
    const v = (await call("GET", "/me/summary", t)).body;
    expect([v.discountPaisa, v.vatPaisa, v.payablePaisa]).toEqual([10000, 2000, 30000]);
  });

  it("never lets one customer read another customer's connection, ticket or session", async () => {
    const a = await tokenFor("user_active");
    const b = await tokenFor("user_expired");
    expect((await call("GET", "/me/summary", a, undefined, { "x-connection-id": seed.clientIds["expired"]! })).status).toBe(404);
    const topic = (await call("GET", "/me/tickets", a)).body.topics[0].id;
    const id = (await call("POST", "/me/tickets", a, { topicId: topic, body: "Net is slow at night" })).body.id;
    await db.admin`INSERT INTO ticket_messages (tenant_id, ticket_id, kind, body) VALUES (${seed.tenantId}, ${id}, 'internal', 'SECRET staff note')`;
    const own = await call("GET", `/me/tickets/${id}`, a);
    expect(own.body.messages).toHaveLength(1);
    expect(JSON.stringify(own.body)).not.toContain("SECRET");
    expect((await call("GET", `/me/tickets/${id}`, b)).status).toBe(404);
    expect((await call("POST", `/me/tickets/${id}/close`, b, { comment: "x" })).status).toBe(404);
    expect((await call("POST", `/me/tickets/${id}/close`, a, { comment: "Fixed" })).status).toBe(200);
    expect((await call("POST", `/me/tickets/${id}/reply`, a, { body: "again" })).status).toBe(409);
  });

  it("asks for a package once, and signs out for real", async () => {
    const t = await tokenFor("user_active");
    const list = (await call("GET", "/me/packages", t)).body.items;
    const other = list.find((p: any) => p.id !== seed.packageIds[0]);
    expect((await call("POST", "/me/packages/request", t, { packageId: other.id })).status).toBe(201);
    expect((await call("POST", "/me/packages/request", t, { packageId: other.id })).status).toBe(409);
    expect((await call("POST", "/me/logout", t)).status).toBe(200);
    expect((await call("GET", "/me/summary", t)).status).toBe(401);
  });

  it("resets the password with a single-use SMS code", async () => {
    const ask = () => call("POST", "/password/otp", undefined, { isp: "app-test", identifier: "user_expired" });
    await db.admin`INSERT INTO sms_wallets (tenant_id, balance_paisa) VALUES (${seed.tenantId}, 0) ON CONFLICT (tenant_id) DO UPDATE SET balance_paisa = 0`;
    expect((await ask()).status).toBe(503); // no SMS credit: say so, never pretend it was sent
    await db.admin`UPDATE sms_wallets SET balance_paisa = 100000 WHERE tenant_id = ${seed.tenantId}`;
    expect((await ask()).status).toBe(200);
    expect((await ask()).status).toBe(429);
    const old = await tokenFor("user_expired");
    const [m] = await db.admin<{ body: string }[]>`SELECT body FROM sms_messages ORDER BY created_at DESC LIMIT 1`;
    const code = m!.body.match(/\d{6}/)![0];
    const reset = (c: string) => call("POST", "/password/reset", undefined, { isp: "app-test", identifier: "user_expired", code: c, newPassword: "brand-new-9" });
    expect((await reset(code === "000000" ? "111111" : "000000")).status).toBe(400);
    expect((await reset(code)).status).toBe(200);
    expect((await reset(code)).status).toBe(400);
    expect((await call("GET", "/me/summary", old)).status).toBe(401);
    expect((await login("user_expired", "brand-new-9")).status).toBe(200);
  });
});

describe("customer payments", () => {
  it("tells the customer when a payment would only go to Advance, exactly as billing will treat it", async () => {
    const id = seed.clientIds["active"]!;
    const [was] = await db.admin`SELECT to_char(expires_on, 'YYYY-MM-DD') AS e FROM clients WHERE id = ${id}`;
    const t = await tokenFor("user_active");
    const covered = async () => (await call("GET", "/me/summary", t)).body.monthCovered;
    await db.admin`UPDATE clients SET expires_on = (date_trunc('month', (now() AT TIME ZONE 'Asia/Dhaka')) + interval '1 month')::date WHERE id = ${id}`;
    expect(await covered()).toBe(true);
    await db.admin`UPDATE clients SET expires_on = expires_on - 1 WHERE id = ${id}`;
    expect(await covered()).toBe(false);
    await db.admin`UPDATE clients SET expires_on = ${was!.e}::date WHERE id = ${id}`;
  });

  const pay = (t: string, body: Record<string, unknown> = {}) =>
    call("POST", "/me/pay/claim", t, { provider: "bkash", trxId: "APPCLAIM01", senderNumber: "01712345678", payMode: "recharge", amountPaisa: 80_000, ...body });
  const count = async () => Number((await db.admin`SELECT count(*) AS n FROM payments WHERE tenant_id = ${seed.tenantId}`)[0]!.n);

  it("keeps a TrxID waiting until real money matches it, and never pays a line on the customer's word", async () => {
    const t = await tokenFor("user_active");
    const n = await count();
    for (const trxId of ["", "   ", "x", undefined]) expect((await pay(t, { trxId })).status).toBe(400);
    const r = await pay(t);
    expect([r.status, r.body.status]).toEqual([201, "pending"]);
    expect(await count()).toBe(n);
    expect((await call("GET", "/me/payments", t)).body.claims).toMatchObject([{ trxId: "APPCLAIM01", status: "pending", amountPaisa: 80_000 }]);
    const again = await pay(t, { trxId: "appclaim01" });
    expect([again.status, again.body.status]).toEqual([201, "pending"]); // the same request twice is one claim
    expect((await call("GET", "/me/payments", t)).body.claims).toHaveLength(1);
    const other = await pay(await tokenFor("user_vip"), {});
    expect([other.status, other.body.code]).toEqual([409, "TRX_USED"]);
    expect(await count()).toBe(n);
  });

  it("hides and refuses payment when the ISP has it turned off", async () => {
    const t = await tokenFor("user_active");
    expect((await call("GET", "/me/summary", t)).body.features.trxClaims).toBe(true);
    await db.admin`INSERT INTO portal_feature_settings (tenant_id, allow_online_payment) VALUES (${seed.tenantId}, false)
                   ON CONFLICT (tenant_id) DO UPDATE SET allow_online_payment = false`;
    expect((await call("GET", "/me/summary", t)).body.features.trxClaims).toBe(false);
    expect((await pay(t, { trxId: "APPCLAIM02" })).status).toBe(403);
    await db.admin`UPDATE portal_feature_settings SET allow_online_payment = true WHERE tenant_id = ${seed.tenantId}`;
  });
});

describe("remote router tunnel, end to end", () => {
  const request = async (ttlMinutes = 15) => {
    const r = await app.request(`/v1/merchant/remote-tunnel/clients/${seed.clientIds["active"]}/request`, {
      method: "POST", headers: { "content-type": "application/json", cookie: staffCookie }, body: JSON.stringify({ ttlMinutes, reason: "Wi-Fi password" }),
    });
    expect(r.status).toBe(201);
    return (await r.json()) as { id: string; sessionToken: string };
  };

  /** What the phone does: read requests from the stream, ask the router, post the reply. */
  async function phone(agentToken: string) {
    const ctl = new AbortController();
    const res = await fetch(`${base}/v1/public/remote-tunnel/${agentToken}/agent-stream`, { signal: ctl.signal });
    expect(res.status).toBe(200);
    void (async () => {
      let buf = "";
      const dec = new TextDecoder();
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const ev = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!ev.includes("event: proxy_request")) continue;
          const rq = JSON.parse(ev.split("data: ")[1]!);
          const { host: _h, ...headers } = rq.headers;
          const r = await fetch(`http://127.0.0.1:${routerPort}${rq.path}`, { method: rq.method, headers, redirect: "manual", ...(rq.bodyBase64 ? { body: Buffer.from(rq.bodyBase64, "base64") } : {}) });
          const h: Record<string, string> = Object.fromEntries(r.headers);
          if (r.headers.getSetCookie().length) h["set-cookie"] = r.headers.getSetCookie().join("\n");
          await fetch(`${base}/v1/public/remote-tunnel/${agentToken}/agent-reply`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ reqId: rq.reqId, status: r.status, headers: h, bodyBase64: Buffer.from(await r.arrayBuffer()).toString("base64") }),
          });
        }
      }
    })().catch(() => {});
    await new Promise((r) => setTimeout(r, 150));
    return ctl;
  }

  it("opens the real router page only after Allow, and closes when the customer stops", async () => {
    const s = await request();
    const t = await tokenFor("user_active");
    const cur = (await call("GET", "/me/remote", t)).body.current;
    expect(cur).toMatchObject({ id: s.id, status: "pending", reason: "Wi-Fi password", staffName: "Demo Merchant" });
    expect(JSON.stringify(cur)).not.toContain(s.sessionToken);

    const host = `${sessionLabel(s.id)}.localhost:8788`;
    const open = () => gateway.request(`http://${host}/__open?t=${s.sessionToken}`);
    const early = await open();
    expect(early.status).toBe(503); // not allowed yet: waits, opens nothing, hands out no cookie
    expect(await early.text()).toContain("Waiting for the customer");
    expect(early.headers.get("set-cookie")).toBeNull();
    const stranger = await tokenFor("user_vip");
    expect((await call("POST", `/me/remote/${s.id}/allow`, stranger, { gatewayIp: "192.168.0.1" })).status).toBe(404);
    for (const ip of ["8.8.8.8", "127.0.0.1", "192.168.0.999", "169.254.169.254"]) {
      expect((await call("POST", `/me/remote/${s.id}/allow`, t, { gatewayIp: ip })).status).toBe(400);
    }
    const allowed = await call("POST", `/me/remote/${s.id}/allow`, t, { gatewayIp: "192.168.0.1", routerBrand: "TP-Link" });
    expect(allowed.status).toBe(200);

    // The staff link from the panel leads to the isolated origin.
    const link = await app.request(`/v1/public/remote-tunnel/proxy/${s.sessionToken}/`);
    expect(link.headers.get("location")).toBe(tunnelOpenUrl(s.id, s.sessionToken));
    const o = await open();
    expect(o.status).toBe(302);
    const rt = o.headers.get("set-cookie")!.split(";")[0]!;
    expect(o.headers.get("set-cookie")).toMatch(/HttpOnly/i);
    const office = (path: string, init: RequestInit = {}) =>
      gateway.request(`http://${host}${path}`, { ...init, headers: { host, cookie: `${rt}; sid=STAFF-LOGIN; A=1`, ...(init.headers as Record<string, string>) } });
    expect((await office("/")).status).toBe(503); // phone not connected yet

    const ctl = await phone(allowed.body.agentToken);
    expect((await office("/")).headers.get("location")).toBe("/login.htm");
    const page = await office("/login.htm");
    expect(await page.text()).toBe('<script src="/js/app.js"></script><form action="/cgi/login">');
    expect(page.headers.getSetCookie()).toEqual(["A=1; Path=/", "B=2; Path=/"]);

    const post = await office("/cgi/login?x=1", { method: "POST", body: "user=admin", headers: { origin: `http://${host}`, referer: `http://${host}/login.htm` } });
    expect(await post.text()).toBe("POST /cgi/login?x=1 user=admin");
    const got = seen.at(-1)!.headers;
    expect(got["cookie"]).toBe("A=1"); // neither the staff login nor our token reaches the customer's side
    expect(JSON.stringify(seen)).not.toMatch(/STAFF-LOGIN|__rt/);
    expect(got["referer"]).toBe("http://192.168.0.1/login.htm");
    expect((await office("/cgi/reboot", { method: "POST", body: "x", headers: { origin: "http://evil.example" } })).status).toBe(403);
    expect((await gateway.request(`http://${host}/login.htm`)).status).toBe(404); // no cookie, no page

    expect((await call("POST", `/me/remote/${s.id}/stop`, t)).status).toBe(200);
    expect((await office("/login.htm")).status).toBe(410);
    expect((await call("POST", `/me/remote/${s.id}/allow`, t, { gatewayIp: "192.168.0.1" })).status).toBe(410);
    const h = (await call("GET", "/me/remote", t)).body;
    expect(h.current).toBeNull();
    expect(h.history[0]).toMatchObject({ id: s.id, status: "ended", endedBy: "customer" });
    ctl.abort();
  });

  it("denies, and notices at once when the phone drops off", async () => {
    const t = await tokenFor("user_active");
    const d = await request();
    expect((await call("POST", `/me/remote/${d.id}/deny`, t)).status).toBe(200);
    expect((await call("GET", "/me/remote", t)).body.history[0].status).toBe("denied");

    const s = await request();
    const a = await call("POST", `/me/remote/${s.id}/allow`, t, { gatewayIp: "192.168.0.1" });
    const ctl = await phone(a.body.agentToken);
    expect((await call("GET", "/me/remote", t)).body.current.connected).toBe(true);
    ctl.abort();
    await new Promise((r) => setTimeout(r, 400));
    expect((await call("GET", "/me/remote", t)).body.current.connected).toBe(false);
    await call("POST", `/me/remote/${s.id}/stop`, t);
  });

  it("closes by itself when time is up and logs the true end time", async () => {
    const t = await tokenFor("user_active");
    const s = await request();
    const a = await call("POST", `/me/remote/${s.id}/allow`, t, { gatewayIp: "192.168.0.1" });
    await db.admin`UPDATE remote_router_sessions SET expires_at = now() + interval '1 second' WHERE id = ${s.id}`;
    const ctl = await phone(a.body.agentToken);
    await new Promise((r) => setTimeout(r, 1500));
    const [row] = await db.admin<{ status: string; ended_by: string; same: boolean }[]>`
      SELECT status, ended_by, ended_at = expires_at AS same FROM remote_router_sessions WHERE id = ${s.id}`;
    expect(row).toEqual({ status: "expired", ended_by: "expired", same: true });
    ctl.abort();
  });
});

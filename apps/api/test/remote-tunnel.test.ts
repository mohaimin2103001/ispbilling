import { generateKey } from "@isp/crypto";
import { seedDemoMerchant } from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";
import { createApp } from "../src/app.js";
import { registerTunnelAgent, resolveTunnelReply, type TunnelProxyRequest } from "../src/lib/tunnel-broker.js";
import { ADMIN_COOKIE, SESSION_COOKIE } from "../src/middleware.js";

let db: TestDb;
let app: ReturnType<typeof createApp>;
let cookie = "";
const PPPOE = "user_active";
const PASSWORD = "pass1234"; // from packages/db/src/seed.ts

beforeAll(async () => {
  db = await startTestDb();
  const kek = generateKey();
  await seedDemoMerchant(db.admin, kek, { slug: "tunnel-test", email: "owner@tunnel.test", password: "Password!2026" });
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  const login = await post("/v1/auth/login", { email: "owner@tunnel.test", password: "Password!2026" });
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
});

afterAll(async () => {
  await db.stop();
});

const post = (path: string, body: unknown = {}, staff = false) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(staff ? { cookie } : {}) },
    body: JSON.stringify(body),
  });

const verify = (password: string, pppoe = PPPOE) => post("/v1/public/remote-tunnel/verify", { pppoe, password });

async function requestSession(pppoe = PPPOE) {
  const [cl] = await db.admin<{ id: string }[]>`SELECT id FROM clients WHERE pppoe_username = ${pppoe}`;
  const r = await post(`/v1/merchant/remote-tunnel/clients/${cl!.id}/request`, { ttlMinutes: 15 }, true);
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string; sessionToken: string };
}

const row = async (id: string) =>
  (await db.admin<{ status: string; agent_token: string; verify_attempts: number }[]>`
    SELECT status, agent_token, verify_attempts FROM remote_router_sessions WHERE id = ${id}`)[0]!;

describe("Remote router consent", () => {
  it("never exposes the tokens to someone who only knows the PPPoE username", async () => {
    const s = await requestSession();
    const { agent_token } = await row(s.id);

    const res = await app.request(`/v1/public/remote-tunnel/pending?pppoe=${PPPOE}`);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text).session.status).toBe("pending");
    expect(text).not.toContain(agent_token);
    expect(text).not.toContain(s.sessionToken);
    expect(text).not.toContain(s.id);

    const bad = await verify("wrong");
    expect(bad.status).toBe(403);
    expect(await bad.text()).not.toContain(agent_token);
    expect((await row(s.id)).status).toBe("pending");

    // The real customer can still allow and then stop.
    const good = await verify(PASSWORD);
    expect(good.status).toBe(200);
    const { agentToken } = (await good.json()) as { agentToken: string };
    expect(agentToken).toBe(agent_token);
    expect((await row(s.id)).verify_attempts).toBe(0);
    expect((await post(`/v1/public/remote-tunnel/${agentToken}/consent`, { decision: "allow", gatewayIp: "192.168.0.1" })).status).toBe(200);
    expect((await row(s.id)).status).toBe("allowed");
    expect((await post(`/v1/public/remote-tunnel/${agentToken}/stop`)).status).toBe(200);
    expect((await row(s.id)).status).toBe("ended");
  });

  it("locks after 5 wrong passwords, even when sent in parallel, until staff send a new request", async () => {
    const s = await requestSession();
    const codes = (await Promise.all(Array.from({ length: 8 }, (_, i) => verify(`guess-${i}`)))).map((r) => r.status).sort();
    expect(codes).toEqual([403, 403, 403, 403, 403, 429, 429, 429]);
    expect((await verify(PASSWORD)).status).toBe(429);
    expect((await row(s.id)).status).toBe("pending");

    expect((await post(`/v1/merchant/remote-tunnel/sessions/${s.id}/end`, {}, true)).status).toBe(200);
    await requestSession();
    expect((await verify(PASSWORD)).status).toBe(200);
  });

  it("keeps staff cookies away from the router, and router cookies away from the panel", async () => {
    await db.admin`UPDATE remote_router_sessions SET status = 'ended'`;
    const s = await requestSession();
    const { agentToken } = (await (await verify(PASSWORD)).json()) as { agentToken: string };
    await post(`/v1/public/remote-tunnel/${agentToken}/consent`, { decision: "allow", gatewayIp: "192.168.0.1" });

    let seen: TunnelProxyRequest | undefined;
    const reply = { cookie: `${SESSION_COOKIE}=stolen; Path=/` };
    const stop = registerTunnelAgent(s.id, (req) => {
      seen = req;
      resolveTunnelReply(s.id, req.reqId, {
        status: 200,
        headers: { "content-type": "text/html", "Set-Cookie": reply.cookie, "access-control-allow-origin": "*" },
        bodyBase64: Buffer.from("<h1>router</h1>").toString("base64"),
      });
    }, () => {});

    const prefix = `/v1/public/remote-tunnel/proxy/${s.sessionToken}`;
    const open = () => app.request(`${prefix}/index.html?a=1`, {
      headers: { cookie: `${cookie}; ${ADMIN_COOKIE}=console-secret; router_sid=abc`, authorization: "Bearer staff-token", "x-forwarded-for": "203.0.113.9" },
    });

    const first = await open();
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("<h1>router</h1>");
    expect(seen!.path).toBe("/index.html?a=1");
    expect(seen!.headers["cookie"]).toBe("router_sid=abc");
    const sent = JSON.stringify(seen);
    for (const secret of [cookie.split("=")[1]!, "console-secret", "staff-token", "203.0.113.9"]) expect(sent).not.toContain(secret);
    expect(first.headers.get("set-cookie")).toBeNull();
    expect(first.headers.get("access-control-allow-origin")).not.toBe("*");
    expect(first.headers.get("content-security-policy")).toContain("sandbox");
    expect(first.headers.get("content-security-policy")).not.toContain("allow-same-origin");

    reply.cookie = "router_sid=new; Path=/; Domain=example.com";
    const own = (await open()).headers.get("set-cookie")!;
    expect(own).toContain("router_sid=new");
    expect(own).toContain(`Path=${prefix}`);
    expect(own.toLowerCase()).not.toContain("domain=");

    expect((await post(`/v1/public/remote-tunnel/${agentToken}/stop`)).status).toBe(200);
    expect((await open()).status).toBe(410);
    stop();
  });

  it("refuses when the connection has no password, and when there is no request", async () => {
    expect((await verify(PASSWORD, "user_due")).status).toBe(404);
    const s = await requestSession("user_due");
    await db.admin`DELETE FROM client_secrets WHERE client_id = (SELECT client_id FROM remote_router_sessions WHERE id = ${s.id})`;
    expect((await verify(PASSWORD, "user_due")).status).toBe(403);
    expect((await row(s.id)).status).toBe("pending");
  });
});

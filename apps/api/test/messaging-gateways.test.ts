import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKey } from "@isp/crypto";
import { blockLocalDeviceHosts, createPlatformAdmin, deliverMessages, seedDemoMerchant, topUpSmsWallet, tenantTx } from "@isp/db";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

/** Everything goes to a server inside this test. No real company is ever called. */
let db: TestDb;
let app: ReturnType<typeof createApp>;
let company: http.Server;
let base = "";
let tenantId = "";
let ids: Record<string, string> = {};
let popId = "";
const kek = generateKey();
const PW = "Password!2026";
const jar: Record<string, string> = {};
const got: { method: string; url: URL; body: string; headers: http.IncomingHttpHeaders }[] = [];

type Json = Record<string, any>;
async function call(who: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Json; text: string; headers: Headers }> {
  const r = await app.request(path.startsWith("/v1") ? path : `/v1/merchant${path}`, {
    method, headers: { ...(jar[who] ? { cookie: jar[who]! } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  let json: Json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text, headers: r.headers };
}
async function login(who: string, path: string, email: string) {
  const r = await app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: PW }) });
  expect(r.status, await r.clone().text()).toBe(200);
  jar[who] = r.headers.get("set-cookie")!.split(";")[0]!;
}
const deliver = () => deliverMessages(db.sql, tenantId, kek);
const balance = async () => Number((await db.admin<{ b: string }[]>`SELECT balance_paisa AS b FROM sms_wallets WHERE tenant_id = ${tenantId}`)[0]?.b ?? 0);
const logged = async (action: string) => (await db.admin<{ diff: Json }[]>`SELECT diff FROM activity_log WHERE tenant_id = ${tenantId} AND action = ${action} ORDER BY created_at`).map((r) => r.diff);
const field = (key: string, value: string, where = "body") => ({ in: where, key, value });
const gateway = (over: Json = {}) => ({
  channel: "sms", name: "My company", method: "POST", format: "form", url: `${base}/own`, successText: "\"error\":0",
  fields: [field("api_key", "SECRET-KEY-123"), field("to", "{number}"), field("msg", "{message}")], ...over,
});
/** Silence of a known length. */
function wav(seconds: number): string {
  const n = 8000 * seconds;
  const b = Buffer.alloc(44 + n, 128);
  b.write("RIFF", 0, "latin1"); b.writeUInt32LE(36 + n, 4); b.write("WAVEfmt ", 8, "latin1"); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(8000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34);
  b.write("data", 36, "latin1"); b.writeUInt32LE(n, 40);
  return `data:audio/wav;base64,${b.toString("base64")}`;
}

beforeAll(async () => {
  company = http.createServer((q, r) => {
    let body = "";
    q.on("data", (d) => (body += d));
    q.on("end", () => {
      const url = new URL(q.url!, "http://x");
      got.push({ method: q.method!, url, body, headers: q.headers });
      if (url.pathname.startsWith("/refuse")) return r.end(`{"error": 405, "msg": "bad key ${new URLSearchParams(body).get("api_key")}"}`);
      r.end('{"error": 0, "msg": "ok"}');
    });
  });
  await new Promise<void>((ok) => company.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(company.address() as AddressInfo).port}`;

  db = await startTestDb();
  const seed = await seedDemoMerchant(db.admin, kek, { slug: "msg", email: "owner@msg.test", password: PW });
  tenantId = seed.tenantId;
  popId = seed.popId;
  ids = seed.clientIds as unknown as Record<string, string>;
  await createPlatformAdmin(db.admin, { email: "boss@msg.test", name: "Boss", role: "owner", password: PW });
  await createPlatformAdmin(db.admin, { email: "help@msg.test", name: "Help", role: "support", password: PW });
  app = createApp({ sql: db.sql, platformSql: db.platformSql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  await login("owner", "/v1/auth/login", "owner@msg.test");
  await login("boss", "/v1/platform/login", "boss@msg.test");
  await login("help", "/v1/platform/login", "help@msg.test");
  expect((await call("owner", "POST", "/resellers", { name: "R", email: "r@msg.test", password: PW, popId })).status).toBe(201);
  await login("reseller", "/v1/auth/login", "r@msg.test");
});
afterAll(async () => {
  blockLocalDeviceHosts(false);
  await new Promise((ok) => company?.close(ok));
  await db?.stop();
});

describe("our gateway: set and priced by the super admin", () => {
  it("sends nothing and takes nothing until it is set up", async () => {
    await tenantTx(db.admin, { tenantId }, (tx) => topUpSmsWallet(tx, tenantId, 10_000));
    const r = await call("owner", "POST", `/sms/client/${ids.active}`, { body: "hello" });
    expect([r.status, r.json.code]).toEqual([422, "sms_not_ready"]);
    expect(await balance()).toBe(10_000);
  });

  it("only an admin who may change settings sets it; the key never comes back", async () => {
    const g = { ...gateway({ name: "Ours", url: `${base}/ours`, fields: [field("api_key", "PLATFORM-KEY-9"), field("to", "{number}"), field("msg", "{message}")] }), enabled: true };
    expect((await call("help", "PUT", "/v1/platform/messaging/gateway", g)).status).toBe(403);
    expect((await call("owner", "GET", "/v1/platform/messaging")).status).toBe(401);
    expect((await call("boss", "PUT", "/v1/platform/messaging/gateway", g)).status).toBe(200);
    expect((await call("boss", "PUT", "/v1/platform/messaging/prices", { smsPaisa: 35, voicePaisa: 50, pulseSec: 30 })).status).toBe(200);
    const seen = await call("boss", "GET", "/v1/platform/messaging");
    expect(seen.json.prices).toEqual({ smsPaisa: 35, voicePaisa: 50, pulseSec: 30 });
    expect(seen.json.gateways[0].config.fields[0]).toMatchObject({ key: "api_key", value: "", saved: true });
    expect(seen.text).not.toContain("PLATFORM-KEY-9");
    const [raw] = await db.admin<{ t: string }[]>`SELECT encode(config_enc, 'escape') AS t FROM platform_message_gateways`;
    expect(raw!.t).not.toContain("PLATFORM-KEY-9");
    // Saving again without typing the key keeps it.
    const again = { ...g, url: "", fields: [{ in: "body", key: "api_key", value: "", saved: true }, ...g.fields.slice(1)] };
    expect((await call("boss", "PUT", "/v1/platform/messaging/gateway", again)).status).toBe(200);
    const t = await call("boss", "POST", "/v1/platform/messaging/test", { channel: "sms", number: "01711111111" });
    expect(t.json.ok).toBe(true);
    expect(new URLSearchParams(got.at(-1)!.body).get("api_key")).toBe("PLATFORM-KEY-9");
  });

  it("one client: templates carry the client's values, the price is the admin's, and it is delivered once", async () => {
    const d = await call("owner", "GET", `/sms/client/${ids.due}`);
    expect(d.json).toMatchObject({ source: "platform", ready: true, ratePaisa: 35, balancePaisa: 10_000 });
    const [cl] = await db.admin<{ name: string }[]>`SELECT name FROM clients WHERE id = ${ids.due}`;
    const bill = d.json.templates.find((x: Json) => x.key === "bill_reminder").body as string;
    expect(bill).toContain(cl!.name);
    expect(bill).not.toMatch(/\{\w+\}/);

    const long = "বাংলা ".repeat(20).trim(); // 119 characters: two Bangla parts
    const s = await call("owner", "POST", `/sms/client/${ids.due}`, { body: long });
    expect(s.json).toMatchObject({ segments: 2, costPaisa: 70, source: "platform" });
    expect(await balance()).toBe(9_930);
    const before = got.length;
    expect(await deliver()).toEqual({ sent: 1, failed: 0, retried: 0 });
    expect(await deliver()).toEqual({ sent: 0, failed: 0, retried: 0 });
    expect(got.length).toBe(before + 1);
    const f = new URLSearchParams(got.at(-1)!.body);
    expect(f.get("msg")).toBe(long);
    expect(f.get("to")).toMatch(/^8801\d{9}$/);
    expect(await logged("sms.queued")).toHaveLength(1);
  });

  it("gives the money back when the company refuses", async () => {
    await call("boss", "PUT", "/v1/platform/messaging/gateway", { ...gateway({ name: "Ours", url: `${base}/refuse`, fields: [field("api_key", "PLATFORM-KEY-9"), field("to", "{number}"), field("msg", "{message}")] }), enabled: true });
    await call("owner", "POST", `/sms/client/${ids.active}`, { body: "hello" });
    expect(await balance()).toBe(9_895);
    expect(await deliver()).toMatchObject({ failed: 1 });
    expect(await balance()).toBe(9_930);
    const m = (await call("owner", "GET", "/sms/messages")).json.items[0];
    expect(m).toMatchObject({ status: "failed", source: "platform" });
    expect(m.failReason).not.toContain("KEY"); // what our company said stays with us
    await call("boss", "PUT", "/v1/platform/messaging/gateway", { ...gateway({ name: "Ours", url: `${base}/ours`, fields: [field("to", "{number}"), field("msg", "{message}")] }), enabled: true });
  });
});

describe("bulk SMS by place", () => {
  const body = { popIds: [] as string[], zoneIds: [], areaIds: [], status: "all", body: "প্রিয় {name}, আজ রাতে কাজ চলবে।" };
  it("counts people and price, sends only what was confirmed, and never twice", async () => {
    const [{ branch_id }] = (await db.admin`SELECT branch_id FROM pops WHERE id = ${popId}`) as any;
    const [empty] = await db.admin<{ id: string }[]>`INSERT INTO pops (tenant_id, branch_id, name) VALUES (${tenantId}, ${branch_id}, 'Empty') RETURNING id`;
    expect((await call("owner", "POST", "/sms/bulk/preview", { ...body, popIds: [empty!.id] })).json.people).toBe(0);
    const [n] = await db.admin<{ n: number }[]>`SELECT count(*)::int AS n FROM clients WHERE tenant_id = ${tenantId} AND deleted_at IS NULL AND status <> 'left' AND pop_id = ${popId}`;
    const p = (await call("owner", "POST", "/sms/bulk/preview", { ...body, popIds: [popId, empty!.id] })).json;
    expect(p.people + p.badNumbers + p.repeated).toBe(n!.n);
    expect(p.people).toBeGreaterThan(1);
    expect(p.costPaisa).toBe(p.parts * 35);
    expect(p.sample).not.toContain("{name}");
    expect((await call("owner", "POST", "/sms/bulk/preview", { ...body, status: "due" })).json.people).toBeLessThan(p.people);

    const batchId = crypto.randomUUID();
    const send = { ...body, popIds: [popId, empty!.id], batchId, people: p.people, costPaisa: p.costPaisa };
    const changed = await call("owner", "POST", "/sms/bulk/send", { ...send, people: p.people + 1 });
    expect([changed.status, changed.json.code]).toEqual([409, "sms_bulk_changed"]);
    const before = await balance();
    expect((await call("owner", "POST", "/sms/bulk/send", send)).json).toMatchObject({ people: p.people, costPaisa: p.costPaisa });
    const twice = await call("owner", "POST", "/sms/bulk/send", send);
    expect([twice.status, twice.json.code]).toEqual([422, "sms_already_sent"]);
    expect(await balance()).toBe(before - p.costPaisa);
    expect(await deliver()).toMatchObject({ sent: p.people });
    expect(await logged("sms.bulk_queued")).toMatchObject([{ people: p.people, costPaisa: p.costPaisa, pops: 2 }]);
  });

  it("refuses when the balance is too small, and takes nothing", async () => {
    const before = await balance();
    await db.admin`UPDATE sms_wallets SET balance_paisa = 10 WHERE tenant_id = ${tenantId}`;
    const p = (await call("owner", "POST", "/sms/bulk/preview", body)).json;
    const r = await call("owner", "POST", "/sms/bulk/send", { ...body, batchId: crypto.randomUUID(), people: p.people, costPaisa: p.costPaisa });
    expect([r.status, r.json.code]).toEqual([422, "sms_no_balance"]);
    expect(await balance()).toBe(10);
    await db.admin`UPDATE sms_wallets SET balance_paisa = ${before} WHERE tenant_id = ${tenantId}`;
  });

  it("a reseller cannot reach the merchant's clients or gateways", async () => {
    const r = await call("reseller", "POST", "/sms/bulk/preview", body);
    expect(r.status === 403 || r.json.people === 0).toBe(true);
    expect([403, 404]).toContain((await call("reseller", "POST", `/sms/client/${ids.active}`, { body: "x" })).status);
    for (const [m, p, b] of [["GET", "/sms/gateways", undefined], ["POST", "/sms/gateways", gateway()], ["PUT", "/sms/route", { channel: "sms", gatewayId: null }], ["PUT", "/settings/payment/gateway/rocket", { enabled: false }], ["DELETE", "/cti/settings", undefined]] as const)
      expect((await call("reseller", m, p, b)).status, p).toBe(403);
  });
});

describe("the merchant's own gateway", () => {
  let id = "";
  it("is saved sealed, tested to a typed number, and costs nothing with us", async () => {
    for (const [over, code] of [
      [{ fields: [field("msg", "{message}")] }, "gw_no_number"],
      [{ fields: [field("to", "{number}")] }, "gw_no_message"],
      [{ url: "ftp://x.test" }, "gw_url"],
    ] as const) expect((await call("owner", "POST", "/sms/gateways", gateway(over))).json.code).toBe(code);
    id = (await call("owner", "POST", "/sms/gateways", gateway())).json.id;
    expect((await call("owner", "POST", "/sms/gateways", gateway())).json.code).toBe("gw_name_taken");
    const list = await call("owner", "GET", "/sms/gateways");
    expect(list.json.items[0].config.fields.find((f: Json) => f.key === "api_key")).toMatchObject({ value: "", saved: true });
    expect(list.text).not.toContain("SECRET-KEY-123");
    expect(JSON.stringify(await logged("sms.gateway_added"))).not.toContain("SECRET-KEY-123");

    expect((await call("owner", "POST", `/sms/gateways/${id}/test`, { number: "12345" })).json.code).toBe("sms_bad_number");
    expect((await call("owner", "POST", `/sms/gateways/${id}/test`, { number: "01812345678" })).json.ok).toBe(true);
    expect(new URLSearchParams(got.at(-1)!.body).get("to")).toBe("8801812345678");

    const before = await balance();
    expect((await call("owner", "PUT", "/sms/route", { channel: "sms", gatewayId: id })).status).toBe(200);
    const s = await call("owner", "POST", `/sms/client/${ids.active}`, { body: "own gateway" });
    expect(s.json).toMatchObject({ costPaisa: 0, source: "own" });
    expect(await deliver()).toMatchObject({ sent: 1 });
    expect(got.at(-1)!.url.pathname).toBe("/own");
    expect(await balance()).toBe(before);
  });

  it("a new address needs the key typed again; the company's answer never shows the key", async () => {
    const keep = [{ in: "body", key: "api_key", value: "", saved: true }, ...gateway().fields.slice(1)];
    expect((await call("owner", "PUT", `/sms/gateways/${id}`, gateway({ url: "https://thief.test/x", fields: keep }))).json.code).toBe("gw_retype");
    expect((await call("owner", "PUT", `/sms/gateways/${id}`, gateway({ url: `${base}/refuse`, fields: keep }))).status).toBe(200);
    const t = await call("owner", "POST", `/sms/gateways/${id}/test`, { number: "01812345678" });
    expect(t.json.ok).toBe(false);
    expect(new URLSearchParams(got.at(-1)!.body).get("api_key")).toBe("SECRET-KEY-123");
    expect(t.text).toContain("bad key");
    expect(t.text).not.toContain("SECRET-KEY-123");
  });

  it("tries again when the company could not be reached, and in production never calls a private address", async () => {
    const [free] = await new Promise<[number]>((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => ok([p])); }); });
    await call("owner", "PUT", `/sms/gateways/${id}`, gateway({ url: `http://127.0.0.1:${free}/`, fields: gateway().fields }));
    await call("owner", "POST", `/sms/client/${ids.active}`, { body: "later" });
    expect(await deliver()).toMatchObject({ retried: 1, sent: 0 });
    await call("owner", "PUT", `/sms/gateways/${id}`, gateway({ fields: gateway().fields }));
    await db.admin`UPDATE sms_messages SET next_try_at = now() WHERE tenant_id = ${tenantId} AND status = 'queued'`;
    expect(await deliver()).toMatchObject({ sent: 1 });

    blockLocalDeviceHosts(true);
    try {
      const before = got.length;
      for (const url of [base, "http://10.1.2.3", "http://192.168.0.1", "http://169.254.169.254", "http://localhost:80"]) {
        await call("owner", "PUT", `/sms/gateways/${id}`, gateway({ url, fields: gateway().fields }));
        const t = await call("owner", "POST", `/sms/gateways/${id}/test`, { number: "01812345678" });
        expect(t.json.ok, url).toBe(false);
        expect(t.json.note, url).toContain("not a device address");
      }
      expect(got.length).toBe(before);
    } finally {
      blockLocalDeviceHosts(false);
    }
  });

  it("one in use cannot be deleted; a deleted one waits in the trash and still works after coming back", async () => {
    await call("owner", "PUT", `/sms/gateways/${id}`, gateway({ fields: gateway().fields }));
    expect((await call("owner", "DELETE", `/sms/gateways/${id}`)).json.code).toBe("gw_in_use");
    await call("owner", "PUT", "/sms/route", { channel: "sms", gatewayId: null });
    expect((await call("owner", "DELETE", `/sms/gateways/${id}`)).status).toBe(200);
    const trash = await call("owner", "GET", "/trash/items?section=sms");
    expect(trash.json.items).toMatchObject([{ kind: "message_gateways", name: "My company" }]);
    expect(trash.text).not.toContain("SECRET-KEY-123");
    await db.admin`UPDATE platform_message_prices SET sms_rate_paisa = 35`;
    expect((await call("owner", "POST", `/trash/items/${trash.json.items[0].id}/restore`)).status).toBe(200);
    expect((await call("owner", "POST", `/sms/gateways/${id}/test`, { number: "01812345678" })).json.ok).toBe(true);
    expect(new URLSearchParams(got.at(-1)!.body).get("api_key")).toBe("SECRET-KEY-123");
  });

  it("own templates can be added, changed, thrown away and brought back", async () => {
    const { key } = (await call("owner", "POST", "/sms/templates", { title: "Holiday", body: "প্রিয় {name}, ঈদ মোবারক" })).json;
    expect((await call("owner", "PUT", `/sms/templates/${key}`, { body: "Dear {name}, office is closed" })).status).toBe(200);
    expect((await call("owner", "GET", `/sms/client/${ids.active}`)).json.templates.find((x: Json) => x.key === key)).toMatchObject({ title: "Holiday" });
    expect((await call("owner", "DELETE", `/sms/templates/${key}`)).status).toBe(200);
    const item = (await call("owner", "GET", "/trash/items?section=sms")).json.items.find((x: Json) => x.kind === "sms_templates");
    expect((await call("owner", "POST", `/trash/items/${item.id}/restore`)).status).toBe(200);
    expect((await call("owner", "GET", "/sms/templates")).json.items.find((x: Json) => x.key === key)).toMatchObject({ own: true, body: "Dear {name}, office is closed" });
  });
});

describe("voice SMS", () => {
  it("measures the recording, charges by pulse, and gives the company an address that plays it", async () => {
    await call("boss", "PUT", "/v1/platform/messaging/gateway", {
      channel: "voice", name: "Our voice", method: "GET", format: "form", url: `${base}/voice`, successText: "", enabled: true,
      fields: [field("to", "{number11}", "query"), field("play", "{audio}", "query"), field("x-key", "VOICE-KEY-1", "header")],
    });
    const cfg = { voiceEnabled: true, audioMode: "uploaded", audioFilename: "bill.wav", audioMime: "audio/wav" };
    expect((await call("owner", "PUT", "/sms/voice/config", { ...cfg, audioDataUrl: "data:audio/wav;base64,AAAA" })).json.code).toBe("voice_audio_type");
    expect((await call("owner", "PUT", "/sms/voice/config", { ...cfg, audioDataUrl: wav(31) })).status).toBe(200);
    expect((await call("owner", "GET", "/sms/voice/quote")).json).toMatchObject({ source: "platform", durationSec: 31, pulses: 2, pulseSec: 30, costPaisa: 100, problem: null });
    const before = await balance();
    expect((await call("owner", "POST", "/sms/voice/send", { to: "01712345678" })).json.costPaisa).toBe(100);
    expect(await balance()).toBe(before - 100);
    expect(await deliver()).toMatchObject({ sent: 1 });
    const q = got.at(-1)!;
    expect(q.url.searchParams.get("to")).toBe("01712345678");
    expect(q.headers["x-key"]).toBe("VOICE-KEY-1");
    const play = await app.request(new URL(q.url.searchParams.get("play")!).pathname);
    expect([play.status, play.headers.get("content-type")]).toEqual([200, "audio/wav"]);
    expect((await play.arrayBuffer()).byteLength).toBe(44 + 31 * 8000);
    expect((await app.request(`/v1/public/voice-audio/${"a".repeat(43)}`)).status).toBe(404);
  });

  it("reminders pass over a wrong number, and say why they stopped", async () => {
    await db.admin`UPDATE clients SET expires_on = (now() AT TIME ZONE 'Asia/Dhaka')::date + 30 WHERE tenant_id = ${tenantId}`;
    await db.admin`UPDATE clients SET client_type = 'regular', expires_on = (now() AT TIME ZONE 'Asia/Dhaka')::date + 3 WHERE id IN (${ids.active!}, ${ids.due!})`;
    const [old] = await db.admin<{ phone: string }[]>`SELECT phone FROM clients WHERE id = ${ids.active!}`;
    await db.admin`UPDATE clients SET phone = '123' WHERE id = ${ids.active!}`;
    expect((await call("owner", "POST", "/sms/voice/run-reminders")).json).toEqual({ sent: 1, stoppedReason: null, stoppedCode: null });
    await db.admin`UPDATE clients SET phone = ${old!.phone} WHERE id = ${ids.active!}`;
    const before = await balance();
    await db.admin`UPDATE sms_wallets SET balance_paisa = 10 WHERE tenant_id = ${tenantId}`;
    expect((await call("owner", "POST", "/sms/voice/run-reminders")).json).toMatchObject({ sent: 0, stoppedCode: "sms_no_balance" });
    expect(await balance()).toBe(10);
    await db.admin`UPDATE sms_wallets SET balance_paisa = ${before} WHERE tenant_id = ${tenantId}`;
  });
});

describe("call center: any phone company", () => {
  it("only the merchant gives out and takes away extensions", async () => {
    const [u] = await db.admin<{ id: string }[]>`SELECT id FROM users WHERE tenant_id = ${tenantId} AND email = 'owner@msg.test'`;
    const ext = { userId: u!.id, extensionNumber: "101" };
    expect((await call("reseller", "POST", "/cti/extensions", ext)).status).toBe(403);
    const { id } = (await call("owner", "POST", "/cti/extensions", ext)).json;
    expect((await call("reseller", "DELETE", `/cti/extensions/${id}`)).status).toBe(403);
    expect((await call("owner", "DELETE", `/cti/extensions/${id}`)).status).toBe(200);
  });

  let pbx: net.Server;
  const actions: Json[] = [];
  afterAll(() => pbx?.close());

  it("signs in to Asterisk without sending the secret and starts a call", async () => {
    pbx = net.createServer((s) => {
      s.write("Asterisk Call Manager/7.0\r\n");
      let buf = "";
      s.on("error", () => {});
      s.on("data", (d) => {
        buf += d;
        for (let i = buf.indexOf("\r\n\r\n"); i >= 0; i = buf.indexOf("\r\n\r\n")) {
          const a = Object.fromEntries(buf.slice(0, i).split("\r\n").map((l) => l.split(/: ?(.*)/s).slice(0, 2)));
          buf = buf.slice(i + 4);
          actions.push(a);
          if (a.Action === "Challenge") s.write("Response: Success\r\nChallenge: 4242\r\n\r\n");
          else if (a.Action === "Login") s.write(a.Key === createHash("md5").update("4242ami-secret").digest("hex") ? "Response: Success\r\n\r\n" : "Response: Error\r\nMessage: Authentication failed\r\n\r\n");
          else s.write("Response: Success\r\nMessage: Originate successfully queued\r\n\r\n");
        }
      });
    });
    await new Promise<void>((ok) => pbx.listen(0, "127.0.0.1", ok));
    const cfg = { provider: "freepbx", company: "Office PBX", host: "127.0.0.1", port: (pbx.address() as AddressInfo).port, username: "billing", secret: "ami-secret" };
    expect((await call("owner", "POST", "/cti/click-to-call", { phone: "01711111111", extensionNumber: "101" })).json.code).toBe("pbx_not_set");
    const saved = await call("owner", "PUT", "/cti/settings", cfg);
    expect(saved.json).toMatchObject({ company: "Office PBX", hasSecret: true });
    expect(saved.text).not.toContain("ami-secret");
    expect((await call("owner", "POST", "/cti/settings/test")).json.ok).toBe(true);
    const c = await call("owner", "POST", "/cti/click-to-call", { clientId: ids.active, phone: "+8801711111111", extensionNumber: "101" });
    expect(c.json).toMatchObject({ status: "ringing", extensionNumber: "101" });
    expect(actions.at(-1)).toMatchObject({ Action: "Originate", Channel: "Local/101@from-internal" });
    expect(JSON.stringify(actions)).not.toContain("ami-secret");
    expect((await call("owner", "PUT", "/cti/settings", { ...cfg, secret: "wrong" })).status).toBe(200);
    expect((await call("owner", "POST", "/cti/settings/test")).json).toMatchObject({ ok: false, message: "Authentication failed" });
    expect((await call("owner", "PUT", "/cti/settings", { ...cfg, host: "10.0.0.9", secret: undefined })).json.code).toBe("gw_retype");
  });

  it("another company: its own call address, and notices in its own words", async () => {
    const callApi = { method: "POST", format: "json", url: `${base}/dial`, successText: "", fields: [field("token", "PBX-TOKEN-77"), field("agent", "{extension}"), field("customer", "{number11}")] };
    const cfg = { provider: "http_api", company: "Other Co", host: "", username: "", callApi, fieldMap: { callId: "ref.no", caller: "ani", status: "what" }, statusMap: { gone: "missed" } };
    const saved = await call("owner", "PUT", "/cti/settings", cfg);
    expect(saved.json).toMatchObject({ provider: "http_api", hasCallApi: true });
    expect(saved.text).not.toContain("PBX-TOKEN-77");
    expect((await call("owner", "POST", "/cti/click-to-call", { phone: "01711111111", extensionNumber: "7" })).json.status).toBe("ringing");
    expect(JSON.parse(got.at(-1)!.body)).toEqual({ token: "PBX-TOKEN-77", agent: "7", customer: "01711111111" });

    const url = new URL((await call("owner", "POST", "/cti/settings/hook", {})).json.url);
    expect((await call("owner", "POST", "/cti/settings/hook", {})).json.url).toBe(url.href);
    const notice = (body: unknown, path = url.pathname) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await notice({ hello: 1 })).status).toBe(422);
    expect((await call("owner", "GET", "/cti/settings")).json).toMatchObject({ lastEventOk: false, lastEventFields: { hello: "1" } });
    expect((await notice({ ref: { no: "A1" }, ani: "01799999999", what: "GONE" })).status).toBe(200);
    const [log] = await db.admin<{ status: string; caller_number: string }[]>`SELECT status, caller_number FROM call_logs WHERE tenant_id = ${tenantId} AND call_id = 'A1'`;
    expect(log).toEqual({ status: "missed", caller_number: "01799999999" });
    await call("owner", "POST", "/cti/settings/hook", { renew: true });
    expect((await notice({ ref: { no: "A2" }, ani: "01799999999", what: "GONE" })).status).toBe(404);

    expect((await call("owner", "DELETE", "/cti/settings")).status).toBe(200);
    const item = (await call("owner", "GET", "/trash/items?section=callcenter")).json.items[0];
    expect(item).toMatchObject({ kind: "pbx_settings", name: "Other Co" });
    expect((await call("owner", "POST", `/trash/items/${item.id}/restore`)).status).toBe(200);
    expect((await call("owner", "GET", "/cti/settings")).json).toMatchObject({ company: "Other Co", hasCallApi: true });
  });
});

describe("payment methods", () => {
  const list = async () => call("owner", "GET", "/settings/payment");
  const one = async (p: string) => (await list()).json.gateways.find((g: Json) => g.provider === p) as Json;
  const put = (p: string, b: unknown) => call("owner", "PUT", `/settings/payment/gateway/${p}`, b);
  const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  it("offers every company, keeps the keys sealed, and needs all of them before turning on", async () => {
    expect((await list()).json.gateways.map((g: Json) => g.provider)).toEqual(["bkash", "nagad", "sslcommerz", "shurjopay", "aamarpay", "rocket", "upay", "bangla_qr"]);
    const half = await put("bkash", { enabled: true, credentials: { appKey: "BK-APP-KEY", appSecret: "BK-SECRET" } });
    expect([half.status, half.json.code]).toEqual([422, "pg_incomplete"]);
    expect((await put("bkash", { enabled: false, credentials: { appKey: "BK-APP-KEY", appSecret: "BK-SECRET" } })).status).toBe(200);
    expect(await one("bkash")).toMatchObject({ enabled: false, complete: false, savedKeys: ["appKey", "appSecret"] });
    // The rest later; what was saved stays.
    expect((await put("bkash", { enabled: true, credentials: { appKey: "", username: "u", password: "BK-PASS" } })).status).toBe(200);
    expect(await one("bkash")).toMatchObject({ enabled: true, complete: true });
    const all = (await list()).text + JSON.stringify(await logged("settings.gateway_updated"));
    for (const secret of ["BK-APP-KEY", "BK-SECRET", "BK-PASS"]) expect(all).not.toContain(secret);
    expect((await put("paypal", { enabled: false })).status).toBe(404);
  });

  it("shows a turned-on number or QR in the customer portal, and never an online company", async () => {
    expect((await put("bangla_qr", { enabled: true, qrDataUrl: "data:image/svg+xml;base64,PHN2Zz4=" })).json.code).toBe("pg_qr_type");
    expect((await put("bangla_qr", { enabled: true })).json.code).toBe("pg_incomplete");
    expect((await put("bangla_qr", { enabled: true, qrDataUrl: PNG, accountName: "My Net" })).status).toBe(200);
    expect((await put("upay", { enabled: false, accountNumber: "01733333333" })).status).toBe(200);
    const [cl] = await db.admin<{ u: string }[]>`SELECT pppoe_username AS u FROM clients WHERE id = ${ids.active}`;
    const portal = async () => (await call("", "GET", `/v1/public/expire-lookup?pppoe=${cl!.u}&slug=msg`)).json;
    expect((await portal()).otherWays).toEqual([{ provider: "bangla_qr", number: null, name: "My Net", instructions: null, qr: PNG }]);
    await put("bangla_qr", { enabled: false });
    expect((await portal()).otherWays).toEqual([]);
  });

  it("says honestly whether Send Money is matched by itself, and deleted ones can come back", async () => {
    expect((await list()).json.autoMatch).toEqual({ on: false, lastAt: null });
    expect((await call("owner", "DELETE", "/settings/payment/gateway/bangla_qr")).status).toBe(200);
    const item = (await call("owner", "GET", "/trash/items?section=settings")).json.items.find((x: Json) => x.kind === "payment_gateways");
    expect((await call("owner", "POST", `/trash/items/${item.id}/restore`)).status).toBe(200);
    expect(await one("bangla_qr")).toMatchObject({ added: true, qrDataUrl: PNG });
  });
});

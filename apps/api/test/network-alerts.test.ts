import net from "node:net";
import { generateKey } from "@isp/crypto";
import { decodeRouterOsLength, encodeRouterOsSentence, seedDemoMerchant, tenantTx } from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

function startMinimalRouterServer() {
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let words: string[] = [];

    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let off = 0;
      while (off < buf.length) {
        const info = decodeRouterOsLength(buf, off);
        if (!info || off + info.bytesRead + info.length > buf.length) break;
        off += info.bytesRead;
        if (info.length === 0) {
          const cmd = words[0] ?? "";
          const attrs = Object.fromEntries(
            words.slice(1).filter((w) => w.startsWith("=")).map((w) => {
              const i = w.indexOf("=", 1);
              return [w.slice(1, i), w.slice(i + 1)];
            }),
          );
          if (cmd === "/login") {
            if (attrs["name"] === "admin" && attrs["password"] === "secret123") {
              sock.write(encodeRouterOsSentence(["!done"]));
            } else {
              sock.write(encodeRouterOsSentence(["!trap", "=message=invalid user name or password"]));
              sock.write(encodeRouterOsSentence(["!done"]));
            }
          } else if (cmd === "/system/identity/print") {
            sock.write(encodeRouterOsSentence(["!re", "=name=Core-MK-01"]));
            sock.write(encodeRouterOsSentence(["!done"]));
          } else if (cmd === "/system/resource/print") {
            sock.write(encodeRouterOsSentence(["!re", "=board-name=RB5009", "=version=7.16", "=uptime=3d"]));
            sock.write(encodeRouterOsSentence(["!done"]));
          } else {
            sock.write(encodeRouterOsSentence(["!done"]));
          }
          words = [];
        } else {
          words.push(buf.subarray(off, off + info.length).toString("utf8"));
          off += info.length;
        }
      }
      if (off > 0) buf = buf.subarray(off);
    });
  });
  return server;
}

let db: TestDb;
let app: ReturnType<typeof createApp>;
let kek: Buffer;
let token = "";
let seed: Awaited<ReturnType<typeof seedDemoMerchant>>;
let fakeServer: net.Server;
let routerPort = 0;

beforeAll(async () => {
  db = await startTestDb();
  kek = generateKey();
  seed = await seedDemoMerchant(db.admin, kek, {
    slug: "alerts-test",
    email: "owner@alerts.test",
    password: "Password!2026",
  });
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });

  const login = await app.request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@alerts.test", password: "Password!2026" }),
  });
  const loginJson = (await login.json()) as { token?: string };
  token = loginJson.token!;

  fakeServer = startMinimalRouterServer();
  await new Promise<void>((resolve) => fakeServer.listen(0, "127.0.0.1", () => resolve()));
  routerPort = (fakeServer.address() as net.AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => fakeServer.close(() => resolve()));
  await db.stop();
});

async function call(method: string, path: string, body?: unknown, tok = token) {
  const headers: Record<string, string> = { Authorization: `Bearer ${tok}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await app.request(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

describe("Network Alert Center — Full Lifecycle, Dedup, Dashboard/Bell Agreement & Permissions", () => {
  it("enforces permissions, deduplicates router/OLT alerts, acknowledges with Activity Log, auto-resolves on recovery, and agrees with Dashboard", async () => {
    // 0. Permission check: create collector (no mikrotik/olt perm) & technician (view yes, manage no)
    await call("POST", "/v1/merchant/employees", {
      name: "Collector User",
      email: "col@alerts.test",
      password: "Password!2026",
      role: "collector",
    });
    const colLogin = await call("POST", "/v1/auth/login", { email: "col@alerts.test", password: "Password!2026" });
    const colTok = (colLogin.json as { token: string }).token;
    const colGet = await call("GET", "/v1/merchant/alerts", undefined, colTok);
    expect(colGet.status).toBe(403);

    await call("POST", "/v1/merchant/employees", {
      name: "Tech User",
      email: "tech@alerts.test",
      password: "Password!2026",
      role: "technician",
    });
    const techLogin = await call("POST", "/v1/auth/login", { email: "tech@alerts.test", password: "Password!2026" });
    const techTok = (techLogin.json as { token: string }).token;
    expect((await call("GET", "/v1/merchant/alerts", undefined, techTok)).status).toBe(200);

    // 1. Add MikroTik router with wrong password pointing to our live fake RouterOS port
    const mk = await call("POST", "/v1/merchant/routers", {
      name: "Edge-Test-MK",
      host: "127.0.0.1",
      apiPort: routerPort,
      username: "admin",
      password: "wrongpassword",
      status: "failed",
    });
    expect(mk.status).toBe(201);
    const routerId = (mk.json as { id: string }).id;

    // 2. Run test-live twice -> raises ONE critical alert with real reason, no duplicates
    const test1 = await call("POST", `/v1/merchant/routers/${routerId}/test-live`);
    expect(test1.status).toBe(200);
    expect((test1.json as { ok: boolean }).ok).toBe(false);

    const after1 = await call("GET", "/v1/merchant/alerts");
    const open1 = (after1.json as { open: { id: string; reasonText: string; severity: string; routerId: string }[] }).open;
    const mkAlerts1 = open1.filter((a) => a.routerId === routerId);
    expect(mkAlerts1).toHaveLength(1);
    expect(mkAlerts1[0]!.severity).toBe("critical");
    expect(mkAlerts1[0]!.reasonText).toMatch(/Wrong username or password/i);
    const alertId = mkAlerts1[0]!.id;

    // Run second failed test -> still ONE alert, same ID
    await call("POST", `/v1/merchant/routers/${routerId}/test-live`);
    const after2 = await call("GET", "/v1/merchant/alerts");
    const mkAlerts2 = (after2.json as { open: { id: string; routerId: string }[] }).open.filter((a) => a.routerId === routerId);
    expect(mkAlerts2).toHaveLength(1);
    expect(mkAlerts2[0]!.id).toBe(alertId);

    // 3. Dashboard and Alert Center counts agree
    const dash1 = await call("GET", "/v1/merchant/billing/dashboard");
    const sum2 = (after2.json as { summary: { activeAlerts: number; critical: number } }).summary;
    const dashSum1 = (dash1.json as { networkAlertsSummary: { activeAlerts: number; critical: number } }).networkAlertsSummary;
    expect(dashSum1.activeAlerts).toBe(sum2.activeAlerts);
    expect(dashSum1.critical).toBe(sum2.critical);

    // Technician without manage perm gets 403 on acknowledge
    expect((await call("POST", `/v1/merchant/alerts/${alertId}/acknowledge`, undefined, techTok)).status).toBe(403);

    // 4. Acknowledge alert -> state becomes acknowledged, Activity Log recorded, DELETE does not exist
    const ackRes = await call("POST", `/v1/merchant/alerts/${alertId}/acknowledge`);
    expect(ackRes.status).toBe(200);
    expect((ackRes.json as { summary: { activeAlerts: number; acknowledgedToday: number } }).summary.activeAlerts).toBe(0);
    expect((ackRes.json as { summary: { acknowledgedToday: number } }).summary.acknowledgedToday).toBe(1);
    expect((await call("DELETE", `/v1/merchant/alerts/${alertId}`)).status).toBe(404);

    // 5. Fix router password -> test-live passes -> alert auto-resolves into resolved history with duration
    await call("PATCH", `/v1/merchant/routers/${routerId}`, { password: "secret123" });
    const passTest = await call("POST", `/v1/merchant/routers/${routerId}/test-live`);
    expect(passTest.status).toBe(200);
    expect((passTest.json as { ok: boolean }).ok).toBe(true);

    const afterFix = await call("GET", "/v1/merchant/alerts");
    const fixJson = afterFix.json as {
      open: { routerId: string }[];
      resolved: { id: string; durationSeconds: number; resolvedAt: string }[];
    };
    expect(fixJson.open.filter((a) => a.routerId === routerId)).toHaveLength(0);
    const resolvedRow = fixJson.resolved.find((r) => r.id === alertId);
    expect(resolvedRow).toBeTruthy();
    expect(resolvedRow!.durationSeconds).toBeGreaterThanOrEqual(0);

    // 6. OLT / ONU alerts: OLT down -> recover, Weak signal (-31.2 critical), Power drop >= 3 dB, Power off, Fiber cut (1 per PON)
    const olt = await call("POST", "/v1/merchant/olts", {
      name: "Core-OLT-Alert",
      host: "10.99.0.10",
      snmpPort: 161,
      snmpCommunity: "public",
      routerId: seed.routerId,
    });
    const oltId = (olt.json as { id: string }).id;
    await tenantTx(db.sql, { tenantId: seed.tenantId }, async (tx) => {
      await tx`UPDATE olts SET sys_object_id = '1.3.6.1.4.1.3320.1.1' WHERE id = ${oltId}`;
    });

    // 6a. OLT down
    await call("POST", `/v1/merchant/olts/${oltId}/sync`, { reachable: false, readings: [] });
    let oltAlerts = ((await call("GET", "/v1/merchant/alerts")).json as { open: { alertType: string; oltId: string }[] }).open;
    expect(oltAlerts.some((a) => a.oltId === oltId && a.alertType === "olt_down")).toBe(true);

    // First baseline healthy sample for GPON 0/2 ONU 3 (-19.0 dBm) so next drop (-24.5 dBm) triggers power_drop_3db (>= 3 dB drop)
    await call("POST", `/v1/merchant/olts/${oltId}/sync`, {
      reachable: true,
      readings: [{ ponPort: "GPON 0/2", onuIndex: 3, status: "online", rawRxPower: -190, macAddress: "48:46:FB:00:00:07" }],
    });

    // 6b. OLT recovers + PON 0/1 fiber cut (3 of 4 offline) + PON 0/2 weak (-31.2 critical), power_drop_3db (5.5 dB drop), dying_gasp
    await call("POST", `/v1/merchant/olts/${oltId}/sync`, {
      reachable: true,
      readings: [
        { ponPort: "GPON 0/1", onuIndex: 1, status: "los", macAddress: "48:46:FB:00:00:01" },
        { ponPort: "GPON 0/1", onuIndex: 2, status: "offline", macAddress: "48:46:FB:00:00:02" },
        { ponPort: "GPON 0/1", onuIndex: 3, status: "los", macAddress: "48:46:FB:00:00:03" },
        { ponPort: "GPON 0/1", onuIndex: 4, status: "online", rawRxPower: -200, macAddress: "48:46:FB:00:00:04" },
        { ponPort: "GPON 0/2", onuIndex: 1, status: "online", rawRxPower: -312, macAddress: "48:46:FB:00:00:05" },
        { ponPort: "GPON 0/2", onuIndex: 2, status: "dying_gasp", macAddress: "48:46:FB:00:00:06" },
        { ponPort: "GPON 0/2", onuIndex: 3, status: "online", rawRxPower: -245, macAddress: "48:46:FB:00:00:07" },
      ],
    });

    const afterOltSync = (await call("GET", "/v1/merchant/alerts")).json as {
      open: { alertType: string; severity: string; oltId: string; ponPort: string | null; details: Record<string, unknown> }[];
      resolved: { alertType: string; oltId: string }[];
    };
    expect(afterOltSync.open.filter((a) => a.oltId === oltId && a.alertType === "olt_down")).toHaveLength(0);
    expect(afterOltSync.resolved.some((a) => a.oltId === oltId && a.alertType === "olt_down")).toBe(true);

    const fiberCuts = afterOltSync.open.filter((a) => a.oltId === oltId && a.alertType === "fiber_cut");
    expect(fiberCuts).toHaveLength(1);
    expect(fiberCuts[0]!.ponPort).toBe("GPON 0/1");
    expect(fiberCuts[0]!.details.offlineCount).toBe(3);

    const weakSig = afterOltSync.open.find((a) => a.oltId === oltId && a.alertType === "weak_signal");
    expect(weakSig).toBeTruthy();
    expect(weakSig!.severity).toBe("critical");

    const drop3db = afterOltSync.open.find((a) => a.oltId === oltId && a.alertType === "power_drop_3db");
    expect(drop3db).toBeTruthy();
    expect(Number(drop3db!.details.dropDb)).toBeGreaterThanOrEqual(3);

    const pwrOff = afterOltSync.open.find((a) => a.oltId === oltId && a.alertType === "power_off");
    expect(pwrOff).toBeTruthy();
    expect(pwrOff!.severity).toBe("warning");

    // 6c. All ONUs recover -> fiber_cut, weak_signal, power_drop_3db, power_off auto-resolve
    await call("POST", `/v1/merchant/olts/${oltId}/sync`, {
      reachable: true,
      readings: [
        { ponPort: "GPON 0/1", onuIndex: 1, status: "online", rawRxPower: -200, macAddress: "48:46:FB:00:00:01" },
        { ponPort: "GPON 0/1", onuIndex: 2, status: "online", rawRxPower: -200, macAddress: "48:46:FB:00:00:02" },
        { ponPort: "GPON 0/1", onuIndex: 3, status: "online", rawRxPower: -200, macAddress: "48:46:FB:00:00:03" },
        { ponPort: "GPON 0/1", onuIndex: 4, status: "online", rawRxPower: -200, macAddress: "48:46:FB:00:00:04" },
        { ponPort: "GPON 0/2", onuIndex: 1, status: "online", rawRxPower: -215, macAddress: "48:46:FB:00:00:05" },
        { ponPort: "GPON 0/2", onuIndex: 2, status: "online", rawRxPower: -220, macAddress: "48:46:FB:00:00:06" },
        { ponPort: "GPON 0/2", onuIndex: 3, status: "online", rawRxPower: -195, macAddress: "48:46:FB:00:00:07" },
      ],
    });
    const afterAllRecovered = (await call("GET", "/v1/merchant/alerts")).json as {
      open: { oltId: string }[];
      resolved: { alertType: string; oltId: string }[];
    };
    expect(afterAllRecovered.open.filter((a) => a.oltId === oltId)).toHaveLength(0);
    expect(afterAllRecovered.resolved.some((a) => a.oltId === oltId && a.alertType === "fiber_cut")).toBe(true);
    expect(afterAllRecovered.resolved.some((a) => a.oltId === oltId && a.alertType === "weak_signal")).toBe(true);
    expect(afterAllRecovered.resolved.some((a) => a.oltId === oltId && a.alertType === "power_drop_3db")).toBe(true);
    expect(afterAllRecovered.resolved.some((a) => a.oltId === oltId && a.alertType === "power_off")).toBe(true);
  });
});

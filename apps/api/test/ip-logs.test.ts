import net from "node:net";
import { generateKey } from "@isp/crypto";
import {
  archiveOldIpLogs,
  decodeRouterOsLength,
  encodeRouterOsSentence,
  pollRouterActiveSessions,
  seedDemoMerchant,
  tenantTx,
} from "@isp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { startTestDb, type TestDb } from "../../../packages/db/test/harness.js";

function startIpLogRouterServer(actives: { ".id": string; name: string; address: string; "caller-id": string; "bytes-in": string; "bytes-out": string; uptime: string }[]) {
  const server = net.createServer((sock) => {
    sock.on("error", () => {});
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
          if (cmd === "/ppp/active/print") {
            for (const a of actives) {
              sock.write(encodeRouterOsSentence([
                "!re",
                `=.id=${a[".id"]}`,
                `=name=${a.name}`,
                `=address=${a.address}`,
                `=caller-id=${a["caller-id"]}`,
                `=bytes-in=${a["bytes-in"]}`,
                `=bytes-out=${a["bytes-out"]}`,
                `=uptime=${a.uptime}`,
              ]));
            }
          }
          sock.write(encodeRouterOsSentence(["!done"]));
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

const actives = [
  { ".id": "*1", name: "user_active", address: "100.64.50.10", "caller-id": "AA:BB:CC:11:22:33", "bytes-in": "1000", "bytes-out": "2000", uptime: "5m" },
  { ".id": "*2", name: "user_due", address: "103.110.22.99", "caller-id": "AA:BB:CC:11:22:44", "bytes-in": "500", "bytes-out": "800", uptime: "2m" },
];

beforeAll(async () => {
  db = await startTestDb();
  kek = generateKey();
  seed = await seedDemoMerchant(db.admin, kek, {
    slug: "iplog-test",
    email: "owner@iplog.test",
    password: "Password!2026",
  });
  app = createApp({ sql: db.sql, kek, webOrigin: "http://localhost:3000", secureCookies: false });
  const login = await app.request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@iplog.test", password: "Password!2026" }),
  });
  token = ((await login.json()) as { token: string }).token;

  fakeServer = startIpLogRouterServer(actives);
  await new Promise<void>((r) => fakeServer.listen(0, "127.0.0.1", () => r()));
  routerPort = (fakeServer.address() as net.AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => fakeServer.close(() => r()));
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

describe("IP Log Server (BTRC) — Live Full Path, Direct/NAT Public IP, History, Reverse Search & Archiving", () => {
  it("enforces permission, tracks live->history with snapshots, logs reverse searches, and searches archived logs", async () => {
    // 0. Permission check: collector lacks iplog.view -> 403
    await call("POST", "/v1/merchant/employees", {
      name: "Collector IP",
      email: "col@iplog.test",
      password: "Password!2026",
      role: "collector",
    });
    const colTok = ((await call("POST", "/v1/auth/login", { email: "col@iplog.test", password: "Password!2026" })).json as { token: string }).token;
    expect((await call("GET", "/v1/merchant/ip-logs/live", undefined, colTok)).status).toBe(403);
    expect((await call("GET", "/v1/merchant/ip-logs/reverse?ip=1.1.1.1&at=2026-12-07T00:00:00Z", undefined, colTok)).status).toBe(403);

    // 1. Setup router with host/port/natPublicIp + link user_active to OLT ONU (leave user_due unmatched)
    const mk = await call("POST", "/v1/merchant/routers", {
      name: "BTRC-Router-1",
      host: "127.0.0.1",
      apiPort: routerPort,
      username: "admin",
      password: "pw",
      natPublicIp: "103.110.22.5",
    });
    expect(mk.status).toBe(201);
    const routerId = (mk.json as { id: string }).id;

    const olt = await call("POST", "/v1/merchant/olts", {
      name: "BTRC-OLT-1",
      host: "10.88.0.1",
      snmpPort: 161,
      snmpCommunity: "public",
      routerId,
    });
    const oltId = (olt.json as { id: string }).id;
    await call("POST", `/v1/merchant/olts/${oltId}/sync`, {
      reachable: true,
      readings: [{ ponPort: "GPON 0/1", onuIndex: 1, status: "online", macAddress: "AA:11:22:33:44:55" }],
    });
    const onus = ((await call("GET", `/v1/merchant/olts/${oltId}/onus`)).json as { items: { id: string }[] }).items;
    await call("POST", `/v1/merchant/olts/onus/${onus[0]!.id}/link`, { clientId: seed.clientIds.active });

    // 2. Poll router active sessions -> both sessions appear in live with full path snapshots
    const pollTime1 = new Date("2026-12-07T10:00:00Z");
    await tenantTx(db.sql, { tenantId: seed.tenantId }, (tx) =>
      pollRouterActiveSessions(tx, seed.tenantId, routerId, kek, pollTime1),
    );

    const liveRes = (await call("GET", "/v1/merchant/ip-logs/live")).json as {
      summary: { activeSessionsNow: number; ipsInUse: number; publicIpsInUse: number };
      items: {
        pppoeUsername: string;
        assignedIp: string;
        publicIp: string | null;
        publicIpMode: string | null;
        routerName: string | null;
        oltName: string | null;
        ponPort: string | null;
      }[];
    };
    expect(liveRes.summary.activeSessionsNow).toBe(2);
    expect(liveRes.summary.ipsInUse).toBe(2);
    expect(liveRes.summary.publicIpsInUse).toBe(2);

    const activeNat = liveRes.items.find((x) => x.pppoeUsername === "user_active")!;
    expect(activeNat.assignedIp).toBe("100.64.50.10");
    expect(activeNat.publicIp).toBe("103.110.22.5");
    expect(activeNat.publicIpMode).toBe("nat");
    expect(activeNat.routerName).toBe("BTRC-Router-1");
    expect(activeNat.oltName).toBe("BTRC-OLT-1");
    expect(activeNat.ponPort).toBe("GPON 0/1");

    const dueDirect = liveRes.items.find((x) => x.pppoeUsername === "user_due")!;
    expect(dueDirect.assignedIp).toBe("103.110.22.99");
    expect(dueDirect.publicIp).toBe("103.110.22.99");
    expect(dueDirect.publicIpMode).toBe("direct");
    expect(dueDirect.oltName).toBeNull();
    expect(dueDirect.ponPort).toBeNull();

    // Neither active session may appear in ended history yet
    const histBefore = (await call("GET", "/v1/merchant/ip-logs/history")).json as { total: number };
    expect(histBefore.total).toBe(0);

    // 3. Disconnect user_active from router -> poll again -> moves to history; change router NAT IP -> history stays unchanged!
    actives.splice(0, 1);
    actives[0]!.uptime = "32m"; // the other login simply went on
    const pollTime2 = new Date("2026-12-07T10:30:00Z");
    await tenantTx(db.sql, { tenantId: seed.tenantId }, (tx) =>
      pollRouterActiveSessions(tx, seed.tenantId, routerId, kek, pollTime2),
    );
    await call("PATCH", `/v1/merchant/routers/${routerId}`, { natPublicIp: "103.222.99.9" });

    const liveAfter = (await call("GET", "/v1/merchant/ip-logs/live")).json as { summary: { activeSessionsNow: number }; items: { pppoeUsername: string }[] };
    expect(liveAfter.summary.activeSessionsNow).toBe(1);
    expect(liveAfter.items.some((x) => x.pppoeUsername === "user_active")).toBe(false);

    const histAfter = (await call("GET", "/v1/merchant/ip-logs/history")).json as {
      total: number;
      items: { pppoeUsername: string; publicIp: string; publicIpMode: string; oltName: string; ponPort: string }[];
    };
    expect(histAfter.total).toBe(1);
    expect(histAfter.items[0]!.pppoeUsername).toBe("user_active");
    expect(histAfter.items[0]!.publicIp).toBe("103.110.22.5"); // immutable snapshot!
    expect(histAfter.items[0]!.publicIpMode).toBe("nat");
    expect(histAfter.items[0]!.oltName).toBe("BTRC-OLT-1");

    // 4. Reverse search against Assigned IP, Public NAT IP, outside window, and verify Activity Log entry
    const revNat = (await call("GET", "/v1/merchant/ip-logs/reverse?ip=103.110.22.5&at=2026-12-07T10:15:00Z")).json as {
      items: { pppoeUsername: string; matchedOn: string }[];
    };
    expect(revNat.items).toHaveLength(1);
    expect(revNat.items[0]!.pppoeUsername).toBe("user_active");
    expect(revNat.items[0]!.matchedOn).toBe("public");

    const revMiss = (await call("GET", "/v1/merchant/ip-logs/reverse?ip=103.110.22.5&at=2026-12-07T11:00:00Z")).json as {
      items: unknown[];
    };
    expect(revMiss.items).toHaveLength(0);

    const actLogs = (await call("GET", "/v1/merchant/activity")).json as { items: { action: string }[] };
    expect(actLogs.items.some((x) => x.action === "iplog.reverse_search")).toBe(true);

    // 5. Archiving preserves searchability in both History and Reverse Search
    await call("POST", "/v1/merchant/ip-logs/sessions", {
      routerId,
      pppoeUsername: "user_active",
      assignedIp: "100.64.88.77",
      startedAt: "2026-01-10T08:00:00Z",
      endedAt: "2026-01-10T09:00:00Z",
    });
    const archivedCount = await tenantTx(db.sql, { tenantId: seed.tenantId }, (tx) =>
      archiveOldIpLogs(tx, seed.tenantId, 90),
    );
    expect(archivedCount).toBe(1);

    const histWithArch = (await call("GET", "/v1/merchant/ip-logs/history?q=100.64.88.77")).json as {
      items: { archived: boolean; assignedIp: string }[];
    };
    expect(histWithArch.items).toHaveLength(1);
    expect(histWithArch.items[0]!.archived).toBe(true);

    const revArch = (await call("GET", "/v1/merchant/ip-logs/reverse?ip=100.64.88.77&at=2026-01-10T08:30:00Z")).json as {
      items: { archived: boolean; pppoeUsername: string }[];
    };
    expect(revArch.items).toHaveLength(1);
    expect(revArch.items[0]!.archived).toBe(true);

    // Delete endpoint does not exist
    expect((await call("DELETE", "/v1/merchant/ip-logs/1")).status).toBe(404);
  });
});

import { decrypt } from "@isp/crypto";
import { raiseOrUpdateNetworkAlert, resolveOltConnectivityAlert } from "./alerts.js";
import { markOltOnusUnknown } from "./live-status.js";
import { getRouterOpts } from "./mikrotik-service.js";
import { syncOltOnus } from "./network.js";
import { OltReadError, readOltOnus, type OltDriverKey, type OltReadResult } from "./olt-drivers.js";
import { isPrivateIpv4, lookUpOltBehindRouter, type OltRouter } from "./olt-via-router.js";
import { unwrapDekFromMaster } from "./seed-helpers.js";
import { probeOltStaged, type StagedOltProbeResult } from "./snmp.js";
import { tenantTx, type Sql, type Tx } from "./tenant.js";

export interface OltAccess {
  id: string;
  name: string;
  host: string;
  port: number;
  method: "auto" | "snmp" | "telnet";
  username?: string;
  password?: string;
  community: string;
  driver: OltDriverKey | null;
  /** the MikroTik it sits behind, asked for help when the OLT's own address is out of reach */
  router?: OltRouter | null;
}

/** Login of the MikroTik an OLT is under; null when it is not usable. */
export async function loadOltRouter(tx: Tx, tenantId: string, kek: Buffer, routerId: string): Promise<OltRouter | null> {
  const [r] = await tx<{ name: string }[]>`
    SELECT name FROM routers WHERE id = ${routerId} AND tenant_id = ${tenantId} AND password_enc IS NOT NULL`;
  return r ? { name: r.name, opts: await getRouterOpts(tx, tenantId, routerId, kek) } : null;
}

export interface OltReading {
  probe: StagedOltProbeResult;
  read: OltReadResult | null;
  readError: { reasonKey: string; message: string } | null;
}

/** Login details of one OLT, or of every OLT the scheduler may contact. */
export async function loadOltAccess(tx: Tx, tenantId: string, kek: Buffer, oltId?: string): Promise<OltAccess[]> {
  const rows = await tx<{
    id: string;
    name: string;
    host: string;
    snmp_port: number;
    connection_method: "auto" | "snmp" | "telnet" | null;
    username: string | null;
    snmp_community_enc: Buffer | null;
    password_enc: Buffer | null;
    driver: string;
    router_id: string | null;
  }[]>`
    SELECT id, name, host, snmp_port, connection_method, username, snmp_community_enc, password_enc, driver, router_id
    FROM olts
    WHERE tenant_id = ${tenantId}
      AND (${oltId ?? null}::uuid IS NULL OR id = ${oltId ?? null})
      AND (${oltId ?? null}::uuid IS NOT NULL OR consecutive_auth_failures = 0)`;
  if (rows.length === 0) return [];
  const dek = await unwrapDekFromMaster(tx, tenantId, kek);
  const routers = new Map<string, OltRouter | null>();
  for (const o of rows) {
    if (o.router_id && isPrivateIpv4(o.host) && !routers.has(o.router_id)) {
      routers.set(o.router_id, await loadOltRouter(tx, tenantId, kek, o.router_id));
    }
  }
  return rows.map((o) => ({
    id: o.id,
    name: o.name,
    host: o.host,
    port: o.snmp_port,
    method: o.connection_method ?? "auto",
    username: o.username ?? undefined,
    password: o.password_enc ? decrypt(o.password_enc, dek).toString("utf8") : undefined,
    community: o.snmp_community_enc ? decrypt(o.snmp_community_enc, dek).toString("utf8") : "public",
    driver: o.driver === "auto" ? null : (o.driver as OltDriverKey),
    router: o.router_id ? (routers.get(o.router_id) ?? null) : null,
  }));
}

/**
 * A private address cannot be reached from our server. Its MikroTik often already forwards a public port
 * to the OLT, so ask it, try that address, and otherwise say exactly what is missing.
 */
async function probeThroughRouter(
  a: Omit<OltAccess, "id" | "name">,
  router: OltRouter,
  failed: StagedOltProbeResult,
  timeoutMs: number,
): Promise<StagedOltProbeResult> {
  const fail = (reasonKey: string, detail: string): StagedOltProbeResult => ({
    ...failed,
    reasonKey,
    detail,
    stages: { ...failed.stages, reachable: { ok: reasonKey === "olt_no_snmp_answer", detail }, auth: { ok: false, detail } },
  });
  let seen;
  try {
    seen = await lookUpOltBehindRouter(router, a.host);
  } catch {
    return failed;
  }
  // The port that was typed is often the forwarded one, so try it first.
  const forwards = seen.forwards.sort((x, y) => Number(y.port === a.port) - Number(x.port === a.port)).slice(0, 3);
  for (const f of forwards) {
    const probe = await probeOltStaged({ ...f, method: "snmp", community: a.community, timeoutMs });
    if (probe.ok) return { ...probe, foundAt: f };
  }
  if (!seen.alive) return fail("olt_router_no_ping", `${router.name} cannot reach ${a.host} either`);
  if (forwards.length === 0) return fail("olt_needs_forward", `${a.host} is on, but ${router.name} has no UDP forward to its port 161`);
  return fail("olt_no_snmp_answer", `${a.host} is on, but does not answer this SNMP community`);
}

/** Talk to the OLT. Never call this inside a transaction: a slow OLT would hold a database connection. */
export async function readOlt(
  a: Omit<OltAccess, "id" | "name">,
  timing: { timeoutMs?: number; deadlineMs?: number } = {},
): Promise<OltReading> {
  const timeoutMs = timing.timeoutMs ?? 2500;
  let probe = await probeOltStaged({
    host: a.host,
    port: a.port,
    method: a.method,
    username: a.username,
    password: a.password,
    community: a.community,
    timeoutMs,
  });
  if (!probe.ok && probe.reasonKey === "unreachable" && a.method !== "telnet" && a.router && isPrivateIpv4(a.host)) {
    probe = await probeThroughRouter(a, a.router, probe, timeoutMs);
  }
  if (!probe.ok) return { probe, read: null, readError: null };
  if (probe.methodUsed !== "snmp") {
    const message = "Login works over Telnet, but the ONU list is read over SNMP. Turn on SNMP v2c on the OLT.";
    probe.stages.onus = { ok: false, count: 0, detail: message };
    return { probe, read: null, readError: { reasonKey: "needs_snmp", message } };
  }
  try {
    const read = await readOltOnus({
      host: probe.foundAt?.host ?? a.host,
      port: probe.foundAt?.port ?? a.port,
      community: a.community,
      driver: a.driver,
      sysObjectId: probe.sysObjectId,
      sysDescr: probe.sysDescr,
      timeoutMs,
      deadlineMs: timing.deadlineMs ?? 90_000,
    });
    const online = read.onus.filter((o) => o.status === "online").length;
    probe.brand = read.brand;
    probe.ponType = read.ponType;
    probe.verified = true;
    probe.onuCount = read.onus.length;
    probe.stages.onus = { ok: true, count: read.onus.length, detail: `${online} online` };
    return { probe, read, readError: null };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    probe.stages.onus = { ok: false, count: 0, detail: message };
    return { probe, read: null, readError: { reasonKey: e instanceof OltReadError ? e.reasonKey : "onu_read_failed", message } };
  }
}

export interface OltApplyResult {
  ok: boolean;
  status: "online" | "offline" | "failed";
  reasonKey: string | null;
  error: string | null;
  brand: string;
  driver: OltDriverKey | null;
  found: number;
  newCount: number;
  goneCount: number;
  syncedAt: string;
}

/** Save what the OLT said. An OLT that could not be read keeps its last known ONUs, but not their up/down state. */
export async function applyOltReading(tx: Tx, tenantId: string, olt: Pick<OltAccess, "id" | "name" | "host">, r: OltReading): Promise<OltApplyResult> {
  const { probe, read, readError } = r;
  const base = { brand: probe.brand, driver: read?.driver ?? null, found: 0, newCount: 0, goneCount: 0, syncedAt: new Date().toISOString() };

  if (!probe.ok) {
    const authFail = probe.reasonKey === "bad_credentials";
    const error = probe.detail ?? (authFail ? "Login failed" : "Unreachable");
    if (!authFail) await syncOltOnus(tx, tenantId, olt.id, false, []);
    await tx`
      UPDATE olts
      SET status = ${authFail ? "failed" : "offline"},
          consecutive_auth_failures = consecutive_auth_failures + ${authFail ? 1 : 0},
          last_sync_at = now(), last_sync_status = 'failed', last_sync_error = ${error}
      WHERE id = ${olt.id}`;
    if (authFail) {
      await markOltOnusUnknown(tx, olt.id);
      await tx`
        INSERT INTO olt_alerts (tenant_id, olt_id, alert_type, message_key, details)
        VALUES (${tenantId}, ${olt.id}, 'login_failed', 'olt_login_failed', ${tx.json({ error } as unknown as never)})`;
      await raiseOrUpdateNetworkAlert(tx, {
        tenantId,
        category: "olt",
        alertType: "login_failed",
        severity: "critical",
        dedupKey: `olt:${olt.id}:connectivity`,
        oltId: olt.id,
        deviceName: olt.name,
        deviceIp: olt.host,
        reasonKey: "olt_login_failed",
        reasonText: error,
        details: { error },
      });
    }
    return { ...base, ok: false, status: authFail ? "failed" : "offline", reasonKey: probe.reasonKey ?? "unreachable", error };
  }

  await tx`
    UPDATE olts
    SET status = 'online',
        host = ${probe.foundAt?.host ?? olt.host},
        snmp_port = COALESCE(${probe.foundAt?.port ?? null}, snmp_port),
        sys_object_id = COALESCE(${probe.sysObjectId}, sys_object_id),
        sys_descr = COALESCE(${probe.sysDescr}, sys_descr),
        brand = ${probe.brand}, pon_type = ${probe.ponType},
        detected_driver = COALESCE(${read?.driver ?? null}, detected_driver),
        consecutive_auth_failures = 0, last_sync_at = now(),
        last_sync_status = ${read ? "done" : "failed"}, last_sync_error = ${readError?.message ?? null}
    WHERE id = ${olt.id}`;
  await resolveOltConnectivityAlert(tx, tenantId, olt.id);
  if (!read) {
    return { ...base, ok: false, status: "online", reasonKey: readError?.reasonKey ?? "onu_read_failed", error: readError?.message ?? null };
  }
  const res = await syncOltOnus(tx, tenantId, olt.id, true, read.onus, { brand: read.brand, ponType: read.ponType, fullRead: true });
  return { ...base, ok: true, status: "online", reasonKey: null, error: null, brand: read.brand, found: res.found, newCount: res.newCount, goneCount: res.goneCount };
}

/** Scheduled poll. OLTs locked by a wrong login wait until someone fixes the password. */
export async function pollTenantOlts(sql: Sql, tenantId: string, kek: Buffer, concurrency = 4) {
  const olts = await tenantTx(sql, { tenantId }, (tx) => loadOltAccess(tx, tenantId, kek));
  const results: { id: string; ok: boolean; reasonKey?: string }[] = [];
  let next = 0;
  const worker = async () => {
    while (next < olts.length) {
      const olt = olts[next++]!;
      try {
        const reading = await readOlt(olt);
        const r = await tenantTx(sql, { tenantId }, (tx) => applyOltReading(tx, tenantId, olt, reading));
        results.push({ id: olt.id, ok: r.ok, ...(r.reasonKey ? { reasonKey: r.reasonKey } : {}) });
      } catch (e) {
        // One bad OLT must not stop the others.
        console.error(`olt poll failed for ${olt.id}`, e);
        results.push({ id: olt.id, ok: false, reasonKey: "sync_error" });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, olts.length) }, worker));
  return results;
}

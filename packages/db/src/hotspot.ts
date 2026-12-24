import { randomInt } from "node:crypto";
import { decrypt, encrypt, sha256Hex } from "@isp/crypto";
import { dhakaToday } from "@isp/domain";
import { appendActivity } from "./ledger.js";
import { getRouterOpts } from "./mikrotik-service.js";
import { parseRouterOsUptimeMs } from "./online-sessions.js";
import { RouterOsError, withRouterOs, type RouterConnectOpts, type RouterOsClient } from "./routeros-api.js";
import { unwrapDekFromMaster } from "./seed-helpers.js";
import { tenantTx, type Sql, type Tx } from "./tenant.js";

/* ───────── Voucher codes ───────── */

/** No 0/O, 1/I/L: a code is read off paper and typed on a phone. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const VOUCHER_CODE_LENGTH = 8;
export const newHotspotCode = (length = VOUCHER_CODE_LENGTH) => Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
export const hotspotCodeHash = (tenantId: string, code: string) => sha256Hex(`hotspot:${tenantId}:${code}`);
export const maskHotspotCode = (tail: string) => `•••••${tail}`;

/* ───────── Talking to the MikroTik ───────── */

const isTrue = (v: string | undefined) => v === "true" || v === "yes";
const rate = (mbps: number) => (Number.isInteger(mbps) ? `${mbps}M` : `${Math.round(mbps * 1000)}k`);
/** RouterOS writes this as rx/tx seen from the router, so the customer's upload comes first. */
export const hotspotRateLimit = (p: { upMbps: number; downMbps: number }) => `${rate(p.upMbps)}/${rate(p.downMbps)}`;

/** Our users carry their row id in the comment; anyone else's user on the router is never changed. */
const TAG = "ISP:";
const NO_MAC = "00:00:00:00:00:00";

export type HotspotReason = RouterOsError["reasonKey"] | "name_taken";
const reasonOf = (e: unknown): string => (e instanceof RouterOsError ? e.reasonKey : "unreachable");

export interface HotspotServerRow { name: string; interface: string | null; addressPool: string | null; profile: string | null; dnsName: string | null; disabled: boolean }
export interface HotspotActiveRow {
  id: string; user: string; address: string | null; mac: string | null; server: string | null;
  uptimeSeconds: number; bytesIn: number; bytesOut: number;
}
export type HotspotLive =
  | { ok: true; servers: HotspotServerRow[]; userProfiles: { name: string; rateLimit: string | null; sharedUsers: string | null }[]; userCount: number; active: HotspotActiveRow[] }
  | { ok: false; reasonKey: string };

const readActive = async (api: RouterOsClient): Promise<HotspotActiveRow[]> =>
  (await api.command(["/ip/hotspot/active/print"])).filter((a) => a[".id"] && a["user"]).map((a) => ({
    id: a[".id"]!,
    user: a["user"]!,
    address: a["address"] ?? null,
    mac: a["mac-address"] ?? null,
    server: a["server"] ?? null,
    uptimeSeconds: Math.round(parseRouterOsUptimeMs(a["uptime"]) / 1000),
    bytesIn: Number(a["bytes-in"] ?? 0),
    bytesOut: Number(a["bytes-out"] ?? 0),
  }));

/** What the router says right now. A router that does not answer gives a reason, never numbers. */
export async function readHotspotLive(opts: RouterConnectOpts, want: "all" | "active" = "all"): Promise<HotspotLive> {
  try {
    return await withRouterOs({ ...opts, timeoutMs: 5000 }, async (api) => {
      const active = await readActive(api);
      if (want === "active") return { ok: true as const, servers: [], userProfiles: [], userCount: 0, active };
      const servers = await api.command(["/ip/hotspot/print"]);
      const profiles = await api.command(["/ip/hotspot/profile/print"]);
      const users = await api.command(["/ip/hotspot/user/print", "=.proplist=.id"]);
      const userProfiles = await api.command(["/ip/hotspot/user/profile/print"]);
      const dns = new Map(profiles.map((p) => [p["name"], p["dns-name"] || null]));
      return {
        ok: true as const,
        servers: servers.map((s) => ({
          name: s["name"] ?? "",
          interface: s["interface"] ?? null,
          addressPool: s["address-pool"] ?? null,
          profile: s["profile"] ?? null,
          dnsName: dns.get(s["profile"]) ?? null,
          disabled: isTrue(s["disabled"]),
        })),
        userProfiles: userProfiles.map((p) => ({ name: p["name"] ?? "", rateLimit: p["rate-limit"] || null, sharedUsers: p["shared-users"] ?? null })),
        userCount: users.length,
        active,
      };
    });
  } catch (e) {
    return { ok: false, reasonKey: reasonOf(e) };
  }
}

/** Ends one login. The cookie goes too, or the phone would sign itself straight back in. */
export async function kickHotspotUser(opts: RouterConnectOpts, user: string, activeId?: string): Promise<{ ok: true; removed: number } | { ok: false; reasonKey: string }> {
  try {
    return await withRouterOs({ ...opts, timeoutMs: 5000 }, async (api) => {
      const rows = (await api.command(["/ip/hotspot/active/print", `?user=${user}`])).filter((r) => r["user"] === user && r[".id"] && (!activeId || r[".id"] === activeId));
      const macs = new Set(rows.map((r) => r["mac-address"]).filter(Boolean));
      const cookies = await api.command(["/ip/hotspot/cookie/print", `?user=${user}`]).catch(() => []);
      for (const c of cookies) if (c[".id"] && c["user"] === user && (!c["mac-address"] || macs.has(c["mac-address"]))) await api.command(["/ip/hotspot/cookie/remove", `=.id=${c[".id"]}`]).catch(() => []);
      for (const r of rows) await api.command(["/ip/hotspot/active/remove", `=.id=${r[".id"]}`]);
      return { ok: true as const, removed: rows.length };
    });
  } catch (e) {
    return { ok: false, reasonKey: reasonOf(e) };
  }
}

/* ───────── Sending what is waiting ───────── */

interface WantedUser {
  table: "voucher" | "client";
  id: string;
  rev: number;
  /** on = can log in; off = kept but blocked; gone = not on the router */
  want: "on" | "off" | "gone";
  name: string;
  password: string;
  profile: string;
  wasPushed: boolean;
  limitUptimeMinutes: number;
  limitBytes: number;
  mac: string | null;
  resetUsage: boolean;
}
interface WantedProfile { packageId: string; rev: number; name: string; rateLimit: string; sharedUsers: number }
interface Watched { id: string; name: string }
interface Usage { id: string; uptimeSeconds: number; bytes: number; exhaustedBy: { uptimeSeconds: number; bytes: number } }

const MB = 1024 * 1024;
const PUSH_BATCH = 1000;

async function loadWork(tx: Tx, tenantId: string, routerId: string, kek: Buffer, withUsage: boolean) {
  const opts = await getRouterOpts(tx, tenantId, routerId, kek);
  const dek = await unwrapDekFromMaster(tx, tenantId, kek);
  const open = (b: Buffer) => decrypt(b, dek).toString("utf8");
  const vouchers = await tx<{ id: string; rev: number; status: string; code_enc: Buffer; profile_name: string; pushed: boolean; validity_minutes: number; data_limit_mb: number | null }[]>`
    SELECT v.id, v.push_rev AS rev, v.status, v.code_enc, p.profile_name, v.pushed_at IS NOT NULL AS pushed, v.validity_minutes, v.data_limit_mb
    FROM hotspot_vouchers v JOIN hotspot_packages p ON p.id = v.package_id
    WHERE v.tenant_id = ${tenantId} AND v.router_id = ${routerId} AND v.push_state = 'pending'
    ORDER BY v.created_at, v.serial LIMIT ${PUSH_BATCH}`;
  const clients = await tx<{ id: string; rev: number; status: string; deleted: boolean; username: string; password_enc: Buffer; profile_name: string; pushed: boolean; data_limit_mb: number | null; mac: string | null; reset_usage: boolean }[]>`
    SELECT c.id, c.push_rev AS rev, c.status, c.deleted_at IS NOT NULL AS deleted, c.username, c.password_enc, p.profile_name,
           c.pushed_at IS NOT NULL AS pushed, p.data_limit_mb, c.mac, c.reset_usage
    FROM hotspot_clients c JOIN hotspot_packages p ON p.id = c.package_id
    WHERE c.tenant_id = ${tenantId} AND c.router_id = ${routerId} AND c.push_state = 'pending'
    ORDER BY c.created_at LIMIT ${PUSH_BATCH}`;
  const users: WantedUser[] = [
    ...clients.map((c): WantedUser => ({
      table: "client", id: c.id, rev: c.rev, want: c.deleted ? "gone" : c.status === "active" ? "on" : "off",
      name: c.username, password: open(c.password_enc), profile: c.profile_name, wasPushed: c.pushed,
      limitUptimeMinutes: 0, limitBytes: (c.data_limit_mb ?? 0) * MB, mac: c.mac, resetUsage: c.reset_usage,
    })),
    ...vouchers.map((v): WantedUser => {
      const code = open(v.code_enc);
      return {
        table: "voucher", id: v.id, rev: v.rev, want: v.status === "expired" ? "gone" : v.status === "disabled" ? "off" : "on",
        name: code, password: code, profile: v.profile_name, wasPushed: v.pushed,
        limitUptimeMinutes: v.validity_minutes, limitBytes: (v.data_limit_mb ?? 0) * MB, mac: null, resetUsage: false,
      };
    }),
  ].sort((a, b) => Number(b.want === "gone") - Number(a.want === "gone")); // a freed name can be taken again in the same round

  // Every package used by a waiting user gets a row here, so a profile is known to be on this router or still waiting.
  await tx`
    INSERT INTO hotspot_profile_pushes (tenant_id, package_id, router_id)
    SELECT DISTINCT ${tenantId}::uuid, x.package_id, ${routerId}::uuid FROM (
      SELECT package_id FROM hotspot_vouchers WHERE tenant_id = ${tenantId} AND router_id = ${routerId} AND push_state = 'pending' AND status IN ('unused', 'active')
      UNION SELECT package_id FROM hotspot_clients WHERE tenant_id = ${tenantId} AND router_id = ${routerId} AND push_state = 'pending' AND deleted_at IS NULL
    ) x ON CONFLICT DO NOTHING`;
  const profiles = await tx<{ package_id: string; rev: number; profile_name: string; up: string; down: string; shared_users: number }[]>`
    SELECT h.package_id, h.push_rev AS rev, p.profile_name, p.up_mbps AS up, p.down_mbps AS down, p.shared_users
    FROM hotspot_profile_pushes h JOIN hotspot_packages p ON p.id = h.package_id
    WHERE h.tenant_id = ${tenantId} AND h.router_id = ${routerId}
      AND (h.push_state = 'pending' OR p.profile_name = ANY(${[...new Set(users.filter((u) => u.want !== "gone").map((u) => u.profile))]}::text[]))`;

  const watch = withUsage
    ? await tx<{ id: string; code_enc: Buffer; validity_minutes: number; data_limit_mb: number | null }[]>`
        SELECT id, code_enc, validity_minutes, data_limit_mb FROM hotspot_vouchers
        WHERE tenant_id = ${tenantId} AND router_id = ${routerId} AND status IN ('unused', 'active') AND pushed_at IS NOT NULL`
    : [];
  const watchClients = withUsage
    ? await tx<Watched[]>`
        SELECT id, username AS name FROM hotspot_clients
        WHERE tenant_id = ${tenantId} AND router_id = ${routerId} AND deleted_at IS NULL AND status = 'active' AND pushed_at IS NOT NULL`
    : [];
  return {
    opts,
    users,
    profiles: profiles.map((p): WantedProfile => ({
      packageId: p.package_id, rev: p.rev, name: p.profile_name, sharedUsers: p.shared_users,
      rateLimit: hotspotRateLimit({ upMbps: Number(p.up), downMbps: Number(p.down) }),
    })),
    watchVouchers: watch.map((v) => ({ id: v.id, name: open(v.code_enc), limitSeconds: v.validity_minutes * 60, limitBytes: (v.data_limit_mb ?? 0) * MB })),
    watchClients,
  };
}

interface Outcome { id: string; rev: number; error: string | null }

async function sendUsers(api: RouterOsClient, users: WantedUser[], profileOk: Set<string>): Promise<Outcome[]> {
  if (users.length === 0) return [];
  const onRouter = new Map((await api.command(["/ip/hotspot/user/print", "=.proplist=.id,name,comment"])).map((u) => [u["name"], u]));
  let active: HotspotActiveRow[] | null = null;
  const out: Outcome[] = [];
  for (const u of users) {
    const tag = `${TAG}${u.id}`;
    const done = (error: string | null) => out.push({ id: u.id, rev: u.rev, error });
    try {
      const have = onRouter.get(u.name);
      const comment = have?.["comment"] ?? "";
      const ours = !!have && (comment.startsWith(tag) || (u.wasPushed && !comment.startsWith(TAG)));
      if (u.want === "gone") {
        if (ours) {
          await api.command(["/ip/hotspot/user/remove", `=.id=${have[".id"]}`]);
          onRouter.delete(u.name);
        }
      } else if (have && !ours) {
        done("name_taken");
        continue;
      } else if (u.want === "off" && !have) {
        // Nothing to block.
      } else {
        if (u.want === "on" && !profileOk.has(u.profile)) {
          done("command_failed");
          continue;
        }
        const fields = [
          `=password=${u.password}`,
          ...(profileOk.has(u.profile) ? [`=profile=${u.profile}`] : []),
          `=limit-uptime=${u.limitUptimeMinutes}m`,
          `=limit-bytes-total=${u.limitBytes}`,
          `=mac-address=${u.mac ?? NO_MAC}`,
          `=comment=${tag}`,
          `=disabled=${u.want === "on" ? "no" : "yes"}`,
        ];
        if (have) {
          await api.command(["/ip/hotspot/user/set", `=.id=${have[".id"]}`, ...fields]);
          if (u.resetUsage) await api.command(["/ip/hotspot/user/reset-counters", `=.id=${have[".id"]}`]);
        } else {
          await api.command(["/ip/hotspot/user/add", `=name=${u.name}`, ...fields]);
        }
      }
      // Blocking a user does not end a login that is already open.
      if (u.want !== "on" && ours) {
        active ??= await readActive(api);
        for (const a of active.filter((x) => x.user === u.name)) await api.command(["/ip/hotspot/active/remove", `=.id=${a.id}`]);
      }
      done(null);
    } catch (e) {
      if (!(e instanceof RouterOsError) || e.reasonKey !== "command_failed") throw e; // the line dropped: the rest stay waiting
      done("command_failed");
    }
  }
  return out;
}

async function sendProfiles(api: RouterOsClient, profiles: WantedProfile[]): Promise<{ ok: Set<string>; out: Outcome[] }> {
  const ok = new Set<string>();
  const out: Outcome[] = [];
  if (profiles.length === 0) return { ok, out };
  const onRouter = new Map((await api.command(["/ip/hotspot/user/profile/print"])).map((p) => [p["name"], p]));
  for (const p of profiles) {
    try {
      const have = onRouter.get(p.name);
      const fields = [`=rate-limit=${p.rateLimit}`, `=shared-users=${p.sharedUsers}`];
      if (!have) await api.command(["/ip/hotspot/user/profile/add", `=name=${p.name}`, ...fields]);
      else if (have["rate-limit"] !== p.rateLimit || have["shared-users"] !== String(p.sharedUsers)) await api.command(["/ip/hotspot/user/profile/set", `=.id=${have[".id"]}`, ...fields]);
      ok.add(p.name);
      out.push({ id: p.packageId, rev: p.rev, error: null });
    } catch (e) {
      if (!(e instanceof RouterOsError) || e.reasonKey !== "command_failed") throw e;
      out.push({ id: p.packageId, rev: p.rev, error: "command_failed" });
    }
  }
  return { ok, out };
}

const columns = (rows: Outcome[]) => [rows.map((r) => r.id), rows.map((r) => r.rev), rows.map((r) => r.error)] as const;

export interface HotspotPushResult { ok: boolean; reasonKey: string | null; pushed: number; failed: number }

/**
 * Brings one MikroTik in line with the software, and (with `usage`) reads back who has used what.
 * The router is spoken to between two short transactions, so no row stays locked while it answers. A row that
 * was changed again in the meantime has a newer push_rev and simply stays waiting for the next round.
 */
export async function syncHotspotRouter(sql: Sql, tenantId: string, kek: Buffer, routerId: string, o: { usage?: boolean; now?: Date } = {}): Promise<HotspotPushResult> {
  const now = o.now ?? new Date();
  const ctx = { tenantId };
  let work: Awaited<ReturnType<typeof loadWork>>;
  const waitWith = async (reasonKey: string) => {
    await tenantTx(sql, ctx, async (tx) => {
      await tx`UPDATE hotspot_vouchers SET push_error = ${reasonKey} WHERE tenant_id = ${tenantId} AND router_id = ${routerId} AND push_state = 'pending' AND push_error IS DISTINCT FROM ${reasonKey}`;
      await tx`UPDATE hotspot_clients SET push_error = ${reasonKey} WHERE tenant_id = ${tenantId} AND router_id = ${routerId} AND push_state = 'pending' AND push_error IS DISTINCT FROM ${reasonKey}`;
      await tx`UPDATE hotspot_profile_pushes SET push_error = ${reasonKey} WHERE tenant_id = ${tenantId} AND router_id = ${routerId} AND push_state = 'pending' AND push_error IS DISTINCT FROM ${reasonKey}`;
    });
    return { ok: false, reasonKey, pushed: 0, failed: 0 };
  };
  try {
    work = await tenantTx(sql, ctx, (tx) => loadWork(tx, tenantId, routerId, kek, !!o.usage));
  } catch (e) {
    if (e instanceof RouterOsError) return waitWith(e.reasonKey);
    throw e;
  }
  const watching = work.watchVouchers.length + work.watchClients.length > 0;
  if (work.users.length + work.profiles.length === 0 && !watching) return { ok: true, reasonKey: null, pushed: 0, failed: 0 };

  let sent: { profiles: Outcome[]; users: Outcome[]; vouchers: Usage[]; clients: { id: string; bytes: number }[] };
  try {
    sent = await withRouterOs({ ...work.opts, timeoutMs: 5000 }, async (api) => {
      const p = await sendProfiles(api, work.profiles);
      const users = await sendUsers(api, work.users, p.ok);
      if (!watching) return { profiles: p.out, users, vouchers: [], clients: [] };
      const known = new Map((await api.command(["/ip/hotspot/user/print", "=.proplist=.id,name,comment,uptime,bytes-in,bytes-out"])).map((u) => [u["name"], u]));
      const live = new Map<string, HotspotActiveRow>();
      for (const a of await readActive(api)) if ((live.get(a.user)?.uptimeSeconds ?? -1) < a.uptimeSeconds) live.set(a.user, a);
      const read = (w: Watched) => {
        const u = known.get(w.name);
        if (!u || !(u["comment"] ?? "").startsWith(`${TAG}${w.id}`)) return null;
        const seconds = Math.round(parseRouterOsUptimeMs(u["uptime"]) / 1000);
        const bytes = Number(u["bytes-in"] ?? 0) + Number(u["bytes-out"] ?? 0);
        const a = live.get(w.name);
        return { id: w.id, uptimeSeconds: Math.max(seconds, a?.uptimeSeconds ?? 0), bytes: Math.max(bytes, a ? a.bytesIn + a.bytesOut : 0), exhaustedBy: { uptimeSeconds: seconds, bytes } };
      };
      return {
        profiles: p.out,
        users,
        vouchers: work.watchVouchers.map(read).filter((x): x is Usage => !!x),
        clients: work.watchClients.map(read).filter((x): x is Usage => !!x),
      };
    });
  } catch (e) {
    return waitWith(reasonOf(e));
  }

  const isVoucher = new Set(work.users.filter((u) => u.table === "voucher").map((u) => u.id));
  const [vId, vRev, vErr] = columns(sent.users.filter((u) => isVoucher.has(u.id)));
  const [cId, cRev, cErr] = columns(sent.users.filter((u) => !isVoucher.has(u.id)));
  const [pId, pRev, pErr] = columns(sent.profiles);
  const limits = new Map(work.watchVouchers.map((v) => [v.id, v]));
  const used = sent.vouchers.filter((v) => v.uptimeSeconds > 0 || v.bytes > 0);
  const spent = used.filter((v) => {
    const l = limits.get(v.id)!;
    return v.exhaustedBy.uptimeSeconds >= l.limitSeconds || (l.limitBytes > 0 && v.exhaustedBy.bytes >= l.limitBytes);
  });
  await tenantTx(sql, ctx, async (tx) => {
    if (vId.length) await tx`
      UPDATE hotspot_vouchers v SET push_error = x.err,
        push_state = CASE WHEN x.err IS NULL THEN 'pushed' ELSE 'pending' END, pushed_at = CASE WHEN x.err IS NULL THEN now() ELSE v.pushed_at END
      FROM unnest(${vId}::uuid[], ${vRev}::int[], ${vErr}::text[]) AS x(id, rev, err)
      WHERE v.tenant_id = ${tenantId} AND v.id = x.id AND v.push_rev = x.rev`;
    if (cId.length) await tx`
      UPDATE hotspot_clients c SET push_error = x.err, reset_usage = c.reset_usage AND x.err IS NOT NULL,
        push_state = CASE WHEN x.err IS NULL THEN 'pushed' ELSE 'pending' END, pushed_at = CASE WHEN x.err IS NULL THEN now() ELSE c.pushed_at END
      FROM unnest(${cId}::uuid[], ${cRev}::int[], ${cErr}::text[]) AS x(id, rev, err)
      WHERE c.tenant_id = ${tenantId} AND c.id = x.id AND c.push_rev = x.rev`;
    if (pId.length) await tx`
      UPDATE hotspot_profile_pushes p SET push_error = x.err,
        push_state = CASE WHEN x.err IS NULL THEN 'pushed' ELSE 'pending' END, pushed_at = CASE WHEN x.err IS NULL THEN now() ELSE p.pushed_at END
      FROM unnest(${pId}::uuid[], ${pRev}::int[], ${pErr}::text[]) AS x(id, rev, err)
      WHERE p.tenant_id = ${tenantId} AND p.router_id = ${routerId} AND p.package_id = x.id AND p.push_rev = x.rev`;
    if (used.length) await tx`
      UPDATE hotspot_vouchers v SET
        used_seconds = GREATEST(COALESCE(v.used_seconds, 0), x.secs), used_bytes = GREATEST(COALESCE(v.used_bytes, 0), x.bytes), usage_at = ${now},
        status = CASE WHEN v.status = 'unused' THEN 'active' ELSE v.status END,
        first_used_at = COALESCE(v.first_used_at, ${now}::timestamptz - make_interval(secs => x.secs)),
        expires_at = COALESCE(v.expires_at, ${now}::timestamptz - make_interval(secs => x.secs) + make_interval(mins => v.validity_minutes))
      FROM unnest(${used.map((u) => u.id)}::uuid[], ${used.map((u) => u.uptimeSeconds)}::int[], ${used.map((u) => u.bytes)}::bigint[]) AS x(id, secs, bytes)
      WHERE v.tenant_id = ${tenantId} AND v.id = x.id AND v.status IN ('unused', 'active')`;
    if (spent.length) await tx`
      UPDATE hotspot_vouchers SET status = 'expired', expires_at = LEAST(expires_at, ${now}), push_state = 'pending', push_error = NULL, push_rev = push_rev + 1
      WHERE tenant_id = ${tenantId} AND id = ANY(${spent.map((u) => u.id)}::uuid[]) AND status = 'active'`;
    if (sent.clients.length) await tx`
      UPDATE hotspot_clients c SET used_bytes = x.bytes, usage_at = ${now}
      FROM unnest(${sent.clients.map((u) => u.id)}::uuid[], ${sent.clients.map((u) => u.bytes)}::bigint[]) AS x(id, bytes)
      WHERE c.tenant_id = ${tenantId} AND c.id = x.id`;
  });
  const failed = sent.users.filter((u) => u.error).length + sent.profiles.filter((u) => u.error).length;
  return { ok: true, reasonKey: sent.users.find((u) => u.error)?.error ?? sent.profiles.find((u) => u.error)?.error ?? null, pushed: sent.users.length + sent.profiles.length - failed, failed };
}

/** Ends what has run out. The router is told by the next sync, or as soon as it answers again. */
export async function expireHotspot(tx: Tx, tenantId: string, now = new Date()): Promise<{ clients: number; vouchers: number }> {
  const today = dhakaToday(now);
  const clients = await tx<{ id: string; username: string; expires_on: string }[]>`
    UPDATE hotspot_clients SET status = 'expired', push_state = 'pending', push_error = NULL, push_rev = push_rev + 1
    WHERE tenant_id = ${tenantId} AND status = 'active' AND deleted_at IS NULL AND expires_on < ${today}::date
    RETURNING id, username, expires_on::text`;
  for (const c of clients) await appendActivity(tx, tenantId, { actorId: null, action: "hotspot.client.expired", entity: "hotspot_client", entityId: c.id, diff: { username: c.username, expiresOn: c.expires_on } });
  const vouchers = await tx`
    UPDATE hotspot_vouchers SET status = 'expired', push_state = 'pending', push_error = NULL, push_rev = push_rev + 1
    WHERE tenant_id = ${tenantId} AND status = 'active' AND expires_at <= ${now}`;
  return { clients: clients.length, vouchers: vouchers.count };
}

/** The worker's minute for one merchant: expire, send whatever is waiting, read usage. Merchants without hotspot cost one query. */
export async function hotspotTick(sql: Sql, tenantId: string, kek: Buffer, now = new Date()): Promise<void> {
  const routers = await tenantTx(sql, { tenantId }, async (tx) => {
    await expireHotspot(tx, tenantId, now);
    return tx<{ id: string }[]>`
      SELECT router_id AS id FROM hotspot_vouchers WHERE tenant_id = ${tenantId} AND router_id IS NOT NULL AND (push_state = 'pending' OR status IN ('unused', 'active'))
      UNION SELECT router_id FROM hotspot_clients WHERE tenant_id = ${tenantId} AND router_id IS NOT NULL AND (push_state = 'pending' OR (status = 'active' AND deleted_at IS NULL))
      UNION SELECT router_id FROM hotspot_profile_pushes WHERE tenant_id = ${tenantId} AND push_state = 'pending'`;
  });
  await Promise.all(routers.map((r) => syncHotspotRouter(sql, tenantId, kek, r.id, { usage: true, now }).catch((e) => console.error(`hotspot sync failed for router ${r.id}`, e))));
}

/* ───────── Money ───────── */

export type HotspotPayMethod = "cash" | "bkash" | "nagad" | "bank";

export interface HotspotSaleInput {
  kind: "voucher" | "monthly";
  clientId?: string | null;
  batchId?: string | null;
  quantity: number;
  amountPaisa: number;
  method: HotspotPayMethod;
  receivedBy: string | null;
  requestKey?: string | null;
}

/** Books the money: a sale row, a balanced journal entry against hotspot income, and the Activity Log. */
export async function recordHotspotSale(tx: Tx, tenantId: string, s: HotspotSaleInput): Promise<string> {
  let entryId: string | null = null;
  if (s.amountPaisa > 0) {
    const account = async (code: string, name: string, kind: string) => (await tx<{ id: string }[]>`
      INSERT INTO ledger_accounts (tenant_id, code, name, kind) VALUES (${tenantId}, ${code}, ${name}, ${kind})
      ON CONFLICT (tenant_id, code) DO UPDATE SET name = ledger_accounts.name RETURNING id`)[0]!.id;
    const into = s.method === "cash" ? await account("cash_in_hand", "Collector cash in hand", "asset") : await account("gateway_clearing", "Gateway clearing", "asset");
    const income = await account("hotspot_income", "Hotspot income", "revenue");
    entryId = (await tx<{ id: string }[]>`
      INSERT INTO journal_entries (tenant_id, memo, ref_type) VALUES (${tenantId}, ${`hotspot ${s.kind} ${s.method}`}, 'hotspot_sale') RETURNING id`)[0]!.id;
    await tx`INSERT INTO journal_lines (tenant_id, entry_id, account_id, debit) VALUES (${tenantId}, ${entryId}, ${into}, ${s.amountPaisa})`;
    await tx`INSERT INTO journal_lines (tenant_id, entry_id, account_id, credit) VALUES (${tenantId}, ${entryId}, ${income}, ${s.amountPaisa})`;
  }
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO hotspot_sales (tenant_id, kind, hotspot_client_id, batch_id, quantity, amount_paisa, method, received_by, request_key, journal_entry_id)
    VALUES (${tenantId}, ${s.kind}, ${s.clientId ?? null}, ${s.batchId ?? null}, ${s.quantity}, ${s.amountPaisa}, ${s.method}, ${s.receivedBy}, ${s.requestKey ?? null}, ${entryId})
    RETURNING id`;
  await appendActivity(tx, tenantId, {
    actorId: s.receivedBy, action: s.kind === "voucher" ? "hotspot.vouchers.sold" : "hotspot.client.paid", entity: "hotspot_sale", entityId: row!.id,
    diff: { amountPaisa: s.amountPaisa, method: s.method, quantity: s.quantity, clientId: s.clientId ?? null, batchId: s.batchId ?? null },
  });
  return row!.id;
}

/* ───────── Vouchers ───────── */

export async function createHotspotBatch(
  tx: Tx, tenantId: string, kek: Buffer,
  b: { packageId: string; routerId: string; quantity: number; note?: string | null; createdBy: string },
): Promise<{ id: string; batchNo: number } | null> {
  const [pkg] = await tx<{ price_paisa: string; validity_minutes: number; data_limit_mb: number | null }[]>`
    SELECT price_paisa, validity_minutes, data_limit_mb FROM hotspot_packages WHERE id = ${b.packageId} AND tenant_id = ${tenantId} AND active AND kind = 'voucher'`;
  if (!pkg) return null;
  const dek = await unwrapDekFromMaster(tx, tenantId, kek);
  const [no] = await tx<{ value: string }[]>`
    INSERT INTO counters (tenant_id, name, value) VALUES (${tenantId}, 'hotspot_batch', 1)
    ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1 RETURNING value`;
  const batchNo = Number(no!.value);
  const [batch] = await tx<{ id: string }[]>`
    INSERT INTO hotspot_voucher_batches (tenant_id, batch_no, package_id, router_id, quantity, note, created_by)
    VALUES (${tenantId}, ${batchNo}, ${b.packageId}, ${b.routerId}, ${b.quantity}, ${b.note ?? null}, ${b.createdBy}) RETURNING id`;
  let serial = 0;
  while (serial < b.quantity) {
    const codes = new Set<string>();
    while (codes.size < b.quantity - serial) codes.add(newHotspotCode());
    const rows = [...codes].map((code, i) => ({
      tenant_id: tenantId, batch_id: batch!.id, serial: serial + i + 1, code_enc: encrypt(code, dek), code_hash: hotspotCodeHash(tenantId, code), code_tail: code.slice(-3),
      package_id: b.packageId, router_id: b.routerId, price_paisa: Number(pkg.price_paisa), validity_minutes: pkg.validity_minutes, data_limit_mb: pkg.data_limit_mb,
    }));
    const added = await tx`INSERT INTO hotspot_vouchers ${tx(rows)} ON CONFLICT (tenant_id, code_hash) DO NOTHING RETURNING id`;
    if (added.length === rows.length) break;
    // A code that already exists (one in billions): number the good ones again and fill the gap.
    await tx`UPDATE hotspot_vouchers v SET serial = -x.n FROM (SELECT id, row_number() OVER (ORDER BY serial) AS n FROM hotspot_vouchers WHERE batch_id = ${batch!.id}) x WHERE v.id = x.id`;
    await tx`UPDATE hotspot_vouchers SET serial = -serial WHERE batch_id = ${batch!.id}`;
    serial += added.length;
  }
  await appendActivity(tx, tenantId, { actorId: b.createdBy, action: "hotspot.vouchers.created", entity: "hotspot_batch", entityId: batch!.id, diff: { batchNo, quantity: b.quantity, packageId: b.packageId, routerId: b.routerId, pricePaisa: Number(pkg.price_paisa) } });
  return { id: batch!.id, batchNo };
}

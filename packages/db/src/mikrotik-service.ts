import { decrypt, encrypt } from "@isp/crypto";
import { dhakaToday } from "@isp/domain";
import {
  classifyRouterErrorReason,
  raiseOrUpdateNetworkAlert,
  resolveRouterConnectivityAlert,
} from "./alerts.js";
import { allocateClientCode, resolveOwnerPromiseDays } from "./client-code.js";
import { resolveDefaultBranchId } from "./hierarchy.js";
import { resolveSessionSnapshot } from "./ip-logs.js";
import { appendActivity } from "./ledger.js";
import { markRouterClientsUnknown } from "./live-status.js";
import { closeOpenSession, type OpenSessionRow } from "./online-sessions.js";
import { RouterOsError, withRouterOs, type RouterConnectOpts } from "./routeros-api.js";
import { unwrapDekFromMaster } from "./seed-helpers.js";
import type { Tx } from "./tenant.js";

export async function getRouterOpts(tx: Tx, tenantId: string, routerId: string, kek: Buffer): Promise<RouterConnectOpts> {
  const [r] = await tx<{
    host: string;
    api_port: number;
    username: string;
    password_enc: Buffer | null;
    use_tls: boolean;
  }[]>`
    SELECT host, api_port, username, password_enc, use_tls
    FROM routers WHERE id = ${routerId} AND tenant_id = ${tenantId}`;
  if (!r) throw new Error("router not found");
  if (!r.password_enc) throw new RouterOsError("bad_credentials", "router password not set");
  const dek = await unwrapDekFromMaster(tx, tenantId, kek);
  const password = decrypt(r.password_enc, dek).toString("utf8");
  return { host: r.host, port: r.api_port, username: r.username, password, useTls: r.use_tls };
}

export async function testUnsavedRouterConnection(opts: RouterConnectOpts) {
  try {
    const t0 = performance.now();
    const info = await withRouterOs(opts, async (api) => {
      const [idRow] = await api.command(["/system/identity/print"]);
      const [resRow] = await api.command(["/system/resource/print"]);
      return {
        identity: idRow?.["name"] ?? null,
        model: resRow?.["board-name"] ?? resRow?.["platform"] ?? null,
        version: resRow?.["version"] ?? null,
        uptime: resRow?.["uptime"] ?? null,
      };
    });
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    return { ok: true as const, ...info, latencyMs };
  } catch (e) {
    const rawReasonKey = e instanceof RouterOsError ? e.reasonKey : "unreachable";
    const detail = e instanceof Error ? e.message : String(e);
    const classified = classifyRouterErrorReason(rawReasonKey, detail);
    return {
      ok: false as const,
      reasonKey: rawReasonKey === "unreachable" && classified.reasonKey === "connection_timeout" ? "connection_timeout" : rawReasonKey,
      detail: classified.reasonText || detail,
    };
  }
}

export async function testEditedRouterConnection(
  tx: Tx,
  tenantId: string,
  routerId: string,
  kek: Buffer,
  overrides: { host: string; port: number; username: string; password?: string | null; useTls?: boolean },
) {
  const saved = await getRouterOpts(tx, tenantId, routerId, kek);
  const password = overrides.password && overrides.password.length > 0 ? overrides.password : saved.password;
  return testUnsavedRouterConnection({
    host: overrides.host,
    port: overrides.port,
    username: overrides.username,
    password,
    useTls: overrides.useTls ?? saved.useTls,
    timeoutMs: 3000,
  });
}

/**
 * 1. Connection Test (read-only): returns router identity, model, RouterOS version, uptime,
 * or exact failure reasonKey (unreachable | wrong_port | bad_credentials | api_disabled).
 */
export async function testLiveRouterConnection(tx: Tx, tenantId: string, routerId: string, kek: Buffer) {
  const [meta] = await tx<{ id: string; name: string; host: string }[]>`
    SELECT id, name, host FROM routers WHERE id = ${routerId} AND tenant_id = ${tenantId}`;
  if (!meta) throw new Error("router not found");
  try {
    const opts = await getRouterOpts(tx, tenantId, routerId, kek);
    const t0 = performance.now();
    const info = await withRouterOs(opts, async (api) => {
      const [idRow] = await api.command(["/system/identity/print"]);
      const [resRow] = await api.command(["/system/resource/print"]);
      return {
        identity: idRow?.["name"] ?? null,
        model: resRow?.["board-name"] ?? resRow?.["platform"] ?? null,
        version: resRow?.["version"] ?? null,
        uptime: resRow?.["uptime"] ?? null,
      };
    });
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));

    await tx`
      UPDATE routers
      SET status = 'connected', identity = ${info.identity}, board_model = ${info.model},
          routeros_version = ${info.version}, uptime = ${info.uptime},
          last_seen = now(), last_test_reason = 'ok', last_poll_error = NULL,
          -- Reachable again: let the poller read the online users on its next tick, not after the full interval.
          last_polled_at = CASE WHEN poll_reachable IS TRUE THEN last_polled_at ELSE NULL END
      WHERE id = ${routerId}`;
    await resolveRouterConnectivityAlert(tx, tenantId, routerId);

    return { ok: true as const, ...info, latencyMs };
  } catch (e) {
    const rawReasonKey = e instanceof RouterOsError ? e.reasonKey : "unreachable";
    const detail = e instanceof Error ? e.message : String(e);
    const classified = classifyRouterErrorReason(rawReasonKey, detail);
    await tx`
      UPDATE routers SET status = 'failed', poll_reachable = false, last_test_reason = ${classified.reasonKey},
             last_poll_error = ${classified.reasonText}
      WHERE id = ${routerId}`;
    await markRouterClientsUnknown(tx, tenantId, routerId);
    await raiseOrUpdateNetworkAlert(tx, {
      tenantId,
      category: "mikrotik",
      alertType: "router_test_failed",
      severity: "critical",
      dedupKey: `router:${routerId}:down`,
      routerId,
      deviceName: meta.name,
      deviceIp: meta.host,
      reasonKey: classified.reasonKey,
      reasonText: classified.reasonText,
      details: { detail, routerStatus: "failed" },
    });
    return { ok: false as const, reasonKey: classified.reasonKey, detail: classified.reasonText };
  }
}

function parseRateLimitMbps(rateLimit: string | null | undefined): number | null {
  if (!rateLimit) return null;
  const parts = rateLimit.split("/").map((p) => p.trim()).filter(Boolean);
  const target = parts.length >= 2 ? parts[1]! : parts[0]!;
  const m = target.match(/(\d+(?:\.\d+)?)\s*[Mm]/);
  if (m) return Math.max(1, Math.round(Number(m[1])));
  const fallback = rateLimit.match(/(\d+)\s*[Mm]/);
  return fallback ? Math.max(1, Number(fallback[1])) : null;
}

/**
 * 2. Fetch PPP profiles (read-only) + Mismatch Report against software packages.
 */
export async function fetchRouterProfilesLive(tx: Tx, tenantId: string, routerId: string, kek: Buffer) {
  const opts = await getRouterOpts(tx, tenantId, routerId, kek);
  const routerProfiles = await withRouterOs(opts, (api) => api.command(["/ppp/profile/print"]));

  for (const p of routerProfiles) {
    const name = p["name"];
    if (!name) continue;
    await tx`
      INSERT INTO router_ppp_profiles (tenant_id, router_id, profile_name, rate_limit, local_address, remote_address, synced_at)
      VALUES (${tenantId}, ${routerId}, ${name}, ${p["rate-limit"] ?? null}, ${p["local-address"] ?? null}, ${p["remote-address"] ?? null}, now())
      ON CONFLICT (router_id, profile_name) DO UPDATE SET
        rate_limit = EXCLUDED.rate_limit, local_address = EXCLUDED.local_address,
        remote_address = EXCLUDED.remote_address, synced_at = now()`;
  }

  const linkedRows = await tx<{ profile_name: string; pkg_name: string; price_paisa: string }[]>`
    SELECT rp.profile_name, pk.name AS pkg_name, pk.price_paisa::text AS price_paisa
    FROM router_ppp_profiles rp
    JOIN packages pk ON pk.id = rp.package_id
    WHERE rp.router_id = ${routerId} AND rp.package_id IS NOT NULL`;
  const linkedMap = new Map(linkedRows.map((r) => [r.profile_name, { aliasName: r.pkg_name, priceTaka: Math.round(Number(r.price_paisa) / 100) }]));

  const swPackages = await tx<{ id: string; name: string; mikrotik_profile: string }[]>`
    SELECT id, name, mikrotik_profile FROM packages
    WHERE tenant_id = ${tenantId} AND active = true
      AND reseller_id IS NOT DISTINCT FROM (SELECT reseller_id FROM routers WHERE id = ${routerId})`;

  const routerSet = new Set(routerProfiles.map((p) => p["name"]).filter((x): x is string => Boolean(x)));
  const swSet = new Set(swPackages.map((p) => p.mikrotik_profile));

  const matched = swPackages.filter((p) => routerSet.has(p.mikrotik_profile));
  const missingOnRouter = swPackages.filter((p) => !routerSet.has(p.mikrotik_profile));
  const missingInSoftware = [...routerSet].filter((name) => !swSet.has(name));

  return {
    profiles: routerProfiles.map((p) => {
      const pName = p["name"] ?? "";
      const linked = linkedMap.get(pName);
      return {
        name: pName,
        rateLimit: p["rate-limit"] ?? null,
        localAddress: p["local-address"] ?? null,
        remoteAddress: p["remote-address"] ?? null,
        aliasName: linked?.aliasName ?? null,
        priceTaka: linked?.priceTaka ?? null,
      };
    }),
    mismatchReport: {
      matched: matched.map((p) => ({ packageId: p.id, packageName: p.name, profileName: p.mikrotik_profile })),
      missingOnRouter: missingOnRouter.map((p) => ({ packageId: p.id, packageName: p.name, profileName: p.mikrotik_profile })),
      missingInSoftware,
    },
  };
}

/**
 * 3. Selective Package Sync: import ONLY selected profiles into software packages.
 */
export async function selectivePackageSyncLive(
  tx: Tx,
  tenantId: string,
  routerId: string,
  actorId: string | null,
  selected: { profileName: string; aliasName?: string; pricePaisa: number; realSpeedMbps?: number; displaySpeedMbps?: number }[],
) {
  const imported: { profileName: string; aliasName: string; packageId: string }[] = [];
  const [router] = await tx<{ name: string; reseller_id: string | null }[]>`SELECT name, reseller_id FROM routers WHERE id = ${routerId} AND tenant_id = ${tenantId}`;
  const ownerId = router?.reseller_id ?? null;
  for (const s of selected) {
    let alias = (s.aliasName ?? "").trim() || s.profileName;
    // The same name may already be a package of somebody else: never change their price.
    const [other] = await tx`SELECT 1 FROM packages WHERE tenant_id = ${tenantId} AND name = ${alias} AND reseller_id IS DISTINCT FROM ${ownerId}`;
    if (other) alias = `${alias} · ${router?.name ?? ""}`;
    const [existingLink] = await tx<{ package_id: string | null; rate_limit: string | null }[]>`
      SELECT package_id, rate_limit FROM router_ppp_profiles
      WHERE router_id = ${routerId} AND profile_name = ${s.profileName}`;
    const parsedSpeed = s.realSpeedMbps ?? parseRateLimitMbps(existingLink?.rate_limit);

    let packageId: string;
    if (existingLink?.package_id) {
      if (parsedSpeed !== null) {
        await tx`
          UPDATE packages SET
            name = ${alias},
            mikrotik_profile = ${s.profileName},
            price_paisa = ${s.pricePaisa},
            real_speed_mbps = ${parsedSpeed},
            display_speed_mbps = ${s.displaySpeedMbps ?? parsedSpeed}
          WHERE id = ${existingLink.package_id} AND tenant_id = ${tenantId}`;
      } else {
        await tx`
          UPDATE packages SET
            name = ${alias},
            mikrotik_profile = ${s.profileName},
            price_paisa = ${s.pricePaisa}
          WHERE id = ${existingLink.package_id} AND tenant_id = ${tenantId}`;
      }
      packageId = existingLink.package_id;
    } else {
      const insertSpeed = parsedSpeed ?? 10;
      const [pkg] = await tx<{ id: string }[]>`
        INSERT INTO packages (tenant_id, name, price_paisa, real_speed_mbps, display_speed_mbps, mikrotik_profile, reseller_id)
        VALUES (${tenantId}, ${alias}, ${s.pricePaisa}, ${insertSpeed}, ${s.displaySpeedMbps ?? insertSpeed}, ${s.profileName}, ${ownerId})
        ON CONFLICT (tenant_id, name) DO UPDATE SET
          active = true,
          mikrotik_profile = EXCLUDED.mikrotik_profile,
          price_paisa = EXCLUDED.price_paisa,
          real_speed_mbps = CASE WHEN ${parsedSpeed !== null}::boolean THEN EXCLUDED.real_speed_mbps ELSE packages.real_speed_mbps END,
          display_speed_mbps = CASE WHEN ${parsedSpeed !== null}::boolean THEN EXCLUDED.display_speed_mbps ELSE packages.display_speed_mbps END
        RETURNING id`;
      packageId = pkg!.id;
    }

    await tx`
      INSERT INTO router_ppp_profiles (tenant_id, router_id, profile_name, selected_for_sync, package_id)
      VALUES (${tenantId}, ${routerId}, ${s.profileName}, true, ${packageId})
      ON CONFLICT (router_id, profile_name) DO UPDATE SET selected_for_sync = true, package_id = ${packageId}`;
    imported.push({ profileName: s.profileName, aliasName: alias, packageId });
  }
  await appendActivity(tx, tenantId, {
    actorId,
    action: "router.selective_package_sync",
    entity: "router",
    entityId: routerId,
    diff: { count: imported.length, profiles: imported.map((i) => i.profileName) },
  });
  return { imported };
}

/**
 * 4. Live User Sync + Auto-Heal + Trash removal + Active Sessions + IP Log feed.
 */
export async function syncRouterUsersLive(
  tx: Tx,
  tenantId: string,
  routerId: string,
  actorId: string | null,
  kek: Buffer,
  // The background run passes false: new clients come in only when staff pick them.
  opts: { importNew?: boolean } = {},
) {
  const importNew = opts.importNew ?? true;
  const [router] = await tx<{ id: string; name: string; host: string; branch_id: string | null; pop_id: string | null; auto_heal: boolean; reseller_id: string | null }[]>`
    SELECT id, name, host, branch_id, pop_id, auto_heal, reseller_id FROM routers WHERE id = ${routerId} AND tenant_id = ${tenantId}`;
  if (!router) throw new Error("router not found");

  const [run] = await tx<{ id: string }[]>`
    INSERT INTO router_sync_runs (tenant_id, router_id, kind, status)
    VALUES (${tenantId}, ${routerId}, 'users', 'running') RETURNING id`;

  try {
    const opts = await getRouterOpts(tx, tenantId, routerId, kek);
    const dek = await unwrapDekFromMaster(tx, tenantId, kek);
    const resolvedBranchId = router.branch_id ?? await resolveDefaultBranchId(tx, tenantId, { routerId });

    const selectedProfiles = await tx<{ profile_name: string; package_id: string }[]>`
      SELECT profile_name, package_id FROM router_ppp_profiles
      WHERE router_id = ${routerId} AND selected_for_sync = true AND package_id IS NOT NULL`;
    if (selectedProfiles.length === 0) {
      throw new Error("sync_packages_first");
    }
    const selectedMap = new Map(selectedProfiles.map((p) => [p.profile_name, p.package_id]));
    const blacklisted = await tx<{ pppoe_username: string }[]>`
      SELECT pppoe_username::text FROM router_user_blacklist WHERE tenant_id = ${tenantId} AND router_id = ${routerId}`;
    const blackSet = new Set(blacklisted.map((b) => b.pppoe_username.toLowerCase()));

    let importedCount = 0;
    let slotsLeft = await clientSlotsLeft(tx, tenantId);
    let restoredCount = 0;
    let removedTrashedCount = 0;
    const skippedUnmatched: { pppoeUsername: string; profile: string }[] = [];
    const errors: { pppoeUsername: string; reasonKey: string }[] = [];

    const { secrets, actives } = await withRouterOs(opts, async (api) => {
      const secrets = await api.command(["/ppp/secret/print"]);
      const actives = await api.command(["/ppp/active/print"]);

      const activeNames = new Set(actives.map((a) => (a["name"] ?? "").toLowerCase()).filter(Boolean));
      const secretByName = new Map(secrets.map((s) => [(s["name"] ?? "").toLowerCase(), s]));

      // Load all clients (including trashed so we can remove trashed secrets and NEVER auto-heal them)
      const allClients = await tx<{
        id: string;
        code: string;
        name: string;
        pppoe_username: string;
        status: string;
          is_blocked: boolean;
          is_inactive: boolean;
          is_mac_user: boolean;
          router_id: string | null;
          static_ip: string | null;
          deleted_at: Date | null;
          mikrotik_profile: string;
          pppoe_password_enc: Buffer | null;
        }[]>`
        SELECT c.id, c.code, c.name, c.pppoe_username, c.status, c.is_blocked, c.is_inactive, c.is_mac_user, c.router_id,
               c.static_ip::text, c.deleted_at, p.mikrotik_profile, cs.pppoe_password_enc
        FROM clients c
        JOIN packages p ON p.id = c.package_id
        LEFT JOIN client_secrets cs ON cs.client_id = c.id
        -- Clients without a MikroTik belong here only when the MikroTik is the merchant's own.
        WHERE c.tenant_id = ${tenantId} AND (c.router_id = ${routerId} OR (c.router_id IS NULL AND ${router.reseller_id === null}))`;

      const billingByName = new Map(allClients.map((c) => [c.pppoe_username.toLowerCase(), c]));

      // A. Pull existing router users of selected packages into software
      for (const s of secrets) {
        const uname = s["name"];
        const prof = s["profile"] ?? "";
        if (!uname) continue;

        const existing = billingByName.get(uname.toLowerCase());
        if (existing) {
          // If trashed in billing, remove from router and NEVER restore
          if (existing.deleted_at !== null && s[".id"]) {
            await api.command(["/ppp/secret/remove", `=.id=${s[".id"]}`]);
            removedTrashedCount++;
          }
          continue;
        }

        // Only import users of synced packages/profiles; list others separately without importing
        const pkgId = selectedMap.get(prof);
        if (!pkgId) {
          skippedUnmatched.push({ pppoeUsername: uname, profile: prof || "(default)" });
          continue;
        }
        if (!importNew || blackSet.has(uname.toLowerCase())) continue;
        // The plan is full: leave the rest on the router instead of failing the whole sync.
        if (slotsLeft <= 0) {
          errors.push({ pppoeUsername: uname, reasonKey: "plan_limit" });
          continue;
        }

        const code = await allocateClientCode(tx, tenantId, { pppoeUsername: uname, resellerId: router.reseller_id });
        const disabled = s["disabled"] === "true" || s["disabled"] === "yes";

        const isOnlineNow = activeNames.has(uname.toLowerCase());
        const [cl] = await tx<{ id: string }[]>`
          INSERT INTO clients (
            tenant_id, branch_id, pop_id, router_id, code, name, phone,
            pppoe_username, package_id, bill_day, status, is_online, approval_status, no_expire
          )
          VALUES (
            ${tenantId}, ${resolvedBranchId}, ${router.pop_id}, ${routerId}, ${code},
            ${s["comment"] || uname}, '', ${uname}, ${pkgId}, 1,
            ${disabled ? "expired" : "active"}, ${isOnlineNow}, 'approved', false
          )
          ON CONFLICT (tenant_id, pppoe_username) DO NOTHING
          RETURNING id`;

        if (cl) {
          // The router hides passwords from users without the "sensitive" policy; never store a made-up one.
          if (s["password"] !== undefined) {
            await tx`
              INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
              VALUES (${cl.id}, ${tenantId}, ${encrypt(s["password"], dek)})
              ON CONFLICT (client_id) DO NOTHING`;
          }
          importedCount++;
          slotsLeft--;
        }
      }

      // B. Auto-Heal: non-trashed billing clients missing on router -> recreate
      if (router.auto_heal) {
        for (const c of allClients) {
          if (c.deleted_at !== null) continue; // Trash never auto-restored
          if (c.is_mac_user && !c.router_id) continue; // No-MikroTik MAC partner clients stay off router
          if (selectedMap.size > 0 && !selectedMap.has(c.mikrotik_profile)) continue;
          if (secretByName.has(c.pppoe_username.toLowerCase())) continue;

          if (!c.pppoe_password_enc) {
            errors.push({ pppoeUsername: c.pppoe_username, reasonKey: "missing_encrypted_password" });
            continue;
          }
          const plainPw = decrypt(c.pppoe_password_enc, dek).toString("utf8");
          const isDisabled = c.is_blocked || c.is_inactive || c.status === "expired" || c.status === "inactive";
          const cmd = [
            "/ppp/secret/add",
            `=name=${c.pppoe_username}`,
            `=password=${plainPw}`,
            "=service=pppoe",
            `=profile=${c.mikrotik_profile}`,
            `=comment=${c.name} / ${c.code}`,
            `=disabled=${isDisabled ? "yes" : "no"}`,
          ];
          if (c.static_ip) cmd.push(`=remote-address=${c.static_ip}`);
          await api.command(cmd);
          restoredCount++;

          await appendActivity(tx, tenantId, {
            actorId,
            action: "router.auto_heal_restore",
            entity: "client",
            entityId: c.id,
            diff: { routerId, pppoeUsername: c.pppoe_username, profile: c.mikrotik_profile },
          });
          await tx`
            INSERT INTO router_alerts (tenant_id, router_id, client_id, alert_type, message)
            VALUES (${tenantId}, ${routerId}, ${c.id}, 'auto_heal_restore', ${`Auto-Heal restored PPPoE user ${c.pppoe_username} (${c.mikrotik_profile})`})`;
          await raiseOrUpdateNetworkAlert(tx, {
            tenantId,
            category: "mikrotik",
            alertType: "auto_heal_restore",
            severity: "info",
            dedupKey: `router:${routerId}:auto_heal:${c.id}`,
            routerId,
            clientId: c.id,
            deviceName: router.name,
            deviceIp: router.host,
            reasonKey: "auto_heal_restore",
            reasonText: `Auto-Heal restored PPPoE user ${c.pppoe_username} (${c.mikrotik_profile})`,
            details: { pppoeUsername: c.pppoe_username, profile: c.mikrotik_profile, routerStatus: "connected" },
          });
        }
      }

      // C. Update online/offline strictly from active sessions + feed IP Log
      for (const c of allClients) {
        if (c.deleted_at !== null) continue;
        const isOnline = activeNames.has(c.pppoe_username.toLowerCase());
        await tx`UPDATE clients SET is_online = ${isOnline} WHERE id = ${c.id}`;
      }

      const syncDay = dhakaToday();
      const now = new Date();
      const existingOpen = await tx<OpenSessionRow[]>`
        SELECT id::text, router_id, client_id, pppoe_username, host(assigned_ip) AS assigned_ip, mac_address,
               router_session_id, started_at, last_seen_at, upload_bytes::text, download_bytes::text,
               synced_upload_bytes::text, synced_download_bytes::text,
               host(public_ip) AS public_ip, public_ip_mode, router_name, olt_id, olt_name, pon_port
        FROM open_sessions
        WHERE tenant_id = ${tenantId} AND router_id = ${routerId}`;
      const seenKeys = new Set<string>();
      for (const a of actives) {
        const uname = a["name"];
        const ip = a["address"];
        if (!uname || !ip) continue;
        seenKeys.add(`${uname.toLowerCase()}|${ip}`);
        const cl = billingByName.get(uname.toLowerCase());
        const rawUp = Number(/^\d+$/.test((a["bytes-in"] ?? a["rx-byte"] ?? "").trim()) ? (a["bytes-in"] ?? a["rx-byte"])!.trim() : "0");
        const rawDown = Number(/^\d+$/.test((a["bytes-out"] ?? a["tx-byte"] ?? "").trim()) ? (a["bytes-out"] ?? a["tx-byte"])!.trim() : "0");

        const [prevSess] = await tx<{ id: string; synced_upload_bytes: string; synced_download_bytes: string }[]>`
          SELECT id::text, synced_upload_bytes::text, synced_download_bytes::text
          FROM open_sessions
          WHERE router_id = ${routerId} AND LOWER(pppoe_username::text) = LOWER(${uname}) AND assigned_ip = ${ip}::inet`;
        if (prevSess) {
          const dUp = Math.max(0, rawUp - Number(prevSess.synced_upload_bytes ?? 0));
          const dDown = Math.max(0, rawDown - Number(prevSess.synced_download_bytes ?? 0));
          await tx`
            UPDATE open_sessions
            SET last_seen_at = ${now}, client_id = COALESCE(${cl?.id ?? null}, client_id),
                upload_bytes = GREATEST(upload_bytes, ${rawUp}),
                download_bytes = GREATEST(download_bytes, ${rawDown}),
                synced_upload_bytes = GREATEST(synced_upload_bytes, ${rawUp}),
                synced_download_bytes = GREATEST(synced_download_bytes, ${rawDown})
            WHERE id = ${prevSess.id}`;
          if (cl?.id && (dUp > 0 || dDown > 0)) {
            await tx`
              INSERT INTO bandwidth_daily_aggregates (tenant_id, client_id, day, upload_bytes, download_bytes, session_count)
              VALUES (${tenantId}, ${cl.id}, ${syncDay}::date, ${dUp}, ${dDown}, 0)
              ON CONFLICT (client_id, day) DO UPDATE SET
                upload_bytes = bandwidth_daily_aggregates.upload_bytes + EXCLUDED.upload_bytes,
                download_bytes = bandwidth_daily_aggregates.download_bytes + EXCLUDED.download_bytes`;
          }
        } else {
          const snap = await resolveSessionSnapshot(tx, tenantId, routerId, cl?.id ?? null, ip);
          await tx`
            INSERT INTO open_sessions (
              tenant_id, router_id, client_id, pppoe_username, assigned_ip, mac_address,
              public_ip, public_ip_mode, router_name, olt_id, olt_name, pon_port,
              started_at, last_seen_at, upload_bytes, download_bytes, synced_upload_bytes, synced_download_bytes
            )
            VALUES (
              ${tenantId}, ${routerId}, ${cl?.id ?? null}, ${uname}, ${ip}::inet, ${a["caller-id"] ?? null},
              ${snap.publicIp}::inet, ${snap.publicIpMode}, ${snap.routerName}, ${snap.oltId}, ${snap.oltName}, ${snap.ponPort},
              ${now}, ${now}, ${rawUp}, ${rawDown}, ${rawUp}, ${rawDown}
            )
            ON CONFLICT (router_id, pppoe_username, assigned_ip) DO NOTHING`;
          if (cl?.id) {
            await tx`
              INSERT INTO bandwidth_daily_aggregates (tenant_id, client_id, day, upload_bytes, download_bytes, session_count)
              VALUES (${tenantId}, ${cl.id}, ${syncDay}::date, ${rawUp}, ${rawDown}, 1)
              ON CONFLICT (client_id, day) DO UPDATE SET
                upload_bytes = bandwidth_daily_aggregates.upload_bytes + EXCLUDED.upload_bytes,
                download_bytes = bandwidth_daily_aggregates.download_bytes + EXCLUDED.download_bytes,
                session_count = bandwidth_daily_aggregates.session_count + 1`;
          }
        }
      }

      // Transition ended sessions out of open_sessions into ip_sessions (never active in both at once)
      for (const os of existingOpen) {
        if (!seenKeys.has(`${os.pppoe_username.toLowerCase()}|${os.assigned_ip}`)) {
          await closeOpenSession(tx, tenantId, os, "unknown", now);
        }
      }

      return { secrets, actives };
    });

    const [counts] = await tx<{ total: string; online: string }[]>`
      SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE is_online = true) AS online
      FROM clients WHERE tenant_id = ${tenantId} AND deleted_at IS NULL AND (router_id IS NULL OR router_id = ${routerId})`;
    const totalUsers = Number(counts?.total ?? 0);
    const onlineUsers = Number(counts?.online ?? 0);
    const offlineUsers = Math.max(0, totalUsers - onlineUsers);

    await tx`
      UPDATE router_sync_runs
      SET status = 'done', total_users = ${totalUsers}, online_users = ${onlineUsers},
          offline_users = ${offlineUsers}, restored_count = ${restoredCount},
          errors = ${tx.json(errors as unknown as never)}, finished_at = now()
      WHERE id = ${run!.id}`;

    await tx`
      UPDATE routers
      SET status = 'connected', poll_reachable = true, last_seen = now(), last_polled_at = now(),
          last_sync_at = now(), last_sync_status = 'done', last_sync_error = NULL,
          total_users = ${totalUsers}, online_users = ${onlineUsers}, offline_users = ${offlineUsers}
      WHERE id = ${routerId}`;
    await resolveRouterConnectivityAlert(tx, tenantId, routerId);

    await appendActivity(tx, tenantId, {
      actorId,
      action: "router.user_sync",
      entity: "router",
      entityId: routerId,
      diff: { totalUsers, onlineUsers, offlineUsers, importedCount, restoredCount, removedTrashedCount, skippedUnmatchedCount: skippedUnmatched.length },
    });

    return {
      runId: run!.id,
      status: "done" as const,
      totalUsers,
      onlineUsers,
      offlineUsers,
      routerSecretCount: secrets.length,
      routerActiveCount: actives.length,
      importedCount,
      restoredCount,
      removedTrashedCount,
      skippedUnmatched,
      errors,
    };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    await tx`
      UPDATE router_sync_runs SET status = 'failed', error_reason = ${reason}, finished_at = now() WHERE id = ${run!.id}`;
    if (reason !== "sync_packages_first") {
      const rawKey = e instanceof RouterOsError ? e.reasonKey : "unreachable";
      const classified = classifyRouterErrorReason(rawKey, reason);
      await tx`
        UPDATE routers SET status = 'failed', poll_reachable = false, last_sync_at = now(), last_sync_status = 'failed', last_sync_error = ${classified.reasonText} WHERE id = ${routerId}`;
      await markRouterClientsUnknown(tx, tenantId, routerId);
      await raiseOrUpdateNetworkAlert(tx, {
        tenantId,
        category: "mikrotik",
        alertType: "router_sync_failed",
        severity: "critical",
        dedupKey: `router:${routerId}:down`,
        routerId,
        deviceName: router.name,
        deviceIp: router.host,
        reasonKey: classified.reasonKey,
        reasonText: classified.reasonText,
        details: { detail: reason, routerStatus: "failed" },
      });
    }
    throw e;
  }
}

/**
 * 5. Push a single client secret (create/update/enable/disable) to its assigned live router.
 */
export async function pushClientSecretLive(
  tx: Tx,
  tenantId: string,
  clientId: string,
  kek: Buffer,
  opts?: { clearActiveSession?: boolean; oldPppoeUsername?: string | null },
): Promise<{ pushed: boolean; reasonKey?: string }> {
  const [c] = await tx<{
    id: string;
    code: string;
    name: string;
    pppoe_username: string | null;
    router_id: string | null;
    status: string;
    is_blocked: boolean;
    is_inactive: boolean;
    is_mac_user: boolean;
    mac_address: string | null;
    mac_bound: boolean;
    mac_bind_mode: string;
    static_ip: string | null;
    mikrotik_profile: string;
    real_speed_mbps: number;
    pppoe_password_enc: Buffer | null;
  }[]>`
    SELECT c.id, c.code, c.name, c.pppoe_username, c.router_id, c.status, c.is_blocked, c.is_inactive,
           COALESCE(c.is_mac_user, false) AS is_mac_user,
           c.mac_address, c.mac_bound, c.mac_bind_mode,
           c.static_ip::text, p.mikrotik_profile, p.real_speed_mbps, cs.pppoe_password_enc
    FROM clients c
    JOIN packages p ON p.id = c.package_id
    LEFT JOIN client_secrets cs ON cs.client_id = c.id
    WHERE c.id = ${clientId} AND c.tenant_id = ${tenantId} AND c.deleted_at IS NULL`;
  if (!c || !c.router_id) return { pushed: false, reasonKey: "no_router_assigned" };
  const isDisabled = c.is_blocked || c.is_inactive || c.status === "expired" || c.status === "inactive";
  const conn = await getRouterOpts(tx, tenantId, c.router_id, kek);

  if (c.is_mac_user) {
    if (!c.mac_address) return { pushed: false, reasonKey: "missing_mac_address" };
    const mac = c.mac_address.toUpperCase();
    const queueName = `mac-${c.code}`;
    const speedLimit = `${Math.max(1, Number(c.real_speed_mbps || 10))}M/${Math.max(1, Number(c.real_speed_mbps || 10))}M`;
    const comment = `${c.name} / ${c.code}`;

    await withRouterOs(conn, async (api) => {
      const leases = await api.command(["/ip/dhcp-server/lease/print", `?mac-address=${mac}`]);
      let leaseIp: string | null = c.static_ip ?? null;
      if (leases.length > 0 && leases[0]![".id"]) {
        if (!leaseIp && leases[0]!["address"]) leaseIp = leases[0]!["address"];
        const setLease = [
          "/ip/dhcp-server/lease/set",
          `=.id=${leases[0]![".id"]}`,
          `=comment=${comment}`,
          `=disabled=${isDisabled ? "yes" : "no"}`,
        ];
        if (c.static_ip) setLease.push(`=address=${c.static_ip}`);
        await api.command(setLease);
      } else {
        const addLease = [
          "/ip/dhcp-server/lease/add",
          `=mac-address=${mac}`,
          `=comment=${comment}`,
          `=disabled=${isDisabled ? "yes" : "no"}`,
        ];
        if (c.static_ip) addLease.push(`=address=${c.static_ip}`);
        await api.command(addLease);
      }

      const queues = await api.command(["/queue/simple/print", `?name=${queueName}`]);
      const target = leaseIp ? `${leaseIp}/32` : "0.0.0.0/0";
      if (queues.length > 0 && queues[0]![".id"]) {
        await api.command([
          "/queue/simple/set",
          `=.id=${queues[0]![".id"]}`,
          `=target=${target}`,
          `=max-limit=${speedLimit}`,
          `=disabled=${isDisabled ? "yes" : "no"}`,
          `=comment=${comment} (${mac})`,
        ]);
      } else {
        await api.command([
          "/queue/simple/add",
          `=name=${queueName}`,
          `=target=${target}`,
          `=max-limit=${speedLimit}`,
          `=disabled=${isDisabled ? "yes" : "no"}`,
          `=comment=${comment} (${mac})`,
        ]);
      }
    });
    return { pushed: true };
  }

  if (!c.pppoe_username) return { pushed: false, reasonKey: "missing_username" };
  if (!c.pppoe_password_enc) return { pushed: false, reasonKey: "missing_password" };

  const dek = await unwrapDekFromMaster(tx, tenantId, kek);
  const plainPw = decrypt(c.pppoe_password_enc, dek).toString("utf8");

  const bindCaller = c.mac_bound && c.mac_bind_mode === "block" && c.mac_address ? c.mac_address : "";
  await withRouterOs(conn, async (api) => {
    let existing = await api.command(["/ppp/secret/print", `?name=${c.pppoe_username}`]);
    let renamedFromOld = false;
    if (existing.length === 0 && opts?.oldPppoeUsername && opts.oldPppoeUsername !== c.pppoe_username) {
      existing = await api.command(["/ppp/secret/print", `?name=${opts.oldPppoeUsername}`]);
      if (existing.length > 0 && existing[0]![".id"]) renamedFromOld = true;
    }
    if (existing.length > 0 && existing[0]![".id"]) {
      const cmd = [
        "/ppp/secret/set",
        `=.id=${existing[0]![".id"]}`,
        ...(renamedFromOld ? [`=name=${c.pppoe_username}`] : []),
        `=password=${plainPw}`,
        `=profile=${c.mikrotik_profile}`,
        `=comment=${c.name} / ${c.code}`,
        `=disabled=${isDisabled ? "yes" : "no"}`,
        `=caller-id=${bindCaller}`,
      ];
      if (c.static_ip) cmd.push(`=remote-address=${c.static_ip}`);
      await api.command(cmd);
    } else {
      const cmd = [
        "/ppp/secret/add",
        `=name=${c.pppoe_username}`,
        `=password=${plainPw}`,
        "=service=pppoe",
        `=profile=${c.mikrotik_profile}`,
        `=comment=${c.name} / ${c.code}`,
        `=disabled=${isDisabled ? "yes" : "no"}`,
      ];
      if (bindCaller) cmd.push(`=caller-id=${bindCaller}`);
      if (c.static_ip) cmd.push(`=remote-address=${c.static_ip}`);
      await api.command(cmd);
    }

    if (opts?.clearActiveSession || isDisabled) {
      const active = await api.command(["/ppp/active/print", `?name=${c.pppoe_username}`]);
      for (const a of active) {
        if (a[".id"]) await api.command(["/ppp/active/remove", `=.id=${a[".id"]}`]);
      }
    }
  });

  return { pushed: true };
}

/**
 * Remove a client secret (or MAC DHCP lease + Simple Queue) from its router (e.g. when moved to Trash).
 */
export async function removeClientSecretLive(tx: Tx, tenantId: string, clientId: string, kek: Buffer) {
  const [c] = await tx<{ code: string; pppoe_username: string | null; is_mac_user: boolean; mac_address: string | null; router_id: string | null }[]>`
    SELECT code, pppoe_username, COALESCE(is_mac_user, false) AS is_mac_user, mac_address, router_id
    FROM clients WHERE id = ${clientId} AND tenant_id = ${tenantId}`;
  if (!c || !c.router_id) return { removed: false };
  const conn = await getRouterOpts(tx, tenantId, c.router_id, kek);
  await withRouterOs(conn, async (api) => {
    if (c.is_mac_user) {
      if (c.mac_address) {
        const leases = await api.command(["/ip/dhcp-server/lease/print", `?mac-address=${c.mac_address.toUpperCase()}`]);
        for (const l of leases) {
          if (l[".id"]) await api.command(["/ip/dhcp-server/lease/remove", `=.id=${l[".id"]}`]);
        }
      }
      const queues = await api.command(["/queue/simple/print", `?name=mac-${c.code}`]);
      for (const q of queues) {
        if (q[".id"]) await api.command(["/queue/simple/remove", `=.id=${q[".id"]}`]);
      }
      return;
    }
    if (!c.pppoe_username) return;
    const existing = await api.command(["/ppp/secret/print", `?name=${c.pppoe_username}`]);
    for (const s of existing) {
      if (s[".id"]) await api.command(["/ppp/secret/remove", `=.id=${s[".id"]}`]);
    }
    const active = await api.command(["/ppp/active/print", `?name=${c.pppoe_username}`]);
    for (const a of active) {
      if (a[".id"]) await api.command(["/ppp/active/remove", `=.id=${a[".id"]}`]);
    }
  });
  return { removed: true };
}

/** What every pushed user carries in MikroTik's comment, so the operator can tell who it is in Winbox. */
const routerComment = (c: { name: string; code: string }) => `${c.name} / ${c.code}`;

const isOffOnRouter = (c: { is_blocked: boolean; is_inactive: boolean; status: string }) =>
  c.is_blocked || c.is_inactive || c.status === "expired" || c.status === "inactive";

export interface PushPreviewRow {
  id: string;
  code: string;
  name: string;
  login: string;
  packageName: string;
  profile: string;
  /** Already belongs to this router in the software; false = has no router yet. */
  onThisRouter: boolean;
  action: "create" | "update" | "same";
  /** What a push would overwrite on the router. */
  changes: ("password" | "profile" | "comment" | "turn_on" | "turn_off")[];
  blocked: "profile_missing_on_router" | "missing_password" | "missing_mac" | null;
  comment: string;
  currentComment: string | null;
}

/**
 * Read-only check before a push: every client that could go to this router, and exactly what would change there.
 * Passwords are compared but never returned.
 */
export async function previewBulkPushLive(
  tx: Tx,
  tenantId: string,
  routerId: string,
  kek: Buffer,
  clientIds?: string[],
): Promise<{ routerName: string; items: PushPreviewRow[] }> {
  const [router] = await tx<{ name: string }[]>`
    SELECT name FROM routers WHERE id = ${routerId} AND tenant_id = ${tenantId}`;
  if (!router) throw new Error("router not found");
  const conn = await getRouterOpts(tx, tenantId, routerId, kek);
  const dek = await unwrapDekFromMaster(tx, tenantId, kek);
  const only = clientIds?.length ? clientIds : null;
  const clients = await tx<{
    id: string; code: string; name: string; login: string | null; is_mac_user: boolean; mac_address: string | null;
    status: string; is_blocked: boolean; is_inactive: boolean; router_id: string | null;
    package_name: string; profile: string; pw: Buffer | null;
  }[]>`
    SELECT c.id, c.code, c.name, c.pppoe_username::text AS login, COALESCE(c.is_mac_user, false) AS is_mac_user, c.mac_address,
           c.status, c.is_blocked, c.is_inactive, c.router_id, p.name AS package_name, p.mikrotik_profile AS profile,
           cs.pppoe_password_enc AS pw
    FROM clients c
    JOIN packages p ON p.id = c.package_id
    LEFT JOIN client_secrets cs ON cs.client_id = c.id
    WHERE c.tenant_id = ${tenantId} AND c.deleted_at IS NULL
      AND CASE WHEN ${only}::uuid[] IS NOT NULL THEN c.id = ANY(${only ?? []}::uuid[])
               -- A reseller's own MikroTik never lists the merchant's clients that have no MikroTik.
               ELSE c.router_id = ${routerId}
                 OR (c.router_id IS NULL AND (SELECT r.reseller_id IS NULL FROM routers r WHERE r.id = ${routerId})) END
    ORDER BY c.router_id NULLS LAST, c.created_at`;

  const { profiles, secrets, leases } = await withRouterOs(conn, async (api) => ({
    profiles: await api.command(["/ppp/profile/print"]),
    secrets: await api.command(["/ppp/secret/print"]),
    leases: clients.some((c) => c.is_mac_user) ? await api.command(["/ip/dhcp-server/lease/print"]) : [],
  }));
  const profileSet = new Set(profiles.map((p) => p["name"]));
  const secretByName = new Map(secrets.map((s) => [(s["name"] ?? "").toLowerCase(), s]));
  const leaseByMac = new Map(leases.map((l) => [(l["mac-address"] ?? "").toUpperCase(), l]));

  const items = clients.map((c): PushPreviewRow => {
    const comment = routerComment(c);
    const off = isOffOnRouter(c);
    const live = c.is_mac_user ? leaseByMac.get((c.mac_address ?? "").toUpperCase()) : secretByName.get((c.login ?? "").toLowerCase());
    const blocked = c.is_mac_user
      ? (c.mac_address ? null : "missing_mac")
      : !profileSet.has(c.profile) ? "profile_missing_on_router" : !c.pw || !c.login ? "missing_password" : null;
    const changes: PushPreviewRow["changes"] = [];
    if (live && !blocked) {
      if (!c.is_mac_user) {
        if (live["password"] !== decrypt(c.pw!, dek).toString("utf8")) changes.push("password");
        if ((live["profile"] ?? "") !== c.profile) changes.push("profile");
      }
      if ((live["comment"] ?? "") !== comment) changes.push("comment");
      const offNow = live["disabled"] === "true" || live["disabled"] === "yes";
      if (offNow !== off) changes.push(off ? "turn_off" : "turn_on");
    }
    return {
      id: c.id, code: c.code, name: c.name, login: c.login || c.mac_address || c.code,
      packageName: c.package_name, profile: c.profile, onThisRouter: c.router_id === routerId,
      action: !live ? "create" : changes.length > 0 ? "update" : "same",
      changes, blocked, comment, currentComment: live ? (live["comment"] ?? "") : null,
    };
  });
  return { routerName: router.name, items };
}

/**
 * Bulk Push (Part 7: Unknown Client Push + existing router push) with strict Profile Rule:
 * NEVER creates a profile on the router. Missing profile marks that client's push as Failed with reason.
 * Pushes the given clients and nobody else.
 */
export async function bulkPushClientsLive(
  tx: Tx,
  tenantId: string,
  routerId: string,
  actorId: string | null,
  kek: Buffer,
  clientIds: string[],
) {
  const [router] = await tx<{ id: string; name: string }[]>`
    SELECT id, name FROM routers WHERE id = ${routerId} AND tenant_id = ${tenantId}`;
  if (!router) throw new Error("router not found");

  const conn = await getRouterOpts(tx, tenantId, routerId, kek);
  const dek = await unwrapDekFromMaster(tx, tenantId, kek);

  const clients = await tx<{
    id: string;
    code: string;
    name: string;
    pppoe_username: string | null;
    is_mac_user: boolean;
    mac_address: string | null;
    real_speed_mbps: number;
    status: string;
    is_blocked: boolean;
    is_inactive: boolean;
    static_ip: string | null;
    mikrotik_profile: string;
    pppoe_password_enc: Buffer | null;
  }[]>`
    SELECT c.id, c.code, c.name, c.pppoe_username,
           COALESCE(c.is_mac_user, false) AS is_mac_user, c.mac_address,
           COALESCE(p.real_speed_mbps, p.display_speed_mbps, 10) AS real_speed_mbps,
           c.status, c.is_blocked, c.is_inactive,
           c.static_ip::text, p.mikrotik_profile, cs.pppoe_password_enc
    FROM clients c
    JOIN packages p ON p.id = c.package_id
    LEFT JOIN client_secrets cs ON cs.client_id = c.id
    WHERE c.tenant_id = ${tenantId}
      AND c.deleted_at IS NULL
      AND c.id = ANY(${clientIds}::uuid[])`;

  let created = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  const blockedPackages = new Set<string>();
  const skippedRows: { pppoeUsername: string; profile: string; reason: string }[] = [];
  const failedRows: { clientId: string; pppoeUsername: string; profile: string; status: "pushed" | "failed"; reason: string }[] = [];
  const pushedRows: { clientId: string; pppoeUsername: string; profile: string; status: "pushed" }[] = [];
  const errors: { pppoeUsername: string; reasonKey: string }[] = [];

  await withRouterOs(conn, async (api) => {
    const routerProfiles = await api.command(["/ppp/profile/print"]);
    const profileSet = new Set(routerProfiles.map((p) => p["name"]).filter(Boolean));
    const existingSecrets = await api.command(["/ppp/secret/print"]);
    const secretMap = new Map(existingSecrets.map((s) => [(s["name"] ?? "").toLowerCase(), s]));

    for (const c of clients) {
      const displayIdentity = c.pppoe_username || c.mac_address || c.code;
      const isDisabled = isOffOnRouter(c);
      const comment = `=comment=${routerComment(c)}`;
      if (c.is_mac_user) {
        if (!c.mac_address) {
          failed++;
          failedRows.push({ clientId: c.id, pppoeUsername: displayIdentity, profile: c.mikrotik_profile, status: "failed", reason: "Missing MAC address" });
          errors.push({ pppoeUsername: displayIdentity, reasonKey: "missing_mac" });
          continue;
        }
        try {
          const leases = await api.command(["/ip/dhcp-server/lease/print", `?mac-address=${c.mac_address}`]);
          if (leases[0]?.[".id"]) {
            await api.command(["/ip/dhcp-server/lease/set", `=.id=${leases[0][".id"]}`, comment, `=disabled=${isDisabled ? "yes" : "no"}`]);
            updated++;
          } else {
            const cmd = ["/ip/dhcp-server/lease/add", `=mac-address=${c.mac_address}`, comment, `=disabled=${isDisabled ? "yes" : "no"}`];
            if (c.static_ip) cmd.push(`=address=${c.static_ip}`);
            await api.command(cmd);
            created++;
          }
          const qName = `mac-${c.code}`;
          const speed = `${Math.max(1, c.real_speed_mbps)}M/${Math.max(1, c.real_speed_mbps)}M`;
          const queues = await api.command(["/queue/simple/print", `?name=${qName}`]);
          if (queues[0]?.[".id"]) {
            await api.command(["/queue/simple/set", `=.id=${queues[0][".id"]}`, `=max-limit=${speed}`, `=disabled=${isDisabled ? "yes" : "no"}`]);
          } else if (c.static_ip) {
            await api.command(["/queue/simple/add", `=name=${qName}`, `=target=${c.static_ip}/32`, `=max-limit=${speed}`, `=disabled=${isDisabled ? "yes" : "no"}`]);
          }
          await tx`UPDATE clients SET router_id = ${routerId} WHERE id = ${c.id}`;
          pushedRows.push({ clientId: c.id, pppoeUsername: displayIdentity, profile: c.mikrotik_profile, status: "pushed" });
        } catch (rowErr) {
          const msg = rowErr instanceof Error ? rowErr.message : String(rowErr);
          failed++;
          failedRows.push({ clientId: c.id, pppoeUsername: displayIdentity, profile: c.mikrotik_profile, status: "failed", reason: msg });
          errors.push({ pppoeUsername: displayIdentity, reasonKey: "router_push_failed" });
        }
        continue;
      }
      if (!profileSet.has(c.mikrotik_profile)) {
        skipped++;
        failed++;
        blockedPackages.add(c.mikrotik_profile);
        const reason = `Profile "${c.mikrotik_profile}" not found on ${router.name}`;
        skippedRows.push({ pppoeUsername: displayIdentity, profile: c.mikrotik_profile, reason });
        failedRows.push({ clientId: c.id, pppoeUsername: displayIdentity, profile: c.mikrotik_profile, status: "failed", reason });
        errors.push({ pppoeUsername: displayIdentity, reasonKey: "profile_missing_on_router" });
        continue;
      }
      if (!c.pppoe_password_enc || !c.pppoe_username) {
        failed++;
        failedRows.push({ clientId: c.id, pppoeUsername: displayIdentity, profile: c.mikrotik_profile, status: "failed", reason: "Missing PPPoE password" });
        errors.push({ pppoeUsername: displayIdentity, reasonKey: "missing_password" });
        continue;
      }
      try {
        const plainPw = decrypt(c.pppoe_password_enc, dek).toString("utf8");
        const ex = secretMap.get(c.pppoe_username.toLowerCase());
        if (ex?.[".id"]) {
          await api.command([
            "/ppp/secret/set",
            `=.id=${ex[".id"]}`,
            `=password=${plainPw}`,
            `=profile=${c.mikrotik_profile}`,
            comment,
            `=disabled=${isDisabled ? "yes" : "no"}`,
          ]);
          updated++;
        } else {
          const cmd = [
            "/ppp/secret/add",
            `=name=${c.pppoe_username}`,
            `=password=${plainPw}`,
            "=service=pppoe",
            `=profile=${c.mikrotik_profile}`,
            comment,
            `=disabled=${isDisabled ? "yes" : "no"}`,
          ];
          if (c.static_ip) cmd.push(`=remote-address=${c.static_ip}`);
          await api.command(cmd);
          created++;
        }
        await tx`UPDATE clients SET router_id = ${routerId} WHERE id = ${c.id}`;
        pushedRows.push({ clientId: c.id, pppoeUsername: displayIdentity, profile: c.mikrotik_profile, status: "pushed" });
      } catch (rowErr) {
        const msg = rowErr instanceof Error ? rowErr.message : String(rowErr);
        failed++;
        failedRows.push({ clientId: c.id, pppoeUsername: displayIdentity, profile: c.mikrotik_profile, status: "failed", reason: msg });
        errors.push({ pppoeUsername: displayIdentity, reasonKey: "router_push_failed" });
      }
    }
  });

  const pushed = created + updated;
  const blocked = failed;
  await appendActivity(tx, tenantId, {
    actorId,
    action: "router.bulk_push",
    entity: "router",
    entityId: routerId,
    diff: { created, updated, pushed, skipped, failed, blockedPackages: [...blockedPackages] },
  });

  return { created, updated, pushed, skipped, failed, blocked, blockedPackages: [...blockedPackages], skippedRows, failedRows, pushedRows, errors };
}

/**
 * Part 15: Preview router PPPoE users not yet in software and not in router blacklist.
 */
export async function fetchRouterSyncPreviewLive(
  tx: Tx,
  tenantId: string,
  routerId: string,
  kek: Buffer,
) {
  const selectedProfiles = await tx<{
    profile_name: string;
    package_id: string | null;
    package_name: string | null;
    price_paisa: string | null;
  }[]>`
    SELECT rpp.profile_name, rpp.package_id, p.name AS package_name, p.price_paisa
    FROM router_ppp_profiles rpp
    LEFT JOIN packages p ON p.id = rpp.package_id
    WHERE rpp.router_id = ${routerId} AND rpp.selected_for_sync = true AND rpp.package_id IS NOT NULL`;

  const pkgByProfile = new Map(
    selectedProfiles.map((r) => [
      r.profile_name,
      { packageId: r.package_id!, packageName: r.package_name ?? r.profile_name, pricePaisa: Number(r.price_paisa ?? 0) },
    ]),
  );

  const existingClients = await tx<{ pppoe_username: string }[]>`
    SELECT pppoe_username::text FROM clients WHERE tenant_id = ${tenantId}`;
  const existingSet = new Set(existingClients.map((c) => c.pppoe_username.toLowerCase()));

  const blacklisted = await tx<{ pppoe_username: string }[]>`
    SELECT pppoe_username::text FROM router_user_blacklist WHERE tenant_id = ${tenantId} AND router_id = ${routerId}`;
  const blackSet = new Set(blacklisted.map((b) => b.pppoe_username.toLowerCase()));

  const conn = await getRouterOpts(tx, tenantId, routerId, kek);
  const { secrets, profiles } = await withRouterOs(conn, async (api) => ({
    secrets: await api.command(["/ppp/secret/print"]),
    profiles: await api.command(["/ppp/profile/print"]),
  }));
  const rateByProfile = new Map(profiles.map((p) => [p["name"] ?? "", p["rate-limit"] ?? null]));
  const unmapped = new Map<string, number>();

  const items = [];
  for (const s of secrets) {
    const uname = (s["name"] ?? "").trim();
    if (!uname) continue;
    const key = uname.toLowerCase();
    if (existingSet.has(key) || blackSet.has(key)) continue;
    const prof = (s["profile"] ?? "").trim();
    const mapped = pkgByProfile.get(prof) ?? null;
    if (!mapped && prof) unmapped.set(prof, (unmapped.get(prof) ?? 0) + 1);
    items.push({
      pppoeUsername: uname,
      comment: s["comment"] ?? "",
      profile: prof || "(default)",
      disabled: s["disabled"] === "true" || s["disabled"] === "yes",
      hasPackage: Boolean(mapped),
      packageId: mapped?.packageId ?? null,
      packageName: mapped?.packageName ?? null,
    });
  }

  return {
    hasSyncedPackages: selectedProfiles.length > 0,
    syncedPackageCount: selectedProfiles.length,
    totalSecrets: secrets.length,
    // Profiles whose users cannot be saved until the profile has a package.
    unmappedProfiles: [...unmapped]
      .map(([profile, userCount]) => {
        const rateLimit = rateByProfile.get(profile) ?? null;
        return { profile, userCount, rateLimit, speedMbps: parseRateLimitMbps(rateLimit) };
      })
      .sort((a, b) => b.userCount - a.userCount),
    items,
  };
}

/**
 * Part 15: Save ticked Select Clients DIRECTLY into Clients (approval_status='approved', no Pending state).
 */
export async function importSelectedRouterUsersLive(
  tx: Tx,
  tenantId: string,
  routerId: string,
  actorId: string | null,
  kek: Buffer,
  input: {
    usernames: string[];
    expiresOn: string;
    /** Client ID chosen by the operator, by PPPoE username. Users not listed get the next automatic ID. */
    codes?: Record<string, string>;
  },
) {
  const [router] = await tx<{ id: string; branch_id: string | null; pop_id: string | null; reseller_id: string | null }[]>`
    SELECT id, branch_id, pop_id, reseller_id FROM routers WHERE id = ${routerId} AND tenant_id = ${tenantId}`;
  if (!router) throw new Error("router not found");
  const resolvedBranchId = router.branch_id ?? await resolveDefaultBranchId(tx, tenantId, { routerId });

  const selectedProfiles = await tx<{ profile_name: string; package_id: string }[]>`
    SELECT profile_name, package_id FROM router_ppp_profiles
    WHERE router_id = ${routerId} AND selected_for_sync = true AND package_id IS NOT NULL`;
  if (selectedProfiles.length === 0) {
    throw new Error("sync_packages_first");
  }
  const pkgMap = new Map(selectedProfiles.map((r) => [r.profile_name, r.package_id]));

  const conn = await getRouterOpts(tx, tenantId, routerId, kek);
  const dek = await unwrapDekFromMaster(tx, tenantId, kek);
  const { secrets, actives } = await withRouterOs(conn, async (api) => ({
    secrets: await api.command(["/ppp/secret/print"]),
    actives: await api.command(["/ppp/active/print"]),
  }));
  const activeNames = new Set(actives.map((a) => (a["name"] ?? "").trim().toLowerCase()).filter(Boolean));
  const wanted = new Set(input.usernames.map((u) => u.trim().toLowerCase()).filter(Boolean));

  const customCode = new Map<string, string>();
  for (const [name, code] of Object.entries(input.codes ?? {})) {
    if (wanted.has(name.trim().toLowerCase()) && code.trim()) customCode.set(name.trim().toLowerCase(), code.trim());
  }
  const timesAsked = new Map<string, number>();
  for (const code of customCode.values()) timesAsked.set(code.toLowerCase(), (timesAsked.get(code.toLowerCase()) ?? 0) + 1);
  const takenCodes = new Set(
    (await tx<{ code: string }[]>`
      SELECT lower(code) AS code FROM clients
      WHERE tenant_id = ${tenantId} AND lower(code) = ANY(${[...timesAsked.keys()]}::text[])`).map((r) => r.code),
  );
  // Chosen IDs first, so the automatic series cannot take one of them in the same run.
  const nameOf = (s: Record<string, string>) => (s["name"] ?? "").trim();
  const picked = secrets
    .filter((s) => nameOf(s) && wanted.has(nameOf(s).toLowerCase()))
    .sort((a, b) => Number(customCode.has(nameOf(b).toLowerCase())) - Number(customCode.has(nameOf(a).toLowerCase())));

  const billDay = Math.min(31, Math.max(1, Number(input.expiresOn.slice(8, 10)) || 1));
  const promiseDays = await resolveOwnerPromiseDays(tx, tenantId, router.reseller_id, null);

  let imported = 0;
  let skipped = 0;
  let withoutPassword = 0;
  const importedUsernames: string[] = [];
  const skippedRows: { pppoeUsername: string; reason: string; reasonKey: string }[] = [];
  const skip = (pppoeUsername: string, reasonKey: string, reason: string) => {
    skipped++;
    skippedRows.push({ pppoeUsername, reason, reasonKey });
  };
  let slotsLeft = await clientSlotsLeft(tx, tenantId);

  for (const s of picked) {
    const uname = nameOf(s);
    const prof = (s["profile"] ?? "").trim();
    const pkgId = pkgMap.get(prof);
    if (!pkgId) {
      skip(uname, "no_package", `No package mapped for profile "${prof}"`);
      continue;
    }
    const chosen = customCode.get(uname.toLowerCase()) ?? null;
    if (chosen && (timesAsked.get(chosen.toLowerCase()) ?? 0) > 1) {
      skip(uname, "code_duplicate", `Client ID "${chosen}" is given to more than one user`);
      continue;
    }
    if (chosen && takenCodes.has(chosen.toLowerCase())) {
      skip(uname, "code_taken", `Client ID "${chosen}" already exists`);
      continue;
    }
    const [known] = await tx`SELECT 1 FROM clients WHERE tenant_id = ${tenantId} AND pppoe_username = ${uname}`;
    if (!known && slotsLeft <= 0) {
      skip(uname, "plan_limit", "Client limit of the plan reached");
      continue;
    }

    let code: string;
    try {
      code = await allocateClientCode(tx, tenantId, { pppoeUsername: uname, explicitCode: chosen, resellerId: router.reseller_id });
    } catch (e) {
      if (!(e instanceof Error) || !e.message.endsWith("already exists")) throw e;
      skip(uname, "code_taken", e.message);
      continue;
    }
    if (!known) slotsLeft--;
    // A comment we wrote ourselves is "name / client ID"; keep only the name so the ID is not repeated.
    const comment = (s["comment"] ?? "").trim();
    const tail = ` / ${code}`;
    const clientName = (comment.endsWith(tail) ? comment.slice(0, -tail.length).trim() : comment) || uname;
    const disabled = s["disabled"] === "true" || s["disabled"] === "yes";
    const isOnline = !disabled && activeNames.has(uname.toLowerCase());
    const [cl] = await tx<{ id: string }[]>`
      INSERT INTO clients (
        tenant_id, branch_id, pop_id, router_id, code, name, phone,
        pppoe_username, package_id, bill_day, expires_on, grace_days,
        status, is_online, approval_status, no_expire
      )
      VALUES (
        ${tenantId}, ${resolvedBranchId}, ${router.pop_id}, ${routerId}, ${code},
        ${clientName}, '', ${uname}, ${pkgId}, ${billDay},
        ${input.expiresOn}::date, ${promiseDays},
        ${disabled ? "inactive" : "active"}, ${isOnline}, 'approved', false
      )
      ON CONFLICT (tenant_id, pppoe_username) DO UPDATE SET
        router_id = EXCLUDED.router_id,
        is_online = EXCLUDED.is_online
      RETURNING id`;
    if (cl) {
      // The router hides passwords from users without the "sensitive" policy; never store a made-up one.
      if (s["password"] !== undefined) {
        await tx`
          INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
          VALUES (${cl.id}, ${tenantId}, ${encrypt(s["password"], dek)})
          ON CONFLICT (client_id) DO NOTHING`;
      } else {
        withoutPassword++;
      }
      imported++;
      importedUsernames.push(uname);
    } else {
      skip(uname, "exists", "Already exists in clients");
    }
  }

  const [rc] = await tx<{ total: string; online: string }[]>`
    SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE is_online = true) AS online
    FROM clients WHERE tenant_id = ${tenantId} AND deleted_at IS NULL AND router_id = ${routerId}`;
  await tx`
    UPDATE routers
    SET status = 'connected', poll_reachable = true, last_seen = now(), last_polled_at = now(),
        last_sync_at = now(), last_sync_status = 'done',
        total_users = ${Number(rc?.total ?? 0)},
        online_users = ${Number(rc?.online ?? 0)},
        offline_users = ${Math.max(0, Number(rc?.total ?? 0) - Number(rc?.online ?? 0))}
    WHERE id = ${routerId}`;

  await appendActivity(tx, tenantId, {
    actorId,
    action: "router.select_clients_imported",
    entity: "router",
    entityId: routerId,
    diff: { imported, skipped, customIds: customCode.size, expiresOn: input.expiresOn },
  });

  return {
    imported,
    importedCount: imported,
    importedUsernames,
    withoutPassword,
    skipped,
    skippedRows,
    expiresOn: input.expiresOn,
  };
}

export async function listRouterBlacklist(tx: Tx, tenantId: string, routerId: string) {
  return tx<{ id: string; pppoeUsername: string; reason: string | null; createdAt: string }[]>`
    SELECT id, pppoe_username::text AS "pppoeUsername", reason, created_at::text AS "createdAt"
    FROM router_user_blacklist
    WHERE tenant_id = ${tenantId} AND router_id = ${routerId}
    ORDER BY created_at DESC`;
}

export async function blacklistRouterUsers(
  tx: Tx,
  tenantId: string,
  routerId: string,
  actorId: string | null,
  usernames: string[],
  reason?: string,
) {
  let count = 0;
  for (const u of usernames) {
    const clean = u.trim();
    if (!clean) continue;
    const r = await tx`
      INSERT INTO router_user_blacklist (tenant_id, router_id, pppoe_username, reason, created_by)
      VALUES (${tenantId}, ${routerId}, ${clean}, ${reason ?? null}, ${actorId})
      ON CONFLICT (tenant_id, router_id, pppoe_username) DO NOTHING`;
    count += r.count;
  }
  await appendActivity(tx, tenantId, {
    actorId,
    action: "router.users_blacklisted",
    entity: "router",
    entityId: routerId,
    diff: { count, usernames },
  });
  return { count };
}

export async function unblacklistRouterUser(tx: Tx, tenantId: string, routerId: string, username: string) {
  const r = await tx`
    DELETE FROM router_user_blacklist
    WHERE tenant_id = ${tenantId} AND router_id = ${routerId} AND pppoe_username = ${username}`;
  return { removed: r.count > 0 };
}

/**
 * One-click create a missing profile on the live router using the software package's speed.
 */
export async function createProfileOnRouterLive(
  tx: Tx,
  tenantId: string,
  routerId: string,
  packageId: string,
  kek: Buffer,
) {
  const [pkg] = await tx<{ mikrotik_profile: string; real_speed_mbps: number }[]>`
    SELECT mikrotik_profile, real_speed_mbps FROM packages WHERE id = ${packageId} AND tenant_id = ${tenantId}`;
  if (!pkg) throw new Error("package not found");
  const conn = await getRouterOpts(tx, tenantId, routerId, kek);
  const rateLimit = `${pkg.real_speed_mbps}M/${pkg.real_speed_mbps}M`;
  await withRouterOs(conn, async (api) => {
    await api.command(["/ppp/profile/add", `=name=${pkg.mikrotik_profile}`, `=rate-limit=${rateLimit}`]);
  });
  await tx`
    INSERT INTO router_ppp_profiles (tenant_id, router_id, profile_name, rate_limit, selected_for_sync, package_id)
    VALUES (${tenantId}, ${routerId}, ${pkg.mikrotik_profile}, ${rateLimit}, true, ${packageId})
    ON CONFLICT (router_id, profile_name) DO UPDATE SET selected_for_sync = true, package_id = ${packageId}`;
  return { profileName: pkg.mikrotik_profile, rateLimit };
}

/** Free places in the merchant's plan; Infinity when the plan has no limit. */
async function clientSlotsLeft(tx: Tx, tenantId: string): Promise<number> {
  const [r] = await tx<{ n: number | null }[]>`SELECT client_slots_left(${tenantId}) AS n`;
  return r?.n ?? Infinity;
}

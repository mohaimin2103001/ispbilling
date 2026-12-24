import { dhakaToday } from "@isp/domain";
import { raiseOrUpdateNetworkAlert, resolveNetworkAlertByDedup } from "./alerts.js";
import { appendActivity, enqueue } from "./ledger.js";
import type { Tx } from "./tenant.js";

export type AreaScopeType = "pon" | "box" | "area" | "zone" | "pop";

export interface AreaDownThresholdConfig {
  pon_min_down: number;
  pon_pct: number;
  box_min_down: number;
  box_pct: number;
  area_min_down: number;
  area_pct: number;
  zone_min_down: number;
  zone_pct: number;
  pop_min_down: number;
  pop_pct: number;
  abnormal_bw_mult: number;
}

export const DEFAULT_THRESHOLDS: AreaDownThresholdConfig = {
  pon_min_down: 3,
  pon_pct: 50,
  box_min_down: 5,
  box_pct: 50,
  area_min_down: 10,
  area_pct: 30,
  zone_min_down: 10,
  zone_pct: 30,
  pop_min_down: 20,
  pop_pct: 30,
  abnormal_bw_mult: 3,
};

const SCOPE_ORDER: AreaScopeType[] = ["pon", "box", "area", "zone", "pop"];

function scopeMeetsThreshold(scope: AreaScopeType, down: number, total: number, cfg: AreaDownThresholdConfig): boolean {
  if (total <= 0 || down <= 0) return false;
  const pct = (down / total) * 100;
  if (scope === "pon") return down >= cfg.pon_min_down && pct >= cfg.pon_pct;
  if (scope === "box") return down >= cfg.box_min_down || pct >= cfg.box_pct;
  if (scope === "area") return down >= cfg.area_min_down || pct >= cfg.area_pct;
  if (scope === "zone") return down >= cfg.zone_min_down || pct >= cfg.zone_pct;
  return down >= cfg.pop_min_down || pct >= cfg.pop_pct;
}

function diagnoseCause(dyingGaspCount: number, losNoGaspCount: number, downCount: number): string {
  if (downCount <= 0) return "unknown";
  if (dyingGaspCount > downCount / 2) return "power_outage";
  if (losNoGaspCount >= Math.max(2, Math.ceil(downCount * 0.5))) return "fiber_cut";
  return "unknown";
}

function formatIncidentTelegram(params: {
  lang: "bn" | "en";
  kind: "open" | "update" | "recovery";
  scopeName: string;
  downCount: number;
  totalCount: number;
  probableCause: string;
  cutLocation?: string | null;
  recoveredDurationMin?: number;
}): string {
  const bnCause: Record<string, string> = {
    power_outage: "সম্ভাব্য বিদ্যুৎ বিভ্রাট (Dying Gasp)",
    fiber_cut: "সম্ভাব্য ফাইবার কাটা (LOS)",
    unknown: "কারণ অজানা",
  };
  const enCause: Record<string, string> = {
    power_outage: "Probable power outage (Dying Gasp)",
    fiber_cut: "Probable fiber cut (LOS)",
    unknown: "Unknown cause",
  };
  if (params.lang === "bn") {
    if (params.kind === "recovery") {
      return `✅ এলাকা সচল হয়েছে: ${params.scopeName}\nসক্রিয় হয়েছে: ${params.totalCount - params.downCount}/${params.totalCount} · মোট ডাউন সময়: ${params.recoveredDurationMin ?? 5} মিনিট`;
    }
    const loc = params.cutLocation ? `\nসম্ভাব্য স্থান: ${params.cutLocation}` : "";
    const tag = params.kind === "update" ? "⚠️ আপডেট — এলাকা ডাউন বৃদ্ধি পেয়েছে" : "🚨 এলাকা ডাউন সতর্কতা";
    return `${tag}: ${params.scopeName}\nডাউন: ${params.downCount}/${params.totalCount} জন\nকারণ: ${bnCause[params.probableCause] ?? params.probableCause}${loc}`;
  }
  if (params.kind === "recovery") {
    return `✅ Area Recovered: ${params.scopeName}\nBack online: ${params.totalCount - params.downCount}/${params.totalCount} · Total downtime: ${params.recoveredDurationMin ?? 5} min`;
  }
  const loc = params.cutLocation ? `\nLikely location: ${params.cutLocation}` : "";
  const tag = params.kind === "update" ? "⚠️ UPDATE — Outage grew" : "🚨 AREA DOWN ALERT";
  return `${tag}: ${params.scopeName}\nDown: ${params.downCount}/${params.totalCount}\nProbable cause: ${enCause[params.probableCause] ?? params.probableCause}${loc}`;
}

/**
 * §3 Feature 40: Area Down Telegram Alert detector.
 * - Uses synced OLT ONU + MikroTik online state; Unknown/stale nodes are NEVER counted as down.
 * - Smallest matching scope wins (PON -> Box -> Area -> Zone -> POP).
 * - Lifecycle: Open -> Update (+50% growth) -> Acknowledged -> Recovered (below threshold for 5 min), 10m flap protection.
 * - Reseller-owned scope alerts go to that Reseller's Telegram if configured.
 */
export async function evaluateAreaDownIncidents(tx: Tx, tenantId: string, now = new Date()) {
  const [mp] = await tx<{
    default_lang: string | null;
    alert_thresholds: Partial<AreaDownThresholdConfig> | null;
    telegram_bot_token_enc: Buffer | null;
    telegram_recipients: { chatId?: string }[] | null;
    telegram_notify_incident: boolean;
    telegram_notify_update: boolean;
    telegram_notify_recovery: boolean;
  }[]>`
    SELECT default_lang, alert_thresholds,
           telegram_bot_token_enc, telegram_recipients,
           COALESCE(telegram_notify_incident, true) AS telegram_notify_incident,
           COALESCE(telegram_notify_update, true) AS telegram_notify_update,
           COALESCE(telegram_notify_recovery, true) AS telegram_notify_recovery
    FROM merchant_profiles WHERE tenant_id = ${tenantId} LIMIT 1`;
  const lang: "bn" | "en" = mp?.default_lang === "bn" ? "bn" : "en";
  const cfg: AreaDownThresholdConfig = { ...DEFAULT_THRESHOLDS, ...(mp?.alert_thresholds ?? {}) };
  const telegramConfigured = Boolean(
    mp?.telegram_bot_token_enc &&
    Array.isArray(mp.telegram_recipients) &&
    mp.telegram_recipients.some((x) => Boolean(x?.chatId)),
  );

  const rows = await tx<{
    client_id: string;
    is_online: boolean | null;
    router_id: string | null;
    router_reachable: boolean | null;
    router_last_sync_at: string | null;
    router_status: string | null;
    olt_status: string | null;
    onu_status: string | null;
    pon_port: string | null;
    olt_id: string | null;
    box_id: string | null;
    box_name: string | null;
    area_id: string | null;
    area_name: string | null;
    zone_id: string | null;
    zone_name: string | null;
    pop_id: string | null;
    pop_name: string | null;
    owner_id: string | null;
  }[]>`
    SELECT c.id AS client_id, c.is_online,
           c.router_id, r.poll_reachable AS router_reachable,
           r.last_sync_at::text AS router_last_sync_at, r.status AS router_status,
           olt.status AS olt_status, onu.status AS onu_status, onu.pon_port, onu.olt_id,
           c.splitter_box_id AS box_id, sb.name AS box_name,
           c.area_id, a.name AS area_name,
           c.zone_id, z.name AS zone_name,
           c.pop_id, p.name AS pop_name,
           COALESCE(c.sub_reseller_id, c.reseller_id) AS owner_id
    FROM clients c
    LEFT JOIN routers r ON r.id = c.router_id
    LEFT JOIN LATERAL (
      SELECT o.olt_id, o.pon_port, o.status FROM olt_onus o
      WHERE o.client_id = c.id OR upper(c.last_caller_id_mac) = ANY(o.cpe_macs)
      ORDER BY (upper(c.last_caller_id_mac) = ANY(o.cpe_macs)) DESC NULLS LAST LIMIT 1
    ) onu ON true
    LEFT JOIN olts olt ON olt.id = onu.olt_id
    LEFT JOIN splitter_boxes sb ON sb.id = c.splitter_box_id
    LEFT JOIN areas a ON a.id = c.area_id
    LEFT JOIN zones z ON z.id = c.zone_id
    LEFT JOIN pops p ON p.id = c.pop_id
    WHERE c.tenant_id = ${tenantId}
      AND c.deleted_at IS NULL
      AND c.is_inactive = false
      AND c.status = 'active'`;

  interface BucketStats {
    scopeType: AreaScopeType;
    scopeId: string;
    scopeName: string;
    total: number;
    down: number;
    dyingGasp: number;
    losNoGasp: number;
    boxCounts: Map<string, number>;
    ownerCounts: Map<string, number>;
    clientIds: Set<string>;
  }

  const buckets = new Map<string, BucketStats>();
  const addToBucket = (
    scopeType: AreaScopeType,
    scopeId: string | null,
    scopeName: string | null,
    r: (typeof rows)[number],
    isDownKnown: boolean,
  ) => {
    if (!scopeId || !scopeName) return;
    const key = `${scopeType}:${scopeId}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        scopeType,
        scopeId,
        scopeName,
        total: 0,
        down: 0,
        dyingGasp: 0,
        losNoGasp: 0,
        boxCounts: new Map(),
        ownerCounts: new Map(),
        clientIds: new Set(),
      };
      buckets.set(key, b);
    }
    b.total++;
    b.clientIds.add(r.client_id);
    if (isDownKnown) {
      b.down++;
      if (r.onu_status === "dying_gasp") b.dyingGasp++;
      else if (r.onu_status === "los" || r.onu_status === "offline") b.losNoGasp++;
      if (r.box_name) b.boxCounts.set(r.box_name, (b.boxCounts.get(r.box_name) ?? 0) + 1);
    }
    if (r.owner_id) b.ownerCounts.set(r.owner_id, (b.ownerCounts.get(r.owner_id) ?? 0) + 1);
  };

  let unknownSkippedCount = 0;
  for (const r of rows) {
    // Unknown rule: unreachable/never-synced router, non-online OLT, or unknown ONU is NEVER counted as down
    const routerUnknown =
      Boolean(r.router_id) &&
      (r.router_reachable === false || !r.router_last_sync_at || r.router_status === "unknown");
    const oltUnknown = r.olt_status !== null && r.olt_status !== "online";
    const onuUnknown = r.onu_status === "unknown";
    if (r.is_online === null || routerUnknown || oltUnknown || onuUnknown) {
      unknownSkippedCount++;
      continue;
    }

    const isDown = !r.is_online || (r.onu_status !== null && r.onu_status !== "online");
    addToBucket("pon", r.olt_id && r.pon_port ? `${r.olt_id}:${r.pon_port}` : null, r.pon_port, r, isDown);
    addToBucket("box", r.box_id, r.box_name, r, isDown);
    addToBucket("area", r.area_id, r.area_name, r, isDown);
    addToBucket("zone", r.zone_id, r.zone_name, r, isDown);
    addToBucket("pop", r.pop_id, r.pop_name, r, isDown);
  }

  // Pick triggered buckets with smallest-scope priority
  const triggered: BucketStats[] = [];
  const coveredClients = new Set<string>();
  for (const st of SCOPE_ORDER) {
    for (const b of buckets.values()) {
      if (b.scopeType !== st) continue;
      if (!scopeMeetsThreshold(st, b.down, b.total, cfg)) continue;
      const anyUncovered = [...b.clientIds].some((id) => !coveredClients.has(id));
      if (!anyUncovered && st !== "pon") continue;
      triggered.push(b);
      for (const id of b.clientIds) coveredClients.add(id);
    }
  }

  const triggeredKeys = new Set(triggered.map((b) => `${b.scopeType}:${b.scopeId}`));

  // Open or update triggered incidents
  for (const b of triggered) {
    const [openInc] = await tx<{
      id: string;
      state: string;
      last_reported_down_count: number;
      owner_user_id: string | null;
    }[]>`
      SELECT id, state, last_reported_down_count, owner_user_id
      FROM area_down_incidents
      WHERE tenant_id = ${tenantId} AND scope_type = ${b.scopeType} AND scope_id = ${b.scopeId}
        AND state IN ('open', 'acknowledged')
      LIMIT 1`;

    const cause = diagnoseCause(b.dyingGasp, b.losNoGasp, b.down);
    const topBox = [...b.boxCounts.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
    const boxList = [...b.boxCounts.entries()].map(([boxName, downCount]) => ({ boxName, downCount }));
    const ownerUserId = b.ownerCounts.size === 1 ? [...b.ownerCounts.keys()][0]! : null;

    if (openInc) {
      const grew50 = openInc.state === "open" && b.down >= Math.ceil(openInc.last_reported_down_count * 1.5);
      await tx`
        UPDATE area_down_incidents
        SET down_count = ${b.down}, total_count = ${b.total}, probable_cause = ${cause},
            cut_location = COALESCE(${topBox}, cut_location),
            box_breakdown = ${tx.json(boxList as unknown as never)},
            recovered_below_since = NULL,
            last_reported_down_count = CASE WHEN ${grew50} THEN ${b.down} ELSE last_reported_down_count END,
            updated_at = ${now}
        WHERE id = ${openInc.id}`;
      if (grew50 && mp?.telegram_notify_update !== false) {
        const text = formatIncidentTelegram({
          lang, kind: "update", scopeName: b.scopeName, downCount: b.down, totalCount: b.total, probableCause: cause, cutLocation: topBox,
        });
        await enqueue(tx, tenantId, "notify.telegram", { text, ownerUserId: openInc.owner_user_id ?? ownerUserId, incidentId: openInc.id });
      }
      continue;
    }

    // Flap protection: recently recovered < 10 min ago -> reopen same incident cleanly
    const [recent] = await tx<{ id: string }[]>`
      SELECT id FROM area_down_incidents
      WHERE tenant_id = ${tenantId} AND scope_type = ${b.scopeType} AND scope_id = ${b.scopeId}
        AND state = 'recovered' AND recovered_at >= ${new Date(now.getTime() - 10 * 60_000)}
      ORDER BY recovered_at DESC LIMIT 1`;
    if (recent) {
      await tx`
        UPDATE area_down_incidents
        SET state = 'open', down_count = ${b.down}, total_count = ${b.total}, probable_cause = ${cause},
            recovered_at = NULL, recovered_below_since = NULL, updated_at = ${now}
        WHERE id = ${recent.id}`;
      continue;
    }

    const [created] = await tx<{ id: string }[]>`
      INSERT INTO area_down_incidents (
        tenant_id, owner_user_id, scope_type, scope_id, scope_name, state,
        total_count, down_count, last_reported_down_count, probable_cause, cut_location, box_breakdown
      )
      VALUES (
        ${tenantId}, ${ownerUserId}, ${b.scopeType}, ${b.scopeId}, ${b.scopeName}, 'open',
        ${b.total}, ${b.down}, ${b.down}, ${cause}, ${topBox}, ${tx.json(boxList as unknown as never)}
      )
      RETURNING id`;

    await raiseOrUpdateNetworkAlert(tx, {
      tenantId,
      category: "area_down",
      alertType: "area_down",
      severity: "critical",
      dedupKey: `area_down:${b.scopeType}:${b.scopeId}`,
      deviceName: b.scopeName,
      reasonKey: cause,
      reasonText: `${b.scopeName}: ${b.down}/${b.total} down (${cause})`,
      details: { incidentId: created!.id, scopeType: b.scopeType, downCount: b.down, totalCount: b.total, boxBreakdown: boxList },
    });
    if (mp?.telegram_notify_incident !== false && telegramConfigured) {
      const text = formatIncidentTelegram({
        lang, kind: "open", scopeName: b.scopeName, downCount: b.down, totalCount: b.total, probableCause: cause, cutLocation: topBox,
      });
      await enqueue(tx, tenantId, "notify.telegram", { text, ownerUserId, incidentId: created!.id });
    }
    await appendActivity(tx, tenantId, {
      actorId: null,
      action: "area_down.opened",
      entity: "area_down_incident",
      entityId: created!.id,
      diff: { scopeType: b.scopeType, scopeName: b.scopeName, downCount: b.down, totalCount: b.total, cause },
    });
  }

  // Handle recovery: below threshold continuously for 5 minutes
  const openRows = await tx<{
    id: string;
    scope_type: AreaScopeType;
    scope_id: string;
    scope_name: string;
    owner_user_id: string | null;
    total_count: number;
    down_count: number;
    recovered_below_since: string | null;
    created_at: string;
  }[]>`
    SELECT id, scope_type, scope_id, scope_name, owner_user_id, total_count, down_count,
           recovered_below_since::text, created_at::text
    FROM area_down_incidents
    WHERE tenant_id = ${tenantId} AND state IN ('open', 'acknowledged')`;

  for (const inc of openRows) {
    const key = `${inc.scope_type}:${inc.scope_id}`;
    if (triggeredKeys.has(key)) continue;

    if (!inc.recovered_below_since) {
      await tx`UPDATE area_down_incidents SET recovered_below_since = ${now}, updated_at = ${now} WHERE id = ${inc.id}`;
      continue;
    }
    const belowMs = now.getTime() - new Date(inc.recovered_below_since).getTime();
    if (belowMs >= 5 * 60_000) {
      const curBucket = buckets.get(key);
      const remDown = curBucket?.down ?? 0;
      const tot = curBucket?.total ?? inc.total_count;
      const durMin = Math.max(5, Math.round((now.getTime() - new Date(inc.created_at).getTime()) / 60_000));
      await tx`
        UPDATE area_down_incidents
        SET state = 'recovered', down_count = ${remDown}, recovered_at = ${now}, updated_at = ${now}
        WHERE id = ${inc.id}`;
      await resolveNetworkAlertByDedup(tx, tenantId, `area_down:${inc.scope_type}:${inc.scope_id}`);
      if (mp?.telegram_notify_recovery !== false && telegramConfigured) {
        const text = formatIncidentTelegram({
          lang, kind: "recovery", scopeName: inc.scope_name, downCount: remDown, totalCount: tot, probableCause: "unknown", recoveredDurationMin: durMin,
        });
        await enqueue(tx, tenantId, "notify.telegram", { text, ownerUserId: inc.owner_user_id, incidentId: inc.id });
      }
      await appendActivity(tx, tenantId, {
        actorId: null,
        action: "area_down.recovered",
        entity: "area_down_incident",
        entityId: inc.id,
        diff: { durationMin: durMin, remainingDown: remDown },
      });
    }
  }

  return {
    checkedBuckets: buckets.size,
    triggeredCount: triggered.length,
    unknownSkippedCount,
    telegramConfigured,
  };
}

export async function recoverAreaDownIncident(tx: Tx, tenantId: string, actorId: string | null, incidentId: string) {
  const [inc] = await tx<{
    id: string; scope_type: string; scope_id: string; scope_name: string;
    total_count: number; owner_user_id: string | null; created_at: string; state: string;
  }[]>`
    SELECT id, scope_type, scope_id, scope_name, total_count, owner_user_id, created_at::text, state
    FROM area_down_incidents WHERE id = ${incidentId} AND tenant_id = ${tenantId} FOR UPDATE`;
  if (!inc) throw new Error("incident not found");
  const durMin = Math.max(1, Math.round((Date.now() - new Date(inc.created_at).getTime()) / 60_000));
  await tx`
    UPDATE area_down_incidents
    SET state = 'recovered', down_count = 0, recovered_at = now(), updated_at = now()
    WHERE id = ${incidentId}`;
  await resolveNetworkAlertByDedup(tx, tenantId, `area_down:${inc.scope_type}:${inc.scope_id}`);
  const [mp] = await tx<{ default_lang: string | null; telegram_bot_token_enc: Buffer | null; telegram_recipients: { chatId?: string }[] | null; telegram_notify_recovery: boolean }[]>`
    SELECT default_lang, telegram_bot_token_enc, telegram_recipients, COALESCE(telegram_notify_recovery, true) AS telegram_notify_recovery
    FROM merchant_profiles WHERE tenant_id = ${tenantId} LIMIT 1`;
  const telegramConfigured = Boolean(mp?.telegram_bot_token_enc && Array.isArray(mp.telegram_recipients) && mp.telegram_recipients.some((x) => Boolean(x?.chatId)));
  if (mp?.telegram_notify_recovery !== false && telegramConfigured) {
    const lang: "bn" | "en" = mp?.default_lang === "bn" ? "bn" : "en";
    const text = formatIncidentTelegram({
      lang, kind: "recovery", scopeName: inc.scope_name, downCount: 0, totalCount: inc.total_count, probableCause: "unknown", recoveredDurationMin: durMin,
    });
    await enqueue(tx, tenantId, "notify.telegram", { text, ownerUserId: inc.owner_user_id, incidentId });
  }
  await appendActivity(tx, tenantId, { actorId, action: "area_down.recovered", entity: "area_down_incident", entityId: incidentId, diff: { durationMin: durMin } });
  return { ok: true, state: "recovered", telegramConfigured };
}

/**
 * §13 Abnormal Bandwidth Alert detector (3x normal baseline, >= 14 days data, 1 GB floor, excl highest & package-change days).
 */
export async function checkAbnormalBandwidthAlerts(tx: Tx, tenantId: string, now = new Date()) {
  const today = dhakaToday(now);
  const [mp] = await tx<{
    default_lang: string | null;
    alert_thresholds: Partial<AreaDownThresholdConfig> | null;
    telegram_notify_abnormal_bw: boolean;
  }[]>`
    SELECT default_lang, alert_thresholds, COALESCE(telegram_notify_abnormal_bw, true) AS telegram_notify_abnormal_bw
    FROM merchant_profiles WHERE tenant_id = ${tenantId} LIMIT 1`;
  const mult = Number(mp?.alert_thresholds?.abnormal_bw_mult ?? 3);
  const lang: "bn" | "en" = mp?.default_lang === "bn" ? "bn" : "en";

  const todayRows = await tx<{
    client_id: string;
    name: string;
    pppoe_username: string;
    package_changed_at: string | null;
    today_bytes: string;
    reseller_id: string | null;
    sub_reseller_id: string | null;
  }[]>`
    SELECT b.client_id, c.name, c.pppoe_username::text, to_char(c.package_changed_at, 'YYYY-MM-DD') AS package_changed_at,
           (b.upload_bytes + b.download_bytes)::text AS today_bytes,
           c.reseller_id, c.sub_reseller_id
    FROM bandwidth_daily_aggregates b
    JOIN clients c ON c.id = b.client_id
    WHERE b.tenant_id = ${tenantId} AND b.day = ${today}::date AND c.deleted_at IS NULL`;

  let raised = 0;
  for (const cur of todayRows) {
    // Exclude package-change day
    if (cur.package_changed_at === today) continue;

    const [already] = await tx<{ id: string }[]>`
      SELECT id FROM abnormal_bandwidth_alerts WHERE client_id = ${cur.client_id} AND alert_date = ${today}::date`;
    if (already) continue;

    const hist = await tx<{ day: string; total_bytes: string }[]>`
      SELECT to_char(day, 'YYYY-MM-DD') AS day, (upload_bytes + download_bytes)::text AS total_bytes
      FROM bandwidth_daily_aggregates
      WHERE client_id = ${cur.client_id}
        AND day < ${today}::date
        AND day >= (${today}::date - interval '30 days')
        AND (${cur.package_changed_at ?? null}::date IS NULL OR day <> ${cur.package_changed_at ?? null}::date)
      ORDER BY (upload_bytes + download_bytes) DESC`;

    // Minimum 14 days history guard — never guess
    if (hist.length < 14) continue;

    // Exclude the single highest day
    const trimmed = hist.slice(1).map((h) => Number(h.total_bytes));
    if (trimmed.length === 0) continue;
    const rawAvg = trimmed.reduce((s, x) => s + x, 0) / trimmed.length;
    const ONE_GB = 1024 * 1024 * 1024;
    const baselineBytes = Math.max(ONE_GB, Math.round(rawAvg));
    const todayBytes = Number(cur.today_bytes);
    const ratio = Math.round((todayBytes / baselineBytes) * 100) / 100;

    if (todayBytes >= baselineBytes * mult) {
      const [ins] = await tx<{ id: string }[]>`
        INSERT INTO abnormal_bandwidth_alerts (tenant_id, client_id, alert_date, today_bytes, baseline_bytes, multiple)
        VALUES (${tenantId}, ${cur.client_id}, ${today}::date, ${todayBytes}, ${baselineBytes}, ${ratio})
        ON CONFLICT (tenant_id, client_id, alert_date) DO NOTHING
        RETURNING id`;
      if (ins) {
        raised++;
        const toGb = (b: number) => `${(b / ONE_GB).toFixed(2)} GB`;
        await raiseOrUpdateNetworkAlert(tx, {
          tenantId,
          category: "bandwidth",
          alertType: "abnormal_bandwidth",
          severity: "warning",
          dedupKey: `abnormal_bw:${cur.client_id}:${today}`,
          clientId: cur.client_id,
          deviceName: `${cur.name} (${cur.pppoe_username})`,
          reasonKey: "abnormal_bandwidth",
          reasonText: `${toGb(todayBytes)} today (${ratio}× baseline ${toGb(baselineBytes)})`,
          details: { todayBytes, baselineBytes, multiple: ratio, date: today },
        });
        if (mp?.telegram_notify_abnormal_bw !== false) {
          const text =
            lang === "bn"
              ? `📊 অস্বাভাবিক ব্যান্ডউইথ সতর্কতা\nক্লায়েন্ট: ${cur.name} (${cur.pppoe_username})\nআজকের ব্যবহার: ${toGb(todayBytes)}\nস্বাভাবিক গড়: ${toGb(baselineBytes)} (${ratio} গুণ)`
              : `📊 Abnormal Bandwidth Alert\nClient: ${cur.name} (${cur.pppoe_username})\nToday: ${toGb(todayBytes)}\nBaseline: ${toGb(baselineBytes)} (${ratio}×)`;
          await enqueue(tx, tenantId, "notify.telegram", {
            text,
            ownerUserId: cur.sub_reseller_id ?? cur.reseller_id,
          });
        }
      }
    }
  }
  return { checked: todayRows.length, raised };
}

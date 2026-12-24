import { keyFromBase64 } from "@isp/crypto";
import {
  archiveOldIpLogs,
  blockLocalDeviceHosts,
  checkAbnormalBandwidthAlerts,
  createSql,
  deliverMessages,
  evaluateAreaDownIncidents,
  heartbeat,
  hotspotTick,
  pollTenantOlts,
  pollTenantRouters,
  processCommandQueueBatch,
  rollupOpticalHistory,
  runAutoExpire1159,
  runNightly,
  slaTick,
  tenantTx,
} from "@isp/db";
import { dhakaToday, isDhakaAutoExpireTime } from "@isp/domain";
import { loadEnv } from "./env.js";

/**
 * Scheduler (single instance; SQL is idempotent so an accidental second copy is harmless):
 *  - every minute: SLA reminders / escalation / auto-close for every tenant
 *  - once per Dhaka calendar day after midnight: fixed-day billing + optical rollup + IP archive
 *  - once per Dhaka calendar day at 11:59 (FIXED, not configurable): auto-expire job (Module 8.3)
 */
const env = loadEnv();
const sql = createSql(env.DATABASE_URL, { max: 3 });
const kek = keyFromBase64(env.MASTER_KEY_B64);
blockLocalDeviceHosts(env.NODE_ENV === "production");
let lastBilledDay = "";
let lastExpiredDay = "";
let lastAbnBwHour = "";
let pollingRouters = false;
let pollingOlts = false;
let processingCommands = false;
let syncingHotspot = false;

async function processCommandsTick() {
  if (processingCommands) return;
  processingCommands = true;
  try {
    const tenants = await sql<{ id: string }[]>`SELECT id FROM list_active_tenants()`;
    for (const t of tenants) {
      // One merchant's unreachable router must not hold up everyone else's commands.
      await tenantTx(sql, { tenantId: t.id }, (tx) => processCommandQueueBatch(tx, t.id, kek, 25)).catch((e) => console.error(`commands failed for ${t.id}`, e));
    }
    await heartbeat(sql, "commands", { merchants: tenants.length });
  } catch (e) {
    console.error("command queue tick failed", e);
  } finally {
    processingCommands = false;
  }
}

/** SMS and voice leave here. One merchant's slow gateway must not hold up the others, so each has its own turn. */
const sendingFor = new Set<string>();
async function deliverTick() {
  try {
    const tenants = await sql<{ id: string }[]>`SELECT id FROM list_active_tenants()`;
    for (const { id } of tenants) {
      if (sendingFor.has(id) || sendingFor.size >= 5) continue;
      sendingFor.add(id);
      void deliverMessages(sql, id, kek)
        .catch((e) => console.error(`message delivery failed for ${id}`, e))
        .finally(() => sendingFor.delete(id));
    }
  } catch (e) {
    console.error("message delivery tick failed", e);
  }
}

/** Hotspot on its own clock, so a router that does not answer never holds up billing or SLA work. */
async function hotspotMinute() {
  if (syncingHotspot) return;
  syncingHotspot = true;
  try {
    const tenants = await sql<{ id: string }[]>`SELECT id FROM list_active_tenants()`;
    for (const t of tenants) await hotspotTick(sql, t.id, kek).catch((e) => console.error(`hotspot failed for ${t.id}`, e));
  } catch (e) {
    console.error("hotspot tick failed", e);
  } finally {
    syncingHotspot = false;
  }
}

async function pollOltsTick() {
  if (pollingOlts) return;
  pollingOlts = true;
  try {
    const tenants = await sql<{ id: string }[]>`SELECT id FROM list_active_tenants()`;
    const now = new Date();
    for (const t of tenants) {
      try {
        await pollTenantOlts(sql, t.id, kek);
        await tenantTx(sql, { tenantId: t.id }, (tx) => evaluateAreaDownIncidents(tx, t.id, now));
      } catch (e) {
        console.error(`olt poll failed for ${t.id}`, e);
      }
    }
    await heartbeat(sql, "olts", { merchants: tenants.length });
  } catch (e) {
    console.error("olt poll tick failed", e);
  } finally {
    pollingOlts = false;
  }
}

async function pollRoutersTick() {
  if (pollingRouters) return;
  pollingRouters = true;
  try {
    const tenants = await sql<{ id: string }[]>`SELECT id FROM list_active_tenants()`;
    const now = new Date();
    for (const t of tenants) {
      await tenantTx(sql, { tenantId: t.id }, async (tx) => {
        await pollTenantRouters(tx, t.id, kek, now, { respectSyncInterval: true, reconcileSecrets: true });
        await evaluateAreaDownIncidents(tx, t.id, now);
      }).catch((e) => console.error(`router poll failed for ${t.id}`, e));
    }
    await heartbeat(sql, "routers", { merchants: tenants.length });
  } catch (e) {
    console.error("router poll tick failed", e);
  } finally {
    pollingRouters = false;
  }
}

async function tick() {
  const now = new Date();
  try {
    const tenants = await sql<{ id: string }[]>`SELECT id FROM list_active_tenants()`;
    for (const t of tenants) {
      await tenantTx(sql, { tenantId: t.id }, (tx) => slaTick(tx, t.id, now));
    }
    const today = dhakaToday(now);
    const dhakaHour = new Date(now.getTime() + 6 * 3_600_000).getUTCHours();
    const hourKey = `${today}:${dhakaHour}`;
    if (hourKey !== lastAbnBwHour) {
      for (const t of tenants) {
        await tenantTx(sql, { tenantId: t.id }, (tx) => checkAbnormalBandwidthAlerts(tx, t.id, now));
      }
      lastAbnBwHour = hourKey;
    }

    if (today !== lastBilledDay && dhakaHour >= 0) {
      const r = await runNightly(sql, today);
      for (const t of tenants) {
        await tenantTx(sql, { tenantId: t.id }, async (tx) => {
          await rollupOpticalHistory(tx, t.id);
          await archiveOldIpLogs(tx, t.id, 90);
        });
      }
      lastBilledDay = today;
      console.log(`nightly ${today}:`, r);
    }

    if (today !== lastExpiredDay && isDhakaAutoExpireTime(now)) {
      let expiredCount = 0;
      for (const t of tenants) {
        expiredCount += await tenantTx(sql, { tenantId: t.id }, (tx) => runAutoExpire1159(tx, t.id, today));
      }
      lastExpiredDay = today;
      console.log(`auto-expire 11:59 ${today}: ${expiredCount} clients`);
    }
    await heartbeat(sql, "scheduler", { merchants: tenants.length, lastBilledDay });
  } catch (e) {
    console.error("worker tick failed", e);
  }
}

await tick();
await pollRoutersTick();
setInterval(tick, 60_000);
setInterval(processCommandsTick, 15_000);
setInterval(pollRoutersTick, 30_000);
setInterval(hotspotMinute, 60_000);
setInterval(deliverTick, 5_000);
setInterval(pollOltsTick, 1_800_000);
void pollOltsTick();
console.log("worker started (60s scheduler + 15s command queue + 30s MikroTik poller + 30m OLT poller)");

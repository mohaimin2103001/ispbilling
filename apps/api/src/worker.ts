import {
  archiveOldIpLogs,
  createSql,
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
let lastBilledDay = "";
let lastExpiredDay = "";

async function tick() {
  const now = new Date();
  try {
    const tenants = await sql<{ id: string }[]>`SELECT id FROM list_active_tenants()`;
    for (const t of tenants) {
      await tenantTx(sql, { tenantId: t.id }, (tx) => slaTick(tx, t.id, now));
    }
    const today = dhakaToday(now);
    const dhakaHour = new Date(now.getTime() + 6 * 3_600_000).getUTCHours();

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
  } catch (e) {
    console.error("worker tick failed", e);
  }
}

await tick();
setInterval(tick, 60_000);
console.log("worker started");

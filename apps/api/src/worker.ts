import { createSql, runNightly, slaTick, tenantTx } from "@isp/db";
import { dhakaToday } from "@isp/domain";
import { loadEnv } from "./env.js";

/**
 * Scheduler (single instance; the SQL itself is idempotent so an accidental second copy is harmless):
 *  - every minute: SLA reminders / escalation / auto-close for every tenant
 *  - once per Dhaka calendar day, shortly after midnight: fixed-day billing + expiry sweep
 * The outbox consumer (SMS, router commands) is a separate piece that is not written yet.
 */
const env = loadEnv();
const sql = createSql(env.DATABASE_URL, { max: 3 });
let lastBilledDay = "";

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
      lastBilledDay = today;
      console.log(`nightly ${today}:`, r);
    }
  } catch (e) {
    console.error("worker tick failed", e);
  }
}

await tick();
setInterval(tick, 60_000);
console.log("worker started");

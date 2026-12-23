import { serve } from "@hono/node-server";
import { generateKey } from "@isp/crypto";
import { pollTenantRouters, seedDemoMerchant, tenantTx } from "@isp/db";
import { startTestDb } from "../../../packages/db/test/harness.js";
import { createApp } from "../src/app.js";
import { createTunnelGateway } from "../src/lib/tunnel-gateway.js";

const kek = generateKey();
console.log("Starting embedded PostgreSQL & applying migrations...");
const db = await startTestDb();
const seed = await seedDemoMerchant(db.admin, kek, {
  slug: "autonovaq-demo",
  email: "merchant@autonovaq.test",
  password: "DemoMerchant!2026",
});

const app = createApp({
  sql: db.sql,
  kek,
  webOrigin: process.env.WEB_ORIGIN ?? "http://localhost:3000",
  secureCookies: false,
});

const port = Number(process.env.API_PORT ?? 8787);
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`AutoNovaQ ISP Billing API listening on http://localhost:${info.port}`);
  console.log(`Health check: http://localhost:${info.port}/health`);
  console.log(`Demo Merchant login: merchant@autonovaq.test / DemoMerchant!2026`);
  console.log(`Seeded tenantId: ${seed.tenantId}, routerId: ${seed.routerId}, oltId: ${seed.oltId}`);
});

process.env.TUNNEL_PUBLIC_URL ??= `http://{session}.localhost:${process.env.TUNNEL_PORT ?? 8788}`;
serve({ fetch: createTunnelGateway({ sql: db.sql }).fetch, port: Number(process.env.TUNNEL_PORT ?? 8788) }, (info) => {
  console.log(`Router tunnel gateway on http://localhost:${info.port}`);
});

let polling = false;
async function pollLocal() {
  if (polling) return;
  polling = true;
  try {
    const tenants = await db.sql<{ id: string }[]>`SELECT id FROM list_active_tenants()`;
    const now = new Date();
    for (const t of tenants) {
      await tenantTx(db.sql, { tenantId: t.id }, (tx) => pollTenantRouters(tx, t.id, kek, now));
    }
  } catch {
    // non-fatal on local dev
  } finally {
    polling = false;
  }
}
void pollLocal();
setInterval(pollLocal, 30_000);

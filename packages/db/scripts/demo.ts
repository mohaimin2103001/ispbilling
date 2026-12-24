/**
 * `pnpm demo`: the whole product on this computer with its own throwaway database. No Docker, no setup.
 * `pnpm demo --built` serves the finished build (apps/web/out) instead of the development server: lighter and faster.
 * Data lives in .demo/ (delete the folder to start again). Everything listens on this computer only.
 *
 * Demo sign-ins (never use these on a real server):
 *   Merchant     merchant@autonovaq.test / DemoMerchant!2026     http://localhost:3000/login/
 *   Super admin  admin@autonovaq.test    / DemoSuperAdmin!2026   http://localhost:3000/admin/login/
 *   Customer     user_expired            / pass1234              http://localhost:3000/portal-expire/?pppoe=user_expired
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import postgres from "postgres";
import { createTenantWithOwner } from "../src/bootstrap.js";
import { migrate } from "../src/migrate.js";
import { createPlatformAdmin } from "../src/platform.js";
import { rechargeClientV2 } from "../src/billing-v2.js";
import { seedDemoMerchant } from "../src/seed.js";
import { createSql, tenantTx } from "../src/tenant.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const home = join(root, ".demo");
const data = join(home, "pg");
const PORT = 55432;
const url = (user: string, pw: string) => `postgres://${user}:${pw}@localhost:${PORT}/isp`;
mkdirSync(home, { recursive: true });

const listening = (port: number) =>
  new Promise<boolean>((res) => {
    const s = createConnection({ port, host: "127.0.0.1" });
    s.once("connect", () => (s.destroy(), res(true)));
    s.once("error", () => res(false));
  });

const keyFile = join(home, "master.key");
if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString("base64"));
const kek = readFileSync(keyFile, "utf8").trim();

const pg = new EmbeddedPostgres({ databaseDir: data, user: "postgres", password: "pw", port: PORT, persistent: true, initdbFlags: ["--encoding=UTF8", "--locale=C"], onLog: () => {}, onError: () => {} });
const fresh = !existsSync(join(data, "PG_VERSION"));
const running = await listening(PORT);
if (!running) {
  if (fresh) await pg.initialise();
  else rmSync(join(data, "postmaster.pid"), { force: true }); // left behind when the last run was killed
  await pg.start();
  if (fresh) await pg.createDatabase("isp");
}
await migrate(url("postgres", "pw"));
const admin = postgres(url("postgres", "pw"), { max: 2, onnotice: () => {} });
await admin.unsafe(`ALTER ROLE isp_app PASSWORD 'apppw'; ALTER ROLE isp_platform PASSWORD 'platformpw'`);

const [seeded] = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM tenants`;
if (!seeded!.n) await seed();
await admin.end();

async function seed() {
  console.log("Filling the demo database…");
  const sql = createSql(url("postgres", "pw"), { max: 2 });
  const demo = await seedDemoMerchant(sql, Buffer.from(kek, "base64"));
  // 192.0.2.x is reserved for documentation, so the demo never talks to a real device.
  await admin`UPDATE routers SET host = '192.0.2.1'`;
  await admin`UPDATE olts SET host = '192.0.2.10'`;
  await admin`UPDATE tenants SET plan_code = 'business', plan_capacity = 1000, status = 'active', trial_ends_at = NULL, plan_expires_at = now() + interval '20 days' WHERE id = ${demo.tenantId}`;
  await admin`INSERT INTO send_money_numbers (tenant_id, provider, phone_number, label) VALUES (${demo.tenantId}, 'bkash', '01700000001', 'Office'), (${demo.tenantId}, 'nagad', '01800000001', 'Office')`;
  const today = new Date(Date.now() + 6 * 3_600_000);
  for (let i = 9; i <= 48; i++) {
    const n = String(i).padStart(5, "0");
    const [c] = await admin<{ id: string }[]>`
      INSERT INTO clients (tenant_id, branch_id, pop_id, zone_id, area_id, router_id, code, name, phone, pppoe_username, package_id, bill_day, expires_on, created_at)
      VALUES (${demo.tenantId}, ${demo.branchId}, ${demo.popId}, ${demo.zoneId}, ${demo.areaId}, ${demo.routerId}, ${`C-${n}`}, ${`Demo Customer ${i}`}, ${`+88017110${n}`},
              ${`demo${n}`}, ${demo.packageIds[i % 2]!}, ${1 + (i % 28)}, (now() AT TIME ZONE 'Asia/Dhaka')::date + ${(i % 12) - 1}::int, now() - ${`${i % 28} days`}::interval) RETURNING id`;
    if (i % 3) {
      await tenantTx(sql, { tenantId: demo.tenantId, userId: demo.merchantUserId }, (tx) =>
        rechargeClientV2(tx, {
          tenantId: demo.tenantId, clientId: c!.id, collectorId: demo.merchantUserId, billingMonth: today.toISOString().slice(0, 7), paymentMethodUi: "cash",
          paidAmountPaisa: i % 2 ? 100_000 : 50_000, paymentDate: today.toISOString().slice(0, 10), idempotencyKey: `demo-${i}`,
        }));
      await admin`UPDATE payments SET received_at = now() - ${`${i % 25} days`}::interval WHERE client_id = ${c!.id}`;
    }
  }
  await admin`UPDATE counters SET value = 48 WHERE tenant_id = ${demo.tenantId} AND name = 'client_code'`;
  for (const [slug, name, days] of [["padma-demo", "Padma Demo Net", 5], ["jamuna-demo", "Jamuna Demo Online", 25]] as const) {
    await createTenantWithOwner(sql, { slug, name, ownerEmail: `${slug}@autonovaq.test`, ownerName: "Demo Owner", ownerPassword: "DemoMerchant!2026", trialDays: days });
  }
  await admin`UPDATE platform_settings SET bkash_number = '01700000000', nagad_number = '01800000000', support_phone = '01700000000'`;
  await createPlatformAdmin(sql, { email: "admin@autonovaq.test", name: "Demo Super Admin", role: "owner", password: "DemoSuperAdmin!2026" });
  await sql.end();
}

const env = {
  ...process.env, NODE_ENV: "development", API_PORT: "8787", API_HOST: "127.0.0.1", WEB_ORIGIN: "http://localhost:3000", MASTER_KEY_B64: kek,
  DATABASE_URL: url("isp_app", "apppw"), DATABASE_PLATFORM_URL: url("isp_platform", "platformpw"),
};
const children: ChildProcess[] = [];
const run = (cwd: string, args: string[]) => children.push(spawn(process.execPath, args, { cwd: join(root, cwd), env, stdio: "inherit" }));
run("apps/api", ["--import", "tsx", "src/server.ts"]);
run("apps/api", ["--import", "tsx", "src/worker.ts"]);
if (process.argv.includes("--built")) serveBuilt();
else if (!process.argv.includes("--no-web")) run("apps/web", ["node_modules/next/dist/bin/next", "dev", "-p", "3000", "-H", "localhost"]);

function serveBuilt() {
  const out = join(root, "apps", "web", "out");
  if (!existsSync(join(out, "index.html"))) throw new Error("No build found. Run: pnpm --filter @isp/web build");
  const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".txt": "text/plain", ".woff2": "font/woff2", ".png": "image/png", ".ico": "image/x-icon" };
  createServer((req, res) => {
    let path = "";
    try {
      path = normalize(join(out, decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname)));
    } catch { /* a broken address gets the 404 page */ }
    if (existsSync(path) && statSync(path).isDirectory()) path = join(path, "index.html");
    const found = path.startsWith(out + sep) && existsSync(path);
    const file = found ? path : join(out, "404.html");
    // Files can vanish while the web app is being rebuilt: answer, and keep the database and API running.
    const stream = createReadStream(file);
    stream.once("open", () => {
      res.writeHead(found ? 200 : 404, { "content-type": types[extname(file)] ?? "application/octet-stream" });
      stream.pipe(res);
    });
    stream.on("error", () => {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(503, { "content-type": "text/plain", "retry-after": "30" });
      res.end("The web app is being rebuilt. Try again in a minute.");
    });
  }).listen(3000, "localhost");
}

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill();
  if (!running) await pg.stop().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
console.log("Demo is starting on http://localhost:3000 (sign-ins: packages/db/scripts/demo.ts)");

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import postgres from "postgres";
import { migrate } from "../src/migrate.js";
import { createSql, type Sql } from "../src/tenant.js";

export interface TestDb {
  /** restricted app role (RLS applies) */
  sql: Sql;
  /** owner role (bypasses RLS) — for seeding and assertions only */
  admin: postgres.Sql;
  /** super admin console role */
  platformSql: Sql;
  stop: () => Promise<void>;
}

const freePort = () =>
  new Promise<number>((res, rej) => {
    const s = createServer();
    s.listen(0, () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
    s.on("error", rej);
  });

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const server = (databaseDir: string, port: number) =>
  new EmbeddedPostgres({
    databaseDir, user: "postgres", password: "pw", port, persistent: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    // Throwaway data: skip waiting for the disk.
    postgresFlags: ["-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"],
    onLog: () => {}, onError: () => {},
  });

/** Changes whenever a migration or the vendor list changes, so a stale copy can never be used. */
function templatePath() {
  const h = createHash("sha256");
  for (const f of readdirSync(migrationsDir).filter((x) => x.endsWith(".sql")).sort()) h.update(f).update(readFileSync(join(migrationsDir, f)));
  for (const f of ["src/migrate.ts", "data/mac-vendors.tsv"]) h.update(readFileSync(join(migrationsDir, "..", f)));
  return join(tmpdir(), `isp-pg-template-${h.digest("hex").slice(0, 16)}`);
}

/** An empty, fully migrated database directory. Built once per set of migrations, then copied. */
async function freshDataDir(dir: string): Promise<void> {
  const template = templatePath();
  if (!existsSync(template)) {
    const build = mkdtempSync(join(tmpdir(), "isp-pg-build-"));
    const port = await freePort();
    const pg = server(build, port);
    await pg.initialise();
    await pg.start();
    await pg.createDatabase("isp");
    const url = `postgres://postgres:pw@localhost:${port}/isp`;
    await migrate(url);
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe("CHECKPOINT");
    await admin.end({ timeout: 2 });
    await pg.stop();
    try {
      renameSync(build, template); // another test file may have finished first
    } catch {
      if (existsSync(template)) rmSync(build, { recursive: true, force: true });
      else cpSync(build, template, { recursive: true });
    }
  }
  cpSync(template, dir, { recursive: true });
  rmSync(join(dir, "postmaster.pid"), { force: true });
}

export async function startTestDb(): Promise<TestDb> {
  const dir = mkdtempSync(join(tmpdir(), "isp-pg-"));
  await freshDataDir(dir);
  const port = await freePort();
  const pg = server(dir, port);
  await pg.start();
  const admin = postgres(`postgres://postgres:pw@localhost:${port}/isp`, { max: 2, onnotice: () => {} });
  await admin.unsafe(`ALTER ROLE isp_app PASSWORD 'apppw'; ALTER ROLE isp_platform PASSWORD 'platformpw'`);
  const sql = createSql(`postgres://isp_app:apppw@localhost:${port}/isp`, { max: 4 });
  const platformSql = createSql(`postgres://isp_platform:platformpw@localhost:${port}/isp`, { max: 3 });
  return {
    sql,
    admin,
    platformSql,
    stop: async () => {
      await sql.end({ timeout: 2 });
      await platformSql.end({ timeout: 2 });
      await admin.end({ timeout: 2 });
      await pg.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

/** Seed a tenant with a package and N clients; returns ids. Uses the owner connection. */
export async function seedTenant(admin: postgres.Sql, slug: string, clients = 1) {
  const [t] = await admin<{ id: string }[]>`INSERT INTO tenants (slug, name, status) VALUES (${slug}, ${slug}, 'active') RETURNING id`;
  const tenantId = t!.id;
  const [p] = await admin<{ id: string }[]>`
    INSERT INTO packages (tenant_id, name, price_paisa, real_speed_mbps, display_speed_mbps, mikrotik_profile)
    VALUES (${tenantId}, '10 Mbps', 80000, 10, 15, 'p10') RETURNING id`;
  const ids: string[] = [];
  for (let i = 0; i < clients; i++) {
    const [c] = await admin<{ id: string }[]>`
      INSERT INTO clients (tenant_id, code, name, phone, pppoe_username, package_id, bill_day)
      VALUES (${tenantId}, ${`C-${i + 1}`}, ${`Client ${i + 1}`}, ${`+88017000000${String(i).padStart(2, "0")}`}, ${`${slug}-user${i + 1}`}, ${p!.id}, 10)
      RETURNING id`;
    ids.push(c!.id);
  }
  return { tenantId, packageId: p!.id, clientIds: ids };
}

export async function addInvoice(admin: postgres.Sql, tenantId: string, clientId: string, period: string, total: number, no: string) {
  await admin`INSERT INTO invoices (tenant_id, client_id, invoice_no, period, total_paisa, due_paisa) VALUES (${tenantId}, ${clientId}, ${no}, ${period}, ${total}, ${total})`;
  await admin`UPDATE clients SET due_paisa = due_paisa + ${total} WHERE id = ${clientId}`;
}

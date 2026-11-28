import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import postgres from "postgres";
import { migrate } from "../src/migrate.js";
import { createSql, type Sql } from "../src/tenant.js";

export interface TestDb {
  /** restricted app role (RLS applies) */
  sql: Sql;
  /** owner role (bypasses RLS) — for seeding and assertions only */
  admin: postgres.Sql;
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

export async function startTestDb(): Promise<TestDb> {
  const dir = mkdtempSync(join(tmpdir(), "isp-pg-"));
  const port = await freePort();
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false, initdbFlags: ["--encoding=UTF8", "--locale=C"], onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("isp");
  const adminUrl = `postgres://postgres:pw@localhost:${port}/isp`;
  await migrate(adminUrl);
  const admin = postgres(adminUrl, { max: 2, onnotice: () => {} });
  await admin.unsafe(`ALTER ROLE isp_app PASSWORD 'apppw'`);
  const sql = createSql(`postgres://isp_app:apppw@localhost:${port}/isp`, { max: 4 });
  return {
    sql,
    admin,
    stop: async () => {
      await sql.end({ timeout: 2 });
      await admin.end({ timeout: 2 });
      await pg.stop();
      rmSync(dir, { recursive: true, force: true });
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

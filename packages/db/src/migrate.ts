import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

/** Fills mac_vendors from data/mac-vendors.tsv, only when the file has changed since the last run. */
async function loadMacVendors(sql: postgres.Sql, done: Set<string>) {
  const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "data", "mac-vendors.tsv"), "utf8");
  const rows = text.split(/\r?\n/).filter((l) => l && !l.startsWith("#")).map((l) => l.split("\t") as [string, string]);
  const version = `data/mac-vendors.tsv@${createHash("sha256").update(rows.join("\n")).digest("hex").slice(0, 16)}`;
  if (done.has(version)) return;
  await sql.begin(async (tx) => {
    await tx`DELETE FROM mac_vendors`;
    await tx`INSERT INTO mac_vendors (prefix, name) SELECT * FROM unnest(${rows.map((r) => r[0])}::text[], ${rows.map((r) => r[1])}::text[])`;
    await tx`DELETE FROM schema_migrations WHERE name LIKE 'data/mac-vendors.tsv@%'`;
    await tx`INSERT INTO schema_migrations (name) VALUES (${version})`;
  });
}

/** Applies migrations/*.sql in order, each in its own transaction. Run as the owner role, not isp_app. */
export async function migrate(url: string, dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations")) {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await sql`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
    const done = new Set((await sql<{ name: string }[]>`SELECT name FROM schema_migrations`).map((r) => r.name));
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      const body = readFileSync(join(dir, f), "utf8");
      await sql.begin(async (tx) => {
        await tx.unsafe(body);
        await tx`INSERT INTO schema_migrations (name) VALUES (${f})`;
      });
      console.log(`applied ${f}`);
    }
    await loadMacVendors(sql, done);
    // New tables must become visible to the super admin console too, minus their secrets.
    await sql`SELECT grant_platform_access()`;
  } finally {
    await sql.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const url = process.env.DATABASE_ADMIN_URL;
  if (!url) {
    console.error("DATABASE_ADMIN_URL is required");
    process.exit(1);
  }
  migrate(url).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

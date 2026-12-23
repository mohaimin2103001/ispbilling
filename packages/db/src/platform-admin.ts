import { createPlatformAdmin } from "./platform.js";
import { createSql } from "./tenant.js";

/**
 * Creates the first super admin (and gives the console role its password).
 *   DATABASE_ADMIN_URL, SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD (12+ characters), [SUPER_ADMIN_NAME]
 * The password is read from the environment so that it never lands in the shell history.
 */
const e = process.env;
if (!e.DATABASE_ADMIN_URL || !e.SUPER_ADMIN_EMAIL || !e.SUPER_ADMIN_PASSWORD) {
  console.error("Required env: DATABASE_ADMIN_URL SUPER_ADMIN_EMAIL SUPER_ADMIN_PASSWORD [SUPER_ADMIN_NAME]");
  process.exit(1);
}
const sql = createSql(e.DATABASE_ADMIN_URL, { max: 1 });
try {
  const id = await createPlatformAdmin(sql, {
    email: e.SUPER_ADMIN_EMAIL,
    name: e.SUPER_ADMIN_NAME ?? "Super Admin",
    role: "owner",
    password: e.SUPER_ADMIN_PASSWORD,
  });
  console.log(`super admin created (${id})`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await sql.end();
}

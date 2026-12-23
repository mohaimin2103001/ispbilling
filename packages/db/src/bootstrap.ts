import { hashPassword } from "@isp/crypto";
import type postgres from "postgres";
import { DEFAULT_TOPICS } from "./tickets.js";

export interface BootstrapInput {
  slug: string;
  name: string;
  ownerEmail: string;
  ownerName: string;
  ownerPassword: string;
  trialDays?: number;
  capacity?: number;
  planCode?: string;
  phone?: string | null;
  district?: string | null;
  source?: "manual" | "signup" | "super_admin";
}

/**
 * Create a tenant (7-day trial by default), its first branch, the Merchant owner and default ticket
 * topics. Run with the owner or platform connection, never the app role.
 */
export async function createTenantWithOwner(admin: postgres.Sql, i: BootstrapInput) {
  if (i.ownerPassword.length < 10) throw new Error("owner password must be at least 10 characters");
  const hash = await hashPassword(i.ownerPassword);
  return admin.begin(async (tx) => {
    const [t] = await tx<{ id: string }[]>`
      INSERT INTO tenants (slug, name, status, trial_ends_at, plan_code, plan_capacity, contact_name, contact_phone, contact_email, district, signup_source)
      VALUES (${i.slug}, ${i.name}, 'trial', now() + make_interval(days => ${i.trialDays ?? 7}), ${i.planCode ?? "business"}, ${i.capacity ?? 500},
              ${i.ownerName}, ${i.phone ?? null}, ${i.ownerEmail}, ${i.district ?? null}, ${i.source ?? "manual"}) RETURNING id`;
    const tenantId = t!.id;
    await tx`INSERT INTO branches (tenant_id, name) VALUES (${tenantId}, 'Main')`;
    const [u] = await tx<{ id: string }[]>`
      INSERT INTO users (tenant_id, email, name, role, password_hash)
      VALUES (${tenantId}, ${i.ownerEmail}, ${i.ownerName}, 'merchant', ${hash}) RETURNING id`;
    for (const tp of DEFAULT_TOPICS) {
      await tx`
        INSERT INTO ticket_topics (tenant_id, name, team, sla_hours, checklist_steps, is_new_connection)
        VALUES (${tenantId}, ${tp.name}, ${tp.team}, ${tp.slaHours}, ${tx.json(tp.steps ?? [])}, ${Boolean(tp.isNewConnection)})`;
    }
    return { tenantId, ownerId: u!.id };
  });
}

if (process.argv[1]?.endsWith("bootstrap.ts") || process.argv[1]?.endsWith("bootstrap.js")) {
  const { default: pg } = await import("postgres");
  const e = process.env;
  const url = e.DATABASE_ADMIN_URL;
  if (!url || !e.TENANT_SLUG || !e.TENANT_NAME || !e.OWNER_EMAIL || !e.OWNER_PASSWORD) {
    console.error("Required env: DATABASE_ADMIN_URL TENANT_SLUG TENANT_NAME OWNER_EMAIL OWNER_PASSWORD [OWNER_NAME]");
    process.exit(1);
  }
  const admin = pg(url, { max: 1 });
  try {
    const r = await createTenantWithOwner(admin, {
      slug: e.TENANT_SLUG,
      name: e.TENANT_NAME,
      ownerEmail: e.OWNER_EMAIL,
      ownerName: e.OWNER_NAME ?? "Owner",
      ownerPassword: e.OWNER_PASSWORD,
    });
    console.log(`created tenant ${r.tenantId}`);
  } finally {
    await admin.end();
  }
}

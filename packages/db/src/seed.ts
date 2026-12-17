import { encrypt } from "@isp/crypto";
import { createTenantWithOwner } from "./bootstrap.js";
import { tenantTx, type Sql } from "./tenant.js";
import { unwrapDekFromMaster } from "./seed-helpers.js";

export interface DemoSeedResult {
  tenantId: string;
  merchantUserId: string;
  branchId: string;
  popId: string;
  zoneId: string;
  areaId: string;
  boxId: string;
  routerId: string;
  oltId: string;
  packageIds: string[];
  clientIds: Record<string, string>;
}

/**
 * Deliverable 4: Seed data for one demo Merchant
 * (packages, POPs, clients in every state: active, due, expired, VIP, Free, blocked, inactive, MAC user).
 */
export async function seedDemoMerchant(
  sql: Sql,
  kek: Buffer,
  opts?: { slug?: string; email?: string; password?: string },
): Promise<DemoSeedResult> {
  const boot = await createTenantWithOwner(sql, {
    slug: opts?.slug ?? "autonovaq-demo",
    name: "AutoNovaQ Demo ISP",
    ownerEmail: opts?.email ?? "merchant@autonovaq.test",
    ownerName: "Demo Merchant",
    ownerPassword: opts?.password ?? "DemoMerchant!2026",
  });

  return tenantTx(sql, { tenantId: boot.tenantId, userId: boot.ownerId }, async (tx) => {
    const [branch] = await tx<{ id: string }[]>`
      INSERT INTO branches (tenant_id, name) VALUES (${boot.tenantId}, 'Rajshahi Main Branch') RETURNING id`;
    const [pop] = await tx<{ id: string }[]>`
      INSERT INTO pops (tenant_id, branch_id, name) VALUES (${boot.tenantId}, ${branch!.id}, 'Rajshahi POP') RETURNING id`;
    const [zone] = await tx<{ id: string }[]>`
      INSERT INTO zones (tenant_id, pop_id, name) VALUES (${boot.tenantId}, ${pop!.id}, 'Binodpur Zone') RETURNING id`;
    const [area] = await tx<{ id: string }[]>`
      INSERT INTO areas (tenant_id, pop_id, zone_id, name) VALUES (${boot.tenantId}, ${pop!.id}, ${zone!.id}, 'Mondoler Mor') RETURNING id`;
    const [box] = await tx<{ id: string }[]>`
      INSERT INTO splitter_boxes (tenant_id, pop_id, area_id, name, capacity)
      VALUES (${boot.tenantId}, ${pop!.id}, ${area!.id}, 'Box-MM-01', 16) RETURNING id`;

    const dek = await unwrapDekFromMaster(tx, boot.tenantId, kek);

    const [router] = await tx<{ id: string }[]>`
      INSERT INTO routers (tenant_id, branch_id, pop_id, name, host, api_port, username, auto_heal)
      VALUES (${boot.tenantId}, ${branch!.id}, ${pop!.id}, 'Core-CCR-1036', '10.10.0.1', 8728, 'api_user', true)
      RETURNING id`;
    await tx`
      UPDATE routers SET password_enc = ${encrypt("router-secret", dek)}
      WHERE id = ${router!.id}`;

    const [olt] = await tx<{ id: string }[]>`
      INSERT INTO olts (tenant_id, branch_id, pop_id, name, host, sys_object_id, brand, pon_type)
      VALUES (${boot.tenantId}, ${branch!.id}, ${pop!.id}, 'OLT-BDCOM-01', '10.10.0.10', '1.3.6.1.4.1.3320.1.1.1', 'BDCOM EPON', 'epon')
      RETURNING id`;

    const [pkg10] = await tx<{ id: string }[]>`
      INSERT INTO packages (tenant_id, name, price_paisa, real_speed_mbps, display_speed_mbps, bdix_speed_mbps, mikrotik_profile)
      VALUES (${boot.tenantId}, 'Home 10Mbps', 50000, 10, 15, 100, 'prof-10m') RETURNING id`;
    const [pkg20] = await tx<{ id: string }[]>`
      INSERT INTO packages (tenant_id, name, price_paisa, real_speed_mbps, display_speed_mbps, bdix_speed_mbps, mikrotik_profile, burst_enabled)
      VALUES (${boot.tenantId}, 'Pro 20Mbps', 100000, 20, 25, 100, 'prof-20m', true) RETURNING id`;

    await tx`
      INSERT INTO router_ppp_profiles (tenant_id, router_id, profile_name, selected_for_sync, package_id)
      VALUES
        (${boot.tenantId}, ${router!.id}, 'prof-10m', true, ${pkg10!.id}),
        (${boot.tenantId}, ${router!.id}, 'prof-20m', true, ${pkg20!.id})
      ON CONFLICT (router_id, profile_name) DO UPDATE SET
        selected_for_sync = true,
        package_id = EXCLUDED.package_id`;

    const specs = [
      { key: "active", code: "C-00001", name: "Active User", phone: "+8801711000001", pppoe: "user_active", status: "active", type: "regular", due: 0, blocked: false, inactive: false, mac: false, macAddr: null },
      { key: "due", code: "C-00002", name: "Due User", phone: "+8801711000002", pppoe: "user_due", status: "due", type: "regular", due: 50000, blocked: false, inactive: false, mac: false, macAddr: null },
      { key: "expired", code: "C-00003", name: "Expired User", phone: "+8801711000003", pppoe: "user_expired", status: "expired", type: "regular", due: 50000, blocked: false, inactive: false, mac: false, macAddr: null },
      { key: "vip", code: "C-00004", name: "VIP User", phone: "+8801711000004", pppoe: "user_vip", status: "active", type: "vip", due: 100000, blocked: false, inactive: false, mac: false, macAddr: null },
      { key: "free", code: "C-00005", name: "Free User", phone: "+8801711000005", pppoe: "user_free", status: "active", type: "free", due: 0, blocked: false, inactive: false, mac: false, macAddr: null },
      { key: "blocked", code: "C-00006", name: "Blocked User", phone: "+8801711000006", pppoe: "user_blocked", status: "blocked", type: "regular", due: 50000, blocked: true, inactive: false, mac: false, macAddr: null },
      { key: "inactive", code: "C-00007", name: "Inactive User", phone: "+8801711000007", pppoe: "user_inactive", status: "inactive", type: "regular", due: 0, blocked: false, inactive: true, mac: false, macAddr: null },
      { key: "mac_user", code: "C-00008", name: "MAC User", phone: "+8801711000008", pppoe: "mac_aa11bb22", status: "active", type: "regular", due: 0, blocked: false, inactive: false, mac: true, macAddr: "AA:11:BB:22:33:44" },
    ];

    const clientIds: Record<string, string> = {};
    for (const s of specs) {
      const expiresSql =
        s.type === "vip" || s.type === "free"
          ? tx`null::date`
          : s.status === "expired" || s.status === "blocked"
            ? tx`(now() AT TIME ZONE 'Asia/Dhaka')::date - 5`
            : tx`(now() AT TIME ZONE 'Asia/Dhaka')::date + 15`;
      const [cl] = await tx<{ id: string }[]>`
        INSERT INTO clients (
          tenant_id, branch_id, pop_id, zone_id, area_id, splitter_box_id, router_id,
          code, name, phone, pppoe_username, package_id, bill_day, status, client_type,
          due_paisa, is_blocked, is_inactive, is_mac_user, mac_address, expires_on
        )
        VALUES (
          ${boot.tenantId}, ${branch!.id}, ${pop!.id}, ${zone!.id}, ${area!.id}, ${box!.id}, ${router!.id},
          ${s.code}, ${s.name}, ${s.phone}, ${s.pppoe}, ${pkg10!.id}, 5, ${s.status}, ${s.type},
          ${s.due}, ${s.blocked}, ${s.inactive}, ${s.mac}, ${s.macAddr}, ${expiresSql}
        )
        RETURNING id`;
      clientIds[s.key] = cl!.id;
      const enc = encrypt("pass1234", dek);
      await tx`
        INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
        VALUES (${cl!.id}, ${boot.tenantId}, ${enc})`;
    }

    await tx`
      INSERT INTO counters (tenant_id, name, value) VALUES (${boot.tenantId}, 'client_code', ${specs.length})
      ON CONFLICT (tenant_id, name) DO UPDATE SET value = GREATEST(counters.value, ${specs.length})`;

    return {
      tenantId: boot.tenantId,
      merchantUserId: boot.ownerId,
      branchId: branch!.id,
      popId: pop!.id,
      zoneId: zone!.id,
      areaId: area!.id,
      boxId: box!.id,
      routerId: router!.id,
      oltId: olt!.id,
      packageIds: [pkg10!.id, pkg20!.id],
      clientIds,
    };
  });
}

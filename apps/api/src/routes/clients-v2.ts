import { isResellerRole } from "@isp/authz";
import { encrypt } from "@isp/crypto";
import { appendActivity, createProRataFirstInvoice, enqueue, pushClientSecretLive, tenantTx } from "@isp/db";
import { dhakaToday, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { getBranchScope, requirePermission, sanitizeForReseller } from "../middleware.js";
import { tenantDek } from "../secrets.js";

export const clientsV2 = new Hono<AppEnv>();

const TERMINATE_CAUSE_KEY: Record<string, string> = {
  "User-Request": "client_router_or_pppoe_disconnected",
  "Lost-Carrier": "fiber_or_cable_disconnected",
  "Lost-Service": "onu_power_or_link_lost",
  "Session-Timeout": "billing_or_session_timeout",
  "Admin-Reset": "admin_or_auto_expire_reset",
};

/**
 * Check duplicate PPPoE username for Step 1 of the 3-step wizard.
 */
clientsV2.get("/check-username", requirePermission("clients.create"), async (c) => {
  const user = c.get("user");
  const username = (c.req.query("username") ?? "").trim();
  if (!username) return c.json({ exists: false });

  const [existing] = await tenantTx(c.get("deps").sql, user, (tx) => tx<{
    id: string;
    code: string;
    name: string;
    pppoe_username: string;
  }[]>`
    SELECT id, code, name, pppoe_username
    FROM clients
    WHERE pppoe_username = ${username}
    LIMIT 1`);

  if (!existing) return c.json({ exists: false });
  return c.json({
    exists: true,
    existingClient: {
      id: existing.id,
      code: existing.code,
      name: existing.name,
      pppoeUsername: existing.pppoe_username,
    },
  });
});

/**
 * Full 3-Step Client Add Wizard submission (created atomically on Finish).
 */
clientsV2.post(
  "/full",
  requirePermission("clients.create"),
  zValidator("json", z.object({
    // Step 1 (6 required ★ + optional connectionType / routerId)
    pppoeUsername: z.string().trim().min(2).max(64),
    pppoePassword: z.string().min(4).max(128),
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().min(10).max(20),
    packageId: z.string().uuid(),
    expireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    connectionType: z.enum(["pppoe", "mac"]).default("pppoe"),
    macAddress: z.string().max(32).nullable().optional(),
    routerId: z.string().uuid().nullable().optional(),
    // Step 2 (all optional)
    popId: z.string().uuid().nullable().optional(),
    zoneId: z.string().uuid().nullable().optional(),
    areaId: z.string().uuid().nullable().optional(),
    subArea: z.string().max(120).nullable().optional(),
    address: z.string().max(300).nullable().optional(),
    nidNumber: z.string().max(24).nullable().optional(),
    photoDataUrl: z.string().max(2_000_000).nullable().optional(),
    nidDocBase64: z.string().max(4_000_000).nullable().optional(),
    email: z.string().max(120).nullable().optional(),
    altPhone: z.string().max(20).nullable().optional(),
    googleMapsLink: z.string().max(300).nullable().optional(),
    // Step 3 (all optional)
    billDay: z.number().int().min(1).max(31).optional(),
    permanentDiscountTaka: z.number().nonnegative().default(0),
    clientType: z.enum(["regular", "vip", "free"]).default("regular"),
    resellerId: z.string().uuid().nullable().optional(),
    onuVendor: z.string().max(64).nullable().optional(),
    onuMac: z.string().max(32).nullable().optional(),
    fiberMetersUsed: z.number().int().nonnegative().nullable().optional(),
    notes: z.string().max(500).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const branchId = getBranchScope(user);
    const resellerId = isResellerRole(user.role) ? user.userId : (b.resellerId ?? null);
    const billDay = b.billDay ?? Number(b.expireDate.slice(8, 10));

    let lat: number | null = null;
    let lng: number | null = null;
    if (b.googleMapsLink) {
      const m = b.googleMapsLink.match(/(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
      if (m) {
        lat = Number(m[1]);
        lng = Number(m[2]);
      }
    }

    const created = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [dup] = await tx<{ id: string; code: string; name: string }[]>`
        SELECT id, code, name FROM clients WHERE pppoe_username = ${b.pppoeUsername} LIMIT 1`;
      if (dup) {
        throw new HTTPException(409, { message: `pppoeUsername already belongs to ${dup.name} (${dup.code})` });
      }

      const [pkg] = await tx<{ id: string; mikrotik_profile: string }[]>`
        SELECT id, mikrotik_profile FROM packages WHERE id = ${b.packageId}`;
      if (!pkg) throw new HTTPException(400, { message: "package not found" });

      const [cnt] = await tx<{ value: string }[]>`
        INSERT INTO counters (tenant_id, name, value) VALUES (${user.tenantId}, 'client_code', 1)
        ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1 RETURNING value`;
      const code = `C-${String(Number(cnt!.value)).padStart(5, "0")}`;

      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const nidEnc = b.nidNumber ? encrypt(b.nidNumber, dek) : null;
      const nidLast4 = b.nidNumber ? b.nidNumber.slice(-4) : null;
      const nidDocEnc = b.nidDocBase64 ? encrypt(b.nidDocBase64, dek) : null;

      const [cl] = await tx<{ id: string }[]>`
        INSERT INTO clients (
          tenant_id, branch_id, reseller_id, router_id, pop_id, zone_id, area_id, sub_area,
          code, name, phone, alt_phone, email, address, pppoe_username,
          package_id, bill_day, expires_on, client_type, billing_system, creation_mode,
          is_mac_user, mac_address, discount_paisa, latitude, longitude,
          nid_enc, nid_last4, photo_data_url, nid_doc_enc, onu_vendor, onu_mac, fiber_meters_used, notes
        )
        VALUES (
          ${user.tenantId}, ${branchId}, ${resellerId}, ${b.routerId ?? null}, ${b.popId ?? null},
          ${b.zoneId ?? null}, ${b.areaId ?? null}, ${b.subArea ?? null},
          ${code}, ${b.name}, ${b.phone}, ${b.altPhone ?? null}, ${b.email ?? null}, ${b.address ?? null},
          ${b.pppoeUsername}, ${b.packageId}, ${billDay}, ${b.expireDate},
          ${b.clientType}, 'fixed_date', 'full',
          ${b.connectionType === "mac"}, ${b.macAddress ?? null}, ${takaToPaisa(b.permanentDiscountTaka)},
          ${lat}, ${lng}, ${nidEnc}, ${nidLast4}, ${b.photoDataUrl ?? null}, ${nidDocEnc},
          ${b.onuVendor ?? null}, ${b.onuMac ?? null}, ${b.fiberMetersUsed ?? null}, ${b.notes ?? null}
        )
        RETURNING id`;

      const enc = encrypt(b.pppoePassword, dek);
      await tx`
        INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
        VALUES (${cl!.id}, ${user.tenantId}, ${enc})`;

      // Optional fiber deduction from Inventory if a Fiber item type exists
      if (b.fiberMetersUsed && b.fiberMetersUsed > 0) {
        const [fiberType] = await tx<{ id: string }[]>`
          SELECT id FROM item_types WHERE name ILIKE '%fiber%' LIMIT 1`;
        if (fiberType) {
          await tx`
            INSERT INTO stock_ledger (tenant_id, item_type_id, delta, reason, client_id, actor_id)
            VALUES (${user.tenantId}, ${fiberType.id}, ${-b.fiberMetersUsed}, 'client_install', ${cl!.id}, ${user.userId})`;
        }
      }

      await enqueue(tx, user.tenantId, "net.provision_secret", {
        clientId: cl!.id,
        pppoeUsername: b.pppoeUsername,
        profile: pkg.mikrotik_profile,
      });

      let livePushed = false;
      if (b.routerId) {
        try {
          const res = await pushClientSecretLive(tx, user.tenantId, cl!.id, c.get("deps").kek);
          livePushed = res.pushed;
        } catch {
          // Router unreachable; outbox job already queued
        }
      }

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "client.created_full",
        entity: "client",
        entityId: cl!.id,
        diff: { pppoeUsername: b.pppoeUsername, clientType: b.clientType, livePushed },
      });

      return { id: cl!.id, code, livePushed };
    });

    return c.json(created, 201);
  },
);

/**
 * Module 3: Add Customer (Less Info) — only 6 required fields:
 * PPPoE Username, PPPoE Password, Full Name, Phone, Package, Expire Date.
 * Immediately provisions MikroTik secret via outbox.
 */
clientsV2.post(
  "/less-info",
  requirePermission("clients.create"),
  zValidator("json", z.object({
    pppoeUsername: z.string().trim().min(2).max(64),
    pppoePassword: z.string().min(4).max(128),
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().min(10).max(20),
    packageId: z.string().uuid(),
    expireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    routerId: z.string().uuid().optional(),
    staticIp: z.string().optional(),
    clientType: z.enum(["regular", "free", "vip"]).default("regular"),
    billingSystem: z.enum(["fixed_date", "date_to_date"]).default("fixed_date"),
    proRataFirstBill: z.boolean().default(false),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const branchId = getBranchScope(user);
    const resellerId = isResellerRole(user.role) ? user.userId : null;
    const billDay = Number(b.expireDate.slice(8, 10));

    const created = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [pkg] = await tx<{ id: string; price_paisa: string; mikrotik_profile: string }[]>`
        SELECT id, price_paisa, mikrotik_profile FROM packages WHERE id = ${b.packageId}`;
      if (!pkg) throw new HTTPException(400, { message: "package not found" });

      const [cnt] = await tx<{ value: string }[]>`
        INSERT INTO counters (tenant_id, name, value) VALUES (${user.tenantId}, 'client_code', 1)
        ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1 RETURNING value`;
      const code = `C-${String(Number(cnt!.value)).padStart(5, "0")}`;

      const [cl] = await tx<{ id: string }[]>`
        INSERT INTO clients (
          tenant_id, branch_id, reseller_id, router_id, static_ip, code, name, phone, pppoe_username,
          package_id, bill_day, expires_on, client_type, billing_system, creation_mode
        )
        VALUES (
          ${user.tenantId}, ${branchId}, ${resellerId}, ${b.routerId ?? null}, ${b.staticIp ?? null}::inet,
          ${code}, ${b.name}, ${b.phone}, ${b.pppoeUsername}, ${b.packageId}, ${billDay}, ${b.expireDate},
          ${b.clientType}, ${b.billingSystem}, 'less_info'
        )
        RETURNING id`;

      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const enc = encrypt(b.pppoePassword, dek);
      await tx`
        INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
        VALUES (${cl!.id}, ${user.tenantId}, ${enc})`;

      if (b.proRataFirstBill && b.clientType !== "free") {
        await createProRataFirstInvoice(tx, user.tenantId, cl!.id, Number(pkg.price_paisa), dhakaToday(), billDay);
      }

      await enqueue(tx, user.tenantId, "net.provision_secret", {
        clientId: cl!.id,
        pppoeUsername: b.pppoeUsername,
        profile: pkg.mikrotik_profile,
      });

      let livePushed = false;
      if (b.routerId) {
        try {
          const res = await pushClientSecretLive(tx, user.tenantId, cl!.id, c.get("deps").kek);
          livePushed = res.pushed;
        } catch {
          // Router unreachable at creation time; outbox job already queued
        }
      }

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "client.created_less_info",
        entity: "client",
        entityId: cl!.id,
        diff: { pppoeUsername: b.pppoeUsername, clientType: b.clientType, livePushed },
      });

      return { id: cl!.id, code, livePushed };
    }).catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new HTTPException(409, { message: "pppoeUsername already exists" });
      }
      throw e;
    });

    return c.json(created, 201);
  },
);

/**
 * Module 3: Dense Client Profile with completeness indicator, Google Maps URL,
 * session state, ONU link, payment history, activity history, and prev/next navigation.
 */
clientsV2.get("/:id/profile", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const branchScope = getBranchScope(user);
  const resellerScope = isResellerRole(user.role) ? user.userId : null;

  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cl] = await tx<Record<string, unknown>[]>`
      SELECT c.id, c.code, c.name, c.phone, c.address, c.pppoe_username AS "pppoeUsername",
             c.branch_id AS "branchId", c.pop_id AS "popId", c.zone_id AS "zoneId",
             c.area_id AS "areaId", c.splitter_box_id AS "splitterBoxId",
             c.status, c.client_type AS "clientType", c.billing_system AS "billingSystem",
             c.creation_mode AS "creationMode", c.bill_day AS "billDay",
             c.due_paisa AS "duePaisa", c.advance_paisa AS "advancePaisa",
             c.discount_paisa AS "discountPaisa", c.no_expire AS "noExpire",
             c.is_blocked AS "isBlocked", c.is_inactive AS "isInactive",
             c.is_mac_user AS "isMacUser", c.mac_address AS "macAddress",
             c.is_online AS "isOnline", c.last_logout_at AS "lastLogoutAt",
             c.last_terminate_cause AS "lastTerminateCause",
             c.latitude, c.longitude,
             to_char(c.expires_on, 'YYYY-MM-DD') AS "expiresOn",
             to_char(c.due_run_until, 'YYYY-MM-DD') AS "dueRunUntil",
             p.id AS "packageId", p.name AS "packageName", p.price_paisa AS "packagePricePaisa",
             p.real_speed_mbps AS "realSpeedMbps", p.display_speed_mbps AS "displaySpeedMbps"
      FROM clients c
      JOIN packages p ON p.id = c.package_id
      WHERE c.id = ${id} AND c.deleted_at IS NULL
        AND (${branchScope}::uuid IS NULL OR c.branch_id = ${branchScope})
        AND (${resellerScope}::uuid IS NULL OR c.reseller_id = ${resellerScope})`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });

    const [onu] = await tx`
      SELECT id, olt_id AS "oltId", pon_port AS "ponPort", onu_index AS "onuIndex",
             mac_address AS "macAddress", serial_number AS "serialNumber",
             status, rx_power_dbm AS "rxPowerDbm", tx_power_dbm AS "txPowerDbm",
             weak_signal AS "weakSignal"
      FROM olt_onus WHERE client_id = ${id} LIMIT 1`;

    const payments = await tx`
      SELECT id, amount_paisa AS "amountPaisa", method, channel, trx_id AS "trxId",
             discount_paisa AS "discountPaisa", received_at AS "receivedAt"
      FROM payments WHERE client_id = ${id} ORDER BY received_at DESC LIMIT 20`;

    const activities = await tx`
      SELECT id, seq, actor_id AS "actorId", action, diff, created_at AS "createdAt"
      FROM activity_log WHERE entity = 'client' AND entity_id = ${id}
      ORDER BY seq DESC LIMIT 25`;

    const [nav] = await tx<{ prev_id: string | null; next_id: string | null }[]>`
      SELECT
        (SELECT id FROM clients WHERE deleted_at IS NULL AND code < ${String(cl["code"])}
           AND (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})
           AND (${resellerScope}::uuid IS NULL OR reseller_id = ${resellerScope})
         ORDER BY code DESC LIMIT 1) AS prev_id,
        (SELECT id FROM clients WHERE deleted_at IS NULL AND code > ${String(cl["code"])}
           AND (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})
           AND (${resellerScope}::uuid IS NULL OR reseller_id = ${resellerScope})
         ORDER BY code ASC LIMIT 1) AS next_id`;

    return { cl, onu: onu ?? null, payments, activities, nav: { prevId: nav?.prev_id ?? null, nextId: nav?.next_id ?? null } };
  });

  // Completeness indicator
  const missingFields: string[] = [];
  if (!data.cl["address"]) missingFields.push("address");
  if (!data.cl["popId"]) missingFields.push("popId");
  if (!data.cl["areaId"]) missingFields.push("areaId");
  if (data.cl["latitude"] == null || data.cl["longitude"] == null) missingFields.push("location");
  const completenessPercent = Math.round(((4 - missingFields.length) / 4) * 100);

  const lat = data.cl["latitude"] as number | null;
  const lng = data.cl["longitude"] as number | null;
  const googleMapsUrl = lat != null && lng != null ? `https://www.google.com/maps?q=${lat},${lng}` : null;

  const isOnline = Boolean(data.cl["isOnline"]);
  const terminateCause = (data.cl["lastTerminateCause"] as string | null) ?? null;
  const sessionState = isOnline
    ? { state: "online" as const }
    : {
        state: "offline" as const,
        lastLogoutAt: data.cl["lastLogoutAt"],
        terminateCause,
        probableReasonKey: terminateCause ? (TERMINATE_CAUSE_KEY[terminateCause] ?? "unknown") : "unknown",
      };

  return c.json({
    client: sanitizeForReseller(user, data.cl),
    completeness: { missingFields, completenessPercent },
    googleMapsUrl,
    sessionState,
    onu: data.onu,
    payments: data.payments,
    activities: data.activities,
    navigation: data.nav,
  });
});

/** Module 3: Block / Unblock — ONLY Merchant can Block and re-activate a Blocked client. */
clientsV2.post("/:id/block", requirePermission("clients.block"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant") throw new HTTPException(403, { message: "only merchant can block a client" });
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cl] = await tx<{ status: string }[]>`
      UPDATE clients
      SET is_blocked = true, blocked_at = now(), blocked_by = ${user.userId},
          status = 'blocked', version = version + 1
      WHERE id = ${id} AND deleted_at IS NULL
      RETURNING status`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });
    await enqueue(tx, user.tenantId, "net.disable", { clientId: id, reason: "blocked" });
    try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek, { clearActiveSession: true }); } catch { /* outbox fallback */ }
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.blocked", entity: "client", entityId: id });
  });
  return c.json({ ok: true, status: "blocked" });
});

clientsV2.post("/:id/unblock", requirePermission("clients.block"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant") throw new HTTPException(403, { message: "only merchant can reactivate a blocked client" });
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cl] = await tx<{ is_inactive: boolean }[]>`
      UPDATE clients
      SET is_blocked = false, blocked_at = NULL, blocked_by = NULL,
          status = CASE WHEN is_inactive THEN 'inactive' ELSE 'active' END,
          version = version + 1
      WHERE id = ${id} AND deleted_at IS NULL
      RETURNING is_inactive`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });
    if (!cl.is_inactive) {
      await enqueue(tx, user.tenantId, "net.enable", { clientId: id, reason: "unblocked" });
      try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek); } catch { /* outbox fallback */ }
    }
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.unblocked", entity: "client", entityId: id });
  });
  return c.json({ ok: true });
});

/** Module 3: Inactive (separate from Block — never merged). */
clientsV2.post("/:id/inactive", requirePermission("clients.edit"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cl] = await tx<{ is_blocked: boolean }[]>`
      SELECT is_blocked FROM clients WHERE id = ${id} AND deleted_at IS NULL FOR UPDATE`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });
    await tx`
      UPDATE clients SET is_inactive = true, inactive_at = now(),
        status = CASE WHEN is_blocked THEN 'blocked' ELSE 'inactive' END,
        version = version + 1
      WHERE id = ${id}`;
    await enqueue(tx, user.tenantId, "net.disable", { clientId: id, reason: "inactive" });
    try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek, { clearActiveSession: true }); } catch { /* outbox fallback */ }
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.made_inactive", entity: "client", entityId: id });
  });
  return c.json({ ok: true });
});

clientsV2.post("/:id/reactivate", requirePermission("clients.edit"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cl] = await tx<{ is_blocked: boolean }[]>`
      SELECT is_blocked FROM clients WHERE id = ${id} AND deleted_at IS NULL FOR UPDATE`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });
    if (cl.is_blocked) {
      throw new HTTPException(403, { message: "blocked client can only be reactivated by merchant unblock" });
    }
    await tx`
      UPDATE clients SET is_inactive = false, inactive_at = NULL, status = 'active', version = version + 1
      WHERE id = ${id}`;
    await enqueue(tx, user.tenantId, "net.enable", { clientId: id, reason: "reactivated" });
    try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek); } catch { /* outbox fallback */ }
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.reactivated", entity: "client", entityId: id });
  });
  return c.json({ ok: true });
});

/** Module 3: PPPoE password change — encrypts + syncs to router immediately. */
clientsV2.post(
  "/:id/pppoe-password",
  requirePermission("clients.edit"),
  zValidator("json", z.object({ newPassword: z.string().min(4).max(128) })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const { newPassword } = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cl] = await tx<{ pppoe_username: string }[]>`
        SELECT pppoe_username FROM clients WHERE id = ${id} AND deleted_at IS NULL`;
      if (!cl) throw new HTTPException(404, { message: "client not found" });
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const enc = encrypt(newPassword, dek);
      await tx`
        INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
        VALUES (${id}, ${user.tenantId}, ${enc})
        ON CONFLICT (client_id) DO UPDATE SET pppoe_password_enc = EXCLUDED.pppoe_password_enc`;
      await enqueue(tx, user.tenantId, "net.update_password", { clientId: id, pppoeUsername: cl.pppoe_username });
      try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek, { clearActiveSession: true }); } catch { /* outbox fallback */ }
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.pppoe_password_changed", entity: "client", entityId: id });
    });
    return c.json({ ok: true });
  },
);

clientsV2.get("/:id/bandwidth", requirePermission("clients.view"), async (c) => {
  const id = c.req.param("id");
  return c.json({
    clientId: id,
    unit: "kbps",
    samples: [],
    noteKey: "live_router_telemetry_interface",
  });
});

clientsV2.get("/:id/subscriber-form", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cl] = await tx`
      SELECT c.code, c.name, c.phone, c.address, c.pppoe_username AS "pppoeUsername",
             p.name AS "packageName", p.display_speed_mbps AS "displaySpeedMbps", p.price_paisa AS "pricePaisa"
      FROM clients c JOIN packages p ON p.id = c.package_id
      WHERE c.id = ${id} AND c.deleted_at IS NULL`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });
    return cl;
  });
  return c.json({ formType: "subscriber_form_v1", subscriber: row });
});

/** Module 3: Client views/filters (new, unauthorized, due-report, session-log, counts) + POP/Box filters. */
clientsV2.get("/views/:view", requirePermission("clients.list"), async (c) => {
  const user = c.get("user");
  const view = c.req.param("view");
  const branchScope = getBranchScope(user);
  const resellerScope = isResellerRole(user.role) ? user.userId : null;
  const popId = c.req.query("popId") ?? null;
  const boxId = c.req.query("boxId") ?? null;

  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    if (view === "unauthorized") {
      return tx`
        SELECT id, router_id AS "routerId", pppoe_username AS "pppoeUsername",
               mac_address AS "macAddress", ip_address::text AS "ipAddress",
               detected_at AS "detectedAt", resolved
        FROM unauthorized_logins WHERE resolved = false ORDER BY detected_at DESC LIMIT 100`;
    }
    if (view === "counts") {
      const [cnt] = await tx`
        SELECT
          COUNT(*) FILTER (WHERE status = 'active' AND is_inactive = false) AS active,
          COUNT(*) FILTER (WHERE is_inactive = true) AS inactive,
          COUNT(*) FILTER (WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Dhaka')) AS "newThisMonth"
        FROM clients
        WHERE deleted_at IS NULL
          AND (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})
          AND (${resellerScope}::uuid IS NULL OR reseller_id = ${resellerScope})
          AND (${popId}::uuid IS NULL OR pop_id = ${popId})
          AND (${boxId}::uuid IS NULL OR splitter_box_id = ${boxId})`;
      return cnt;
    }
    if (view === "due-report") {
      return tx`
        SELECT id, code, name, phone, pppoe_username AS "pppoeUsername", due_paisa AS "duePaisa",
               status, to_char(expires_on, 'YYYY-MM-DD') AS "expiresOn"
        FROM clients
        WHERE deleted_at IS NULL AND client_type <> 'free' AND due_paisa > 0
          AND (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})
          AND (${resellerScope}::uuid IS NULL OR reseller_id = ${resellerScope})
          AND (${popId}::uuid IS NULL OR pop_id = ${popId})
          AND (${boxId}::uuid IS NULL OR splitter_box_id = ${boxId})
        ORDER BY due_paisa DESC LIMIT 200`;
    }
    if (view === "session-log") {
      return tx`
        SELECT id, router_id AS "routerId", client_id AS "clientId", pppoe_username AS "pppoeUsername",
               assigned_ip::text AS "assignedIp", mac_address AS "macAddress",
               started_at AS "startedAt", ended_at AS "endedAt", terminate_cause AS "terminateCause"
        FROM ip_sessions ORDER BY started_at DESC LIMIT 200`;
    }
    // "new" or default
    return tx`
      SELECT id, code, name, phone, pppoe_username AS "pppoeUsername", status, created_at AS "createdAt"
      FROM clients
      WHERE deleted_at IS NULL
        AND (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})
        AND (${resellerScope}::uuid IS NULL OR reseller_id = ${resellerScope})
        AND (${popId}::uuid IS NULL OR pop_id = ${popId})
        AND (${boxId}::uuid IS NULL OR splitter_box_id = ${boxId})
      ORDER BY created_at DESC LIMIT 100`;
  });

  return c.json({ view, items: Array.isArray(data) ? data.map((r) => sanitizeForReseller(user, r as Record<string, unknown>)) : data });
});

/** Module 3: Bulk import keyed on PPPoE Username. */
clientsV2.post(
  "/import",
  requirePermission("clients.create"),
  zValidator("json", z.object({
    items: z.array(z.object({
      pppoeUsername: z.string().trim().min(2).max(64),
      pppoePassword: z.string().min(4).max(128),
      name: z.string().trim().min(1).max(120),
      phone: z.string().trim().min(10).max(20),
      packageId: z.string().uuid(),
      billDay: z.number().int().min(1).max(31).default(1),
      clientType: z.enum(["regular", "free", "vip"]).default("regular"),
    })).min(1).max(500),
  })),
  async (c) => {
    const user = c.get("user");
    const { items } = c.req.valid("json");
    const branchId = getBranchScope(user);
    const resellerId = isResellerRole(user.role) ? user.userId : null;

    const result = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      let imported = 0;
      let skipped = 0;
      for (const item of items) {
        const [cnt] = await tx<{ value: string }[]>`
          INSERT INTO counters (tenant_id, name, value) VALUES (${user.tenantId}, 'client_code', 1)
          ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1 RETURNING value`;
        const code = `C-${String(Number(cnt!.value)).padStart(5, "0")}`;
        const ins = await tx<{ id: string }[]>`
          INSERT INTO clients (
            tenant_id, branch_id, reseller_id, code, name, phone, pppoe_username,
            package_id, bill_day, client_type
          )
          VALUES (
            ${user.tenantId}, ${branchId}, ${resellerId}, ${code}, ${item.name}, ${item.phone},
            ${item.pppoeUsername}, ${item.packageId}, ${item.billDay}, ${item.clientType}
          )
          ON CONFLICT (tenant_id, pppoe_username) DO NOTHING
          RETURNING id`;
        if (ins.length === 0) {
          skipped++;
          continue;
        }
        const enc = encrypt(item.pppoePassword, dek);
        await tx`
          INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
          VALUES (${ins[0]!.id}, ${user.tenantId}, ${enc})`;
        imported++;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "clients.imported",
        entity: "client",
        diff: { imported, skipped },
      });
      return { imported, skipped };
    });

    return c.json(result, 201);
  },
);

import { randomBytes } from "node:crypto";
import { encrypt } from "@isp/crypto";
import { keepDeleted,
  addExpense,
  appendActivity,
  applyFieldJobFiberStock,
  checkAbnormalBandwidthAlerts,
  checkAndCreditReferralBonus,
  computeClientRankings,
  enqueue,
  evaluateAreaDownIncidents,
  issueOfferVouchers,
  listWinBackClients,
  processCommandQueueBatch,
  recoverAreaDownIncident,
  redeemOfferVoucher,
  refundPaymentV2,
  tenantTx,
  type Tx,
} from "@isp/db";
import { dhakaToday, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { CodedError } from "../lib/errors.js";
import { getBranchScope, getResellerScopeIds, normalizeSearchQuery, requirePermission } from "../middleware.js";
import { tenantDek } from "../secrets.js";

export const dec14Modules = new Hono<AppEnv>();

/* ───────── 0. Reseller CSV Pending Approval (§9) ───────── */

dec14Modules.get("/reseller-csv-pending", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  const isRes = user.role === "reseller" || user.role === "sub_reseller" || user.role === "retailer";
  const items = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    return tx`
      SELECT c.id, c.code, c.name, c.pppoe_username AS "pppoeUsername", c.phone,
             c.approval_status AS "approvalStatus", c.rejection_reason AS "rejectionReason",
             p.name AS "packageName", u.name AS "ownerName", c.created_at AS "createdAt"
      FROM clients c
      JOIN packages p ON p.id = c.package_id
      LEFT JOIN users u ON u.id = COALESCE(c.sub_reseller_id, c.reseller_id, c.imported_by)
      WHERE c.deleted_at IS NULL
        AND c.approval_status IN ('pending', 'rejected')
        AND (${!isRes} OR c.imported_by = ${user.userId} OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[])))
      ORDER BY c.created_at DESC`;
  });
  return c.json({ items });
});

dec14Modules.post(
  "/reseller-csv-pending/resolve",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    clientIds: z.array(z.string().uuid()).min(1).max(500),
    decision: z.enum(["approved", "rejected"]),
    reason: z.string().trim().max(300).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") {
      throw new HTTPException(403, { message: "Only Merchant can approve or reject reseller pending imports" });
    }
    const { clientIds, decision, reason } = c.req.valid("json");
    if (decision === "rejected" && (!reason || !reason.trim())) {
      throw new HTTPException(400, { message: "Rejection reason is required" });
    }
    const today = dhakaToday();
    const count = await tenantTx(c.get("deps").sql, user, async (tx) => {
      if (decision === "approved") {
        const rows = await tx<{ id: string }[]>`
          UPDATE clients
          SET approval_status = 'approved', approved_at = now(), approved_by = ${user.userId},
              rejection_reason = NULL, no_expire = false,
              expires_on = COALESCE(expires_on, (${today}::date + 30)),
              version = version + 1
          WHERE id = ANY(${clientIds}::uuid[]) AND deleted_at IS NULL AND approval_status = 'pending'
          RETURNING id`;
        for (const r of rows) {
          await enqueue(tx, user.tenantId, "net.create", { clientId: r.id, reason: "reseller_csv_approved" });
        }
        await appendActivity(tx, user.tenantId, {
          actorId: user.userId,
          action: "reseller_csv.approved",
          entity: "client",
          diff: { count: rows.length, clientIds },
        });
        return rows.length;
      }
      const rows = await tx<{ id: string }[]>`
        UPDATE clients
        SET approval_status = 'rejected', rejection_reason = ${reason!.trim()}, version = version + 1
        WHERE id = ANY(${clientIds}::uuid[]) AND deleted_at IS NULL AND approval_status = 'pending'
        RETURNING id`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "reseller_csv.rejected",
        entity: "client",
        diff: { count: rows.length, reason: reason!.trim(), clientIds },
      });
      return rows.length;
    });
    return c.json({ ok: true, count, decision });
  },
);

/* ───────── 1. Feature 40: Area Down Incidents & Abnormal Bandwidth (§3, §13) ───────── */

dec14Modules.get("/incidents/area-down", requirePermission("mikrotik.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, owner_user_id AS "ownerUserId", scope_type AS "scopeType", scope_id AS "scopeId",
           scope_name AS "scopeName", state, total_count AS "totalCount", down_count AS "downCount",
           probable_cause AS "probableCause", cut_location AS "cutLocation", box_breakdown AS "boxBreakdown",
           ack_at AS "ackAt", recovered_at AS "recoveredAt", created_at AS "createdAt", updated_at AS "updatedAt"
    FROM area_down_incidents
    ORDER BY (CASE WHEN state = 'open' THEN 0 WHEN state = 'acknowledged' THEN 1 ELSE 2 END), updated_at DESC
    LIMIT 5000`);
  return c.json({ items });
});

dec14Modules.post("/incidents/area-down/evaluate", requirePermission("mikrotik.view"), async (c) => {
  const user = c.get("user");
  const res = await tenantTx(c.get("deps").sql, user, (tx) => evaluateAreaDownIncidents(tx, user.tenantId));
  return c.json(res);
});

dec14Modules.post("/incidents/area-down/:id/acknowledge", requirePermission("mikrotik.view"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    await tx`
      UPDATE area_down_incidents
      SET state = 'acknowledged', ack_by = ${user.userId}, ack_at = now(), updated_at = now()
      WHERE id = ${id} AND state = 'open'`;
    await tx`
      UPDATE network_alerts
      SET state = 'acknowledged', acknowledged_by = ${user.userId}, acknowledged_at = now()
      WHERE details->>'incidentId' = ${id} AND state = 'active'`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "area_down.acknowledged",
      entity: "area_down_incident",
      entityId: id,
    });
  });
  return c.json({ ok: true });
});

dec14Modules.post("/incidents/area-down/:id/recover", requirePermission("mikrotik.view"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const out = await tenantTx(c.get("deps").sql, user, (tx) => recoverAreaDownIncident(tx, user.tenantId, user.userId, id));
  return c.json(out);
});

dec14Modules.get("/alerts/abnormal-bandwidth", requirePermission("bandwidth.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT a.id, a.client_id AS "clientId", c.code, c.name AS "clientName", c.pppoe_username AS "pppoeUsername",
           to_char(a.alert_date, 'YYYY-MM-DD') AS "alertDate",
           a.today_bytes::text AS "todayBytes", a.baseline_bytes::text AS "baselineBytes",
           a.multiple::float AS multiple, a.acknowledged, a.created_at AS "createdAt"
    FROM abnormal_bandwidth_alerts a
    JOIN clients c ON c.id = a.client_id
    ORDER BY a.alert_date DESC, a.created_at DESC
    LIMIT 5000`);
  return c.json({ items });
});

dec14Modules.post("/alerts/abnormal-bandwidth/check", requirePermission("bandwidth.view"), async (c) => {
  const user = c.get("user");
  const res = await tenantTx(c.get("deps").sql, user, (tx) => checkAbnormalBandwidthAlerts(tx, user.tenantId));
  return c.json(res);
});

dec14Modules.post("/alerts/abnormal-bandwidth/:id/acknowledge", requirePermission("bandwidth.view"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, (tx) => tx`
    UPDATE abnormal_bandwidth_alerts
    SET acknowledged = true, acknowledged_by = ${user.userId}, acknowledged_at = now()
    WHERE id = ${id}`);
  return c.json({ ok: true });
});

dec14Modules.patch(
  "/resellers/:id/telegram",
  requirePermission("resellers.manage"),
  zValidator("json", z.object({ chatId: z.string().trim().max(64).nullable(), botToken: z.string().trim().max(200).optional() })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const tokEnc = b.botToken ? encrypt(b.botToken, await tenantDek(tx, user.tenantId, c.get("deps").kek)) : null;
      await tx`INSERT INTO reseller_profiles (user_id, tenant_id) VALUES (${id}, ${user.tenantId}) ON CONFLICT (user_id) DO NOTHING`;
      await tx`
        UPDATE reseller_profiles
        SET telegram_chat_id = ${b.chatId},
            telegram_bot_token_enc = COALESCE(${tokEnc}, telegram_bot_token_enc)
        WHERE user_id = ${id}`;
    });
    return c.json({ ok: true });
  },
);

/* ───────── 2. GIS Map (§5: No fake pins, NO fiber route lines, flexible hierarchy path text) ───────── */

dec14Modules.get("/gis/nodes", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const isRes = user.role === "reseller" || user.role === "sub_reseller" || user.role === "retailer";
  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    const pops = isRes
      ? []
      : await tx`
          SELECT id, name, latitude, longitude FROM pops
          WHERE (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})`;
    const olts = isRes
      ? []
      : await tx`
          SELECT o.id, o.name, o.status, COALESCE(o.latitude, p.latitude) AS latitude, COALESCE(o.longitude, p.longitude) AS longitude,
                 p.name AS "popName"
          FROM olts o LEFT JOIN pops p ON p.id = o.pop_id
          WHERE (${branchScope}::uuid IS NULL OR o.branch_id = ${branchScope})`;
    const boxes = isRes
      ? []
      : await tx`
          SELECT sb.id, sb.name, sb.capacity, sb.latitude, sb.longitude, sb.parent_box_id AS "parentBoxId",
                 p.name AS "popName", a.name AS "areaName"
          FROM splitter_boxes sb
          LEFT JOIN pops p ON p.id = sb.pop_id
          LEFT JOIN areas a ON a.id = sb.area_id`;
    const clients = await tx`
      SELECT c.id, c.code, c.name, c.phone, c.pppoe_username AS "pppoeUsername",
             COALESCE(c.is_mac_user, false) AS "isMacUser", c.mac_address AS "macAddress",
             c.status, c.is_online AS "isOnline",
             c.last_seen_at AS "lastSeenAt", c.last_logout_at AS "lastLogoutAt", c.created_at AS "createdAt",
             c.latitude, c.longitude,
             pk.name AS "packageName", pk.display_speed_mbps AS "displaySpeedMbps",
             to_char(c.expires_on, 'YYYY-MM-DD') AS "expiresOn",
             c.due_paisa::text AS "duePaisa",
             (SELECT onu.rx_power_dbm FROM olt_onus onu WHERE onu.client_id = c.id OR upper(c.last_caller_id_mac) = ANY(onu.cpe_macs)
              ORDER BY (upper(c.last_caller_id_mac) = ANY(onu.cpe_macs)) DESC NULLS LAST, onu.last_synced_at DESC NULLS LAST LIMIT 1) AS "rxPowerDbm",
             CONCAT_WS(' > ', p.name, z.name, a.name, sb.name) AS "hierarchyPath"
      FROM clients c
      JOIN packages pk ON pk.id = c.package_id
      LEFT JOIN pops p ON p.id = c.pop_id
      LEFT JOIN zones z ON z.id = c.zone_id
      LEFT JOIN areas a ON a.id = c.area_id
      LEFT JOIN splitter_boxes sb ON sb.id = c.splitter_box_id
      WHERE c.deleted_at IS NULL AND c.approval_status = 'approved'
        AND (${branchScope}::uuid IS NULL OR c.branch_id = ${branchScope})
        AND (${ownerIds}::uuid[] IS NULL OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[]) AND c.sub_reseller_id IS NULL))
        AND c.latitude IS NOT NULL AND c.longitude IS NOT NULL`;
    const [unpinned] = await tx<{ cnt: number }[]>`
      SELECT COUNT(*)::int AS cnt FROM clients c
      WHERE c.deleted_at IS NULL AND c.approval_status = 'approved'
        AND (${branchScope}::uuid IS NULL OR c.branch_id = ${branchScope})
        AND (${ownerIds}::uuid[] IS NULL OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[]) AND c.sub_reseller_id IS NULL))
        AND (c.latitude IS NULL OR c.longitude IS NULL)`;
    return {
      pops: (pops as any[]).filter((x) => x.latitude != null && x.longitude != null),
      olts: (olts as any[]).filter((x) => x.latitude != null && x.longitude != null),
      boxes: (boxes as any[]).filter((x) => x.latitude != null && x.longitude != null),
      clients,
      unpinnedClientCount: unpinned?.cnt ?? 0,
      allPops: pops,
      allBoxes: boxes,
    };
  });
  return c.json(data);
});

dec14Modules.patch(
  "/gis/node-coords",
  requirePermission("clients.edit"),
  zValidator("json", z.object({
    kind: z.enum(["pop", "box", "olt", "client"]),
    id: z.string().uuid(),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  })),
  async (c) => {
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
      if (b.kind === "pop") await tx`UPDATE pops SET latitude = ${b.latitude}, longitude = ${b.longitude} WHERE id = ${b.id}`;
      else if (b.kind === "box") await tx`UPDATE splitter_boxes SET latitude = ${b.latitude}, longitude = ${b.longitude} WHERE id = ${b.id}`;
      else if (b.kind === "olt") await tx`UPDATE olts SET latitude = ${b.latitude}, longitude = ${b.longitude} WHERE id = ${b.id}`;
      else await tx`UPDATE clients SET latitude = ${b.latitude}, longitude = ${b.longitude}, version = version + 1 WHERE id = ${b.id}`;
    });
    return c.json({ ok: true });
  },
);

/* ───────── 3. VAT Report & Payment Refund (§6.1, §6.2) ───────── */

dec14Modules.get("/billing/vat-report", requirePermission("collection.view"), async (c) => {
  const month = c.req.query("month") ?? dhakaToday().slice(0, 7);
  const sq = normalizeSearchQuery(c.req.query("q"));
  const like = sq.like;
  const norm = sq.q;
  const normLike = sq.phoneDigits ? `%${sq.phoneDigits}%` : null;
  const data = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const items = await tx`
      SELECT v.id, v.client_id AS "clientId", c.code, c.name AS "clientName", c.phone, c.pppoe_username AS "pppoeUsername",
             v.bill_paisa AS "billPaisa", v.discount_paisa AS "discountPaisa",
             v.vat_percent::float AS "vatPercent", v.vat_paisa AS "vatPaisa",
             v.billing_month AS "billingMonth", v.created_at AS "createdAt"
      FROM vat_ledger v
      JOIN clients c ON c.id = v.client_id
      WHERE v.billing_month = ${month}
        AND c.deleted_at IS NULL AND c.approval_status = 'approved'
        AND (${like}::text IS NULL
             OR c.name ILIKE ${like}
             OR COALESCE(c.pppoe_username::text, '') ILIKE ${like}
             OR LOWER(c.code) = LOWER(${norm})
             OR (${sq.allowPhoneSubstr}::boolean AND c.phone LIKE ${normLike})
             OR (NOT ${sq.allowPhoneSubstr}::boolean AND c.phone = ${norm}))
      ORDER BY v.created_at DESC`;
    const [sum] = await tx<{ totalVatPaisa: string; count: number }[]>`
      SELECT COALESCE(SUM(v.vat_paisa), 0)::text AS "totalVatPaisa", COUNT(*)::int AS count
      FROM vat_ledger v
      JOIN clients c ON c.id = v.client_id
      WHERE v.billing_month = ${month}
        AND c.deleted_at IS NULL AND c.approval_status = 'approved'
        AND (${like}::text IS NULL
             OR c.name ILIKE ${like}
             OR COALESCE(c.pppoe_username::text, '') ILIKE ${like}
             OR LOWER(c.code) = LOWER(${norm})
             OR (${sq.allowPhoneSubstr}::boolean AND c.phone LIKE ${normLike})
             OR (NOT ${sq.allowPhoneSubstr}::boolean AND c.phone = ${norm}))`;
    return { month, totalVatPaisa: Number(sum?.totalVatPaisa ?? 0), count: sum?.count ?? 0, items };
  });
  return c.json(data);
});

dec14Modules.get("/billing/refunds", requirePermission("collection.view"), async (c) => {
  const sq = normalizeSearchQuery(c.req.query("q"));
  const like = sq.like;
  const norm = sq.q;
  const normLike = sq.phoneDigits ? `%${sq.phoneDigits}%` : null;
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT rf.id, rf.payment_id AS "paymentId", rf.client_id AS "clientId",
           c.code, c.name AS "clientName", c.phone, c.pppoe_username AS "pppoeUsername",
           rf.amount_paisa AS "amountPaisa", rf.method, rf.reason,
           rf.rolled_back_validity AS "rolledBackValidity", rf.closed_month AS "closedMonth",
           u.name AS "createdByName", rf.created_at AS "createdAt"
    FROM payment_refunds rf
    JOIN clients c ON c.id = rf.client_id
    LEFT JOIN users u ON u.id = rf.created_by
    WHERE c.deleted_at IS NULL AND c.approval_status = 'approved'
      AND (${like}::text IS NULL
           OR c.name ILIKE ${like}
           OR COALESCE(c.pppoe_username::text, '') ILIKE ${like}
           OR LOWER(c.code) = LOWER(${norm})
           OR (${sq.allowPhoneSubstr}::boolean AND c.phone LIKE ${normLike})
           OR (NOT ${sq.allowPhoneSubstr}::boolean AND c.phone = ${norm}))
    ORDER BY rf.created_at DESC LIMIT 5000`);
  return c.json({ items });
});

dec14Modules.post(
  "/payments/:id/refund",
  requirePermission("payment.refund"),
  zValidator("json", z.object({
    amountTaka: z.number().positive(),
    method: z.enum(["cash", "bkash", "nagad", "bank", "gateway"]),
    reason: z.string().trim().min(3).max(300),
  })),
  async (c) => {
    const user = c.get("user");
    const paymentId = c.req.param("id");
    const b = c.req.valid("json");
    try {
      const out = await tenantTx(c.get("deps").sql, user, (tx) =>
        refundPaymentV2(tx, {
          tenantId: user.tenantId,
          paymentId,
          actorId: user.userId,
          amountPaisa: takaToPaisa(b.amountTaka),
          method: b.method,
          reason: b.reason,
        }),
      );
      return c.json(out, 201);
    } catch (e) {
      throw new HTTPException(400, { message: e instanceof Error ? e.message : "Refund failed" });
    }
  },
);

/* ───────── 4. Router CPU/RAM/WAN Ping, CGNAT Tunnel, Command Queue (§6.3–6.6) ───────── */

dec14Modules.get("/routers/:id/health-history", requirePermission("mikrotik.view"), async (c) => {
  const id = c.req.param("id");
  const data = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const [r] = await tx`
      SELECT id, name, host, status, poll_reachable AS "pollReachable",
             cpu_load AS "cpuLoad", memory_used_bytes::text AS "memoryUsedBytes", memory_total_bytes::text AS "memoryTotalBytes",
             wan_latency_ms::float AS "wanLatencyMs", wan_loss_percent::float AS "wanLossPercent",
             wan_jitter_ms::float AS "wanJitterMs", wan_ping_target AS "wanPingTarget",
             resource_updated_at AS "resourceUpdatedAt", uptime, board_model AS "boardModel", routeros_version AS "routerosVersion",
             connection_mode AS "connectionMode", tunnel_account AS "tunnelAccount",
             host(tunnel_ip) AS "tunnelIp",
             COALESCE(tunnel_verified, false) AS "tunnelVerified",
             CASE WHEN COALESCE(tunnel_verified, false) THEN tunnel_status ELSE 'unknown' END AS "tunnelStatus",
             tunnel_last_seen_at AS "tunnelLastSeenAt"
      FROM routers WHERE id = ${id}`;
    const samples = await tx`
      SELECT cpu_load AS "cpuLoad", memory_used_bytes::text AS "memoryUsedBytes", memory_total_bytes::text AS "memoryTotalBytes",
             latency_ms::float AS "latencyMs", packet_loss_pct::float AS "packetLossPct", jitter_ms::float AS "jitterMs",
             sampled_at AS "sampledAt"
      FROM router_health_samples
      WHERE router_id = ${id} AND sampled_at >= now() - interval '24 hours'
      ORDER BY sampled_at ASC LIMIT 240`;
    return { router: r ?? null, samples };
  });
  return c.json(data);
});

dec14Modules.patch(
  "/routers/:id/connection-config",
  requirePermission("mikrotik.manage"),
  zValidator("json", z.object({
    connectionMode: z.enum(["direct", "tunnel"]),
    wanPingTarget: z.string().trim().min(3).max(64).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [r] = await tx<{ id: string; tunnel_account: string | null; tunnel_ip: string | null; name: string }[]>`
        SELECT id, tunnel_account, host(tunnel_ip) AS tunnel_ip, name FROM routers WHERE id = ${id}`;
      if (!r) throw new HTTPException(404, { message: "router not found" });

      let acc = r.tunnel_account;
      let tip = r.tunnel_ip;
      let script = "";
      if (b.connectionMode === "tunnel") {
        if (!acc) acc = `anq_${user.tenantId.slice(0, 6)}_${id.slice(0, 4)}`;
        if (!tip) {
          const oct3 = (parseInt(id.slice(0, 2), 16) % 250) + 1;
          const oct4 = (parseInt(id.slice(2, 4), 16) % 250) + 2;
          tip = `10.250.${oct3}.${oct4}`;
        }
        const rawSecret = randomBytes(12).toString("base64url");
        const secEnc = encrypt(rawSecret, await tenantDek(tx, user.tenantId, c.get("deps").kek));
        await tx`
          UPDATE routers
          SET connection_mode = 'tunnel', tunnel_account = ${acc}, tunnel_ip = ${tip}::inet,
              tunnel_secret_enc = ${secEnc}, host = ${tip},
              wan_ping_target = COALESCE(${b.wanPingTarget ?? null}, wan_ping_target)
          WHERE id = ${id}`;
        // Never leak secrets in stored/returned panel script — uses placeholder token reference
        script = `/interface sstp-client add name="AutoNovaQ-Tunnel" connect-to="tunnel.autonovaq.com:443" user="${acc}" password="<PER_ROUTER_SECRET_AT_SETUP>" disabled=no\n/ip address add address=${tip}/32 interface="AutoNovaQ-Tunnel"`;
      } else {
        await tx`
          UPDATE routers
          SET connection_mode = 'direct',
              wan_ping_target = COALESCE(${b.wanPingTarget ?? null}, wan_ping_target)
          WHERE id = ${id}`;
      }
      return { ok: true, connectionMode: b.connectionMode, tunnelAccount: acc, tunnelIp: tip, script };
    });
    return c.json(out);
  },
);

dec14Modules.get("/routers/commands", requirePermission("mikrotik.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, topic, payload, status, attempts, max_attempts AS "maxAttempts",
           last_error AS "lastError", created_at AS "createdAt", confirmed_at AS "confirmedAt"
    FROM outbox
    ORDER BY created_at DESC LIMIT 5000`);
  return c.json({ items });
});

dec14Modules.post("/routers/commands/process", requirePermission("mikrotik.sync"), async (c) => {
  const user = c.get("user");
  const out = await tenantTx(c.get("deps").sql, user, (tx) => processCommandQueueBatch(tx, user.tenantId, c.get("deps").kek, 25));
  return c.json(out);
});

dec14Modules.post("/routers/commands/:id/retry", requirePermission("mikrotik.sync"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, (tx) => tx`
    UPDATE outbox SET status = 'pending', next_retry_at = now() WHERE id = ${id}`);
  return c.json({ ok: true });
});

/* ───────── 5. Field Schedule (§6.8) ───────── */

function computeSlotEndFromDuration(slotStart: string, durationMin = 60): string {
  const [hStr, mStr] = slotStart.split(":");
  const startTotal = Math.max(0, Number(hStr) * 60 + Number(mStr));
  const endTotal = Math.min(23 * 60 + 59, startTotal + Math.max(15, Math.min(720, Math.round(durationMin))));
  const hh = String(Math.floor(endTotal / 60)).padStart(2, "0");
  const mm = String(endTotal % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

dec14Modules.get("/schedules", requirePermission("schedule.view"), async (c) => {
  const showAll = c.req.query("all") === "1";
  const fromDate = c.req.query("from") ?? dhakaToday();
  const toDate = c.req.query("to") ?? fromDate;
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT fs.id, fs.technician_id AS "technicianId", u.name AS "technicianName",
           fs.client_id AS "clientId", cl.name AS "clientName", cl.pppoe_username AS "pppoeUsername",
           COALESCE(fs.address, cl.address) AS address,
           COALESCE(fs.phone, cl.phone) AS phone,
           COALESCE(fs.map_link, cl.google_maps_link) AS "mapLink",
           fs.area_id AS "areaId", a.name AS "areaName",
           fs.ticket_id AS "ticketId",
           to_char(fs.scheduled_date, 'YYYY-MM-DD') AS "scheduledDate",
           to_char(fs.slot_start, 'HH24:MI') AS "slotStart",
           to_char(fs.slot_end, 'HH24:MI') AS "slotEnd",
           COALESCE(fs.est_duration_min, 60) AS "estDurationMin",
           COALESCE(fs.job_kind, 'fiber_maintenance') AS "jobKind",
           COALESCE(fs.fiber_meters_taken, 0)::text AS "fiberMetersTaken",
           COALESCE(fs.fiber_meters_returned, 0)::text AS "fiberMetersReturned",
           fs.photo_name AS "photoName",
           fs.photo_data_url AS "photoDataUrl",
           fs.on_the_way_at AS "onTheWayAt",
           fs.arrived_at AS "arrivedAt",
           fs.worker_finished_at AS "workerFinishedAt",
           fs.completed_at AS "completedAt",
           fs.created_at AS "createdAt",
           COALESCE(uc.name, '—') AS "openedByName",
           fs.reschedule_reason AS "rescheduleReason",
           (fs.scheduled_date < (now() AT TIME ZONE 'Asia/Dhaka')::date AND fs.status NOT IN ('worker_finished', 'completed', 'cancelled')) AS "isOverdue",
           fs.title, fs.notes, fs.status
    FROM field_schedules fs
    JOIN users u ON u.id = fs.technician_id
    LEFT JOIN users uc ON uc.id = fs.created_by
    LEFT JOIN clients cl ON cl.id = fs.client_id
    LEFT JOIN areas a ON a.id = fs.area_id
    WHERE (${showAll}::boolean OR fs.scheduled_date BETWEEN ${fromDate}::date AND ${toDate}::date)
    ORDER BY fs.scheduled_date DESC, fs.created_at DESC LIMIT 5000`);
  return c.json({ items });
});

dec14Modules.post(
  "/schedules",
  requirePermission("schedule.manage"),
  zValidator("json", z.object({
    technicianId: z.string().uuid(),
    clientId: z.string().uuid().nullable().optional(),
    areaId: z.string().uuid().nullable().optional(),
    ticketId: z.string().uuid().nullable().optional(),
    jobKind: z.enum(["new_connection", "fiber_maintenance", "fiber_cut", "shifting", "other"]).default("fiber_maintenance"),
    scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    slotStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    slotEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    estDurationMin: z.number().int().min(15).max(720).default(60),
    title: z.string().trim().min(1).max(160),
    address: z.string().max(300).optional(),
    phone: z.string().max(30).optional(),
    mapLink: z.string().max(400).optional(),
    fiberMetersTaken: z.number().nonnegative().default(0),
    fiberMetersReturned: z.number().nonnegative().default(0),
    notes: z.string().max(400).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const effectiveStart = b.slotStart ?? new Date(Date.now() + 6 * 3600_000).toISOString().slice(11, 16);
    const effectiveEnd = b.slotEnd ?? computeSlotEndFromDuration(effectiveStart, b.estDurationMin);
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const overlaps = await tx<{ id: string }[]>`
        SELECT id FROM field_schedules
        WHERE technician_id = ${b.technicianId}
          AND scheduled_date = ${b.scheduledDate}::date
          AND status IN ('scheduled', 'on_the_way', 'arrived', 'in_progress', 'rescheduled')
          AND slot_start < ${effectiveEnd}::time AND slot_end > ${effectiveStart}::time`;
      const [ins] = await tx<{ id: string }[]>`
        INSERT INTO field_schedules (
          tenant_id, technician_id, client_id, area_id, ticket_id, job_kind,
          scheduled_date, slot_start, slot_end, est_duration_min, title, address, phone, map_link,
          fiber_meters_taken, fiber_meters_returned, notes, created_by
        )
        VALUES (
          ${user.tenantId}, ${b.technicianId}, ${b.clientId ?? null}, ${b.areaId ?? null}, ${b.ticketId ?? null}, ${b.jobKind},
          ${b.scheduledDate}::date, ${effectiveStart}::time, ${effectiveEnd}::time, ${b.estDurationMin}, ${b.title},
          ${b.address ?? null}, ${b.phone ?? null}, ${b.mapLink ?? null},
          ${b.fiberMetersTaken}, ${b.fiberMetersReturned}, ${b.notes ?? null}, ${user.userId}
        )
        RETURNING id`;
      await applyFieldJobFiberStock(tx, user.tenantId, user.userId, {
        technicianId: b.technicianId,
        clientId: b.clientId ?? null,
        ticketId: b.ticketId ?? null,
        address: b.address ?? null,
        title: b.title,
        takenMeters: b.fiberMetersTaken,
        returnedMeters: b.fiberMetersReturned,
      });
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "field_schedule.created",
        entity: "field_schedule",
        entityId: ins!.id,
        diff: { title: b.title, jobKind: b.jobKind, estDurationMin: b.estDurationMin, fiberMetersTaken: b.fiberMetersTaken, fiberMetersReturned: b.fiberMetersReturned },
      });
      return { id: ins!.id, doubleBookedWarning: overlaps.length > 0 };
    });
    return c.json(out, 201);
  },
);

dec14Modules.patch(
  "/schedules/:id",
  requirePermission("schedule.manage"),
  zValidator("json", z.object({
    technicianId: z.string().uuid().optional(),
    jobKind: z.enum(["new_connection", "fiber_maintenance", "fiber_cut", "shifting", "other"]).optional(),
    scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    slotStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    estDurationMin: z.number().int().min(15).max(720).optional(),
    title: z.string().trim().min(1).max(160).optional(),
    address: z.string().max(300).nullable().optional(),
    phone: z.string().max(30).nullable().optional(),
    mapLink: z.string().max(400).nullable().optional(),
    notes: z.string().max(400).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cur] = await tx<{
        id: string; technician_id: string; scheduled_date: string; slot_start: string; est_duration_min: number;
      }[]>`
        SELECT id, technician_id, to_char(scheduled_date, 'YYYY-MM-DD') AS scheduled_date,
               to_char(slot_start, 'HH24:MI') AS slot_start, COALESCE(est_duration_min, 60) AS est_duration_min
        FROM field_schedules WHERE id = ${id} FOR UPDATE`;
      if (!cur) throw new HTTPException(404, { message: "Field job not found" });
      const nextTech = b.technicianId ?? cur.technician_id;
      const nextDate = b.scheduledDate ?? cur.scheduled_date;
      const nextStart = b.slotStart ?? cur.slot_start;
      const nextDur = b.estDurationMin ?? cur.est_duration_min;
      const nextEnd = computeSlotEndFromDuration(nextStart, nextDur);
      const overlaps = await tx<{ id: string }[]>`
        SELECT id FROM field_schedules
        WHERE id <> ${id} AND technician_id = ${nextTech} AND scheduled_date = ${nextDate}::date
          AND status IN ('scheduled', 'on_the_way', 'arrived', 'in_progress', 'rescheduled')
          AND slot_start < ${nextEnd}::time AND slot_end > ${nextStart}::time`;
      await tx`
        UPDATE field_schedules
        SET technician_id = ${nextTech},
            job_kind = COALESCE(${b.jobKind ?? null}, job_kind),
            scheduled_date = ${nextDate}::date,
            slot_start = ${nextStart}::time,
            slot_end = ${nextEnd}::time,
            est_duration_min = ${nextDur},
            title = COALESCE(${b.title ?? null}, title),
            address = CASE WHEN ${b.address !== undefined} THEN ${b.address ?? null} ELSE address END,
            phone = CASE WHEN ${b.phone !== undefined} THEN ${b.phone ?? null} ELSE phone END,
            map_link = CASE WHEN ${b.mapLink !== undefined} THEN ${b.mapLink ?? null} ELSE map_link END,
            notes = CASE WHEN ${b.notes !== undefined} THEN ${b.notes ?? null} ELSE notes END
        WHERE id = ${id}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "field_schedule.edited",
        entity: "field_schedule",
        entityId: id,
        diff: b,
      });
      return { ok: true, doubleBookedWarning: overlaps.length > 0 };
    });
    return c.json(out);
  },
);

dec14Modules.patch(
  "/schedules/:id/status",
  requirePermission("schedule.view"),
  zValidator("json", z.object({
    status: z.enum(["scheduled", "on_the_way", "arrived", "in_progress", "worker_finished", "completed", "rescheduled", "cancelled"]),
    fiberMetersTaken: z.number().nonnegative().optional(),
    fiberMetersReturned: z.number().nonnegative().optional(),
    photoName: z.string().max(120).optional(),
    photoDataUrl: z.string().max(1_500_000).optional(),
    rescheduleReason: z.string().max(250).optional(),
    scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    slotStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    slotEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    estDurationMin: z.number().int().min(15).max(720).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    if (b.status === "completed" && user.role === "technician" && !user.permissions.has("settings.manage")) {
      throw new HTTPException(403, { message: "Only Merchant or supervisor can finalize Complete after worker finishes" });
    }
    const effectiveEnd = b.slotStart ? (b.slotEnd ?? computeSlotEndFromDuration(b.slotStart, b.estDurationMin ?? 60)) : (b.slotEnd ?? null);
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cur] = await tx<{
        id: string;
        technician_id: string;
        client_id: string | null;
        ticket_id: string | null;
        address: string | null;
        title: string;
        fiber_meters_taken: string;
        fiber_meters_returned: string;
      }[]>`
        SELECT id, technician_id, client_id, ticket_id, address, title,
               COALESCE(fiber_meters_taken, 0)::text AS fiber_meters_taken,
               COALESCE(fiber_meters_returned, 0)::text AS fiber_meters_returned
        FROM field_schedules WHERE id = ${id} FOR UPDATE`;
      if (!cur) throw new HTTPException(404, { message: "Field job not found" });

      const prevTaken = Number(cur.fiber_meters_taken || 0);
      const nextTaken = b.fiberMetersTaken !== undefined ? Math.max(0, b.fiberMetersTaken) : prevTaken;
      const takenDelta = Number((nextTaken - prevTaken).toFixed(2));
      if (takenDelta !== 0) {
        await applyFieldJobFiberStock(tx, user.tenantId, user.userId, {
          technicianId: cur.technician_id,
          clientId: cur.client_id,
          ticketId: cur.ticket_id,
          address: cur.address,
          title: cur.title,
          takenMeters: takenDelta > 0 ? takenDelta : 0,
          returnedMeters: takenDelta < 0 ? Math.abs(takenDelta) : 0,
        });
      }

      const prevRet = Number(cur.fiber_meters_returned || 0);
      const nextRet = b.fiberMetersReturned !== undefined ? Math.max(0, b.fiberMetersReturned) : prevRet;
      const retDelta = Number((nextRet - prevRet).toFixed(2));
      if (retDelta > 0) {
        await applyFieldJobFiberStock(tx, user.tenantId, user.userId, {
          technicianId: cur.technician_id,
          clientId: cur.client_id,
          ticketId: cur.ticket_id,
          address: cur.address,
          title: cur.title,
          returnedMeters: retDelta,
        });
      }

      await tx`
        UPDATE field_schedules
        SET status = ${b.status},
            fiber_meters_taken = ${nextTaken},
            fiber_meters_returned = ${nextRet},
            photo_name = COALESCE(${b.photoName ?? null}, photo_name),
            photo_data_url = COALESCE(${b.photoDataUrl ?? null}, photo_data_url),
            reschedule_reason = COALESCE(${b.rescheduleReason ?? null}, reschedule_reason),
            scheduled_date = COALESCE(${b.scheduledDate ?? null}::date, scheduled_date),
            slot_start = COALESCE(${b.slotStart ?? null}::time, slot_start),
            slot_end = CASE WHEN ${b.status === "worker_finished"} THEN (now() AT TIME ZONE 'Asia/Dhaka')::time ELSE COALESCE(${effectiveEnd}::time, slot_end) END,
            est_duration_min = COALESCE(${b.estDurationMin ?? null}, est_duration_min),
            on_the_way_at = CASE WHEN ${b.status === "on_the_way"} THEN now() ELSE on_the_way_at END,
            arrived_at = CASE WHEN ${b.status === "arrived" || b.status === "in_progress"} THEN COALESCE(arrived_at, now()) ELSE arrived_at END,
            worker_finished_at = CASE WHEN ${b.status === "worker_finished"} THEN now() ELSE worker_finished_at END,
            worker_finished_by = CASE WHEN ${b.status === "worker_finished"} THEN ${user.userId} ELSE worker_finished_by END,
            completed_at = CASE WHEN ${b.status === "completed"} THEN now() ELSE completed_at END,
            completed_by = CASE WHEN ${b.status === "completed"} THEN ${user.userId} ELSE completed_by END
        WHERE id = ${id}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: `field_schedule.${b.status}`,
        entity: "field_schedule",
        entityId: id,
        diff: { status: b.status, fiberMetersReturned: nextRet, rescheduleReason: b.rescheduleReason ?? null },
      });
    });
    return c.json({ ok: true });
  },
);

dec14Modules.delete("/schedules/:id", requirePermission("schedule.manage"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant" && user.role !== "manager") {
    throw new HTTPException(403, { message: "Only Merchant can delete completed field jobs" });
  }
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cur] = await tx<{ status: string; title: string }[]>`SELECT status, title FROM field_schedules WHERE id = ${id}`;
    if (!cur) throw new HTTPException(404, { message: "Field job not found" });
    if (cur.status !== "completed") {
      throw new HTTPException(400, { message: "Field job can only be deleted after status is Complete" });
    }
    await keepDeleted(tx, user.tenantId, user.userId, { section: "schedule", table: "field_schedules", id, name: cur.title });
    await tx`DELETE FROM field_schedules WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "field_schedule.deleted", entity: "field_schedule", entityId: id, diff: { title: cur.title } });
  });
  return c.json({ ok: true });
});

/* ───────── 6. Feature 38: Asset Management (§6.9) ───────── */

dec14Modules.get("/assets/categories", requirePermission("assets.view"), async (c) => {
  const user = c.get("user");
  const items = await tenantTx(c.get("deps").sql, user, (tx) => tx`
    SELECT c.id, c.name, c.useful_life_years::float AS "usefulLifeYears",
           (SELECT COUNT(*)::int FROM assets a WHERE a.category_id = c.id) AS "assetCount"
    FROM asset_categories c ORDER BY c.name`);
  return c.json({ items });
});

const COMMON_ASSET_CATEGORIES = [
  ["Router", 5], ["Switch", 5], ["OLT", 7], ["ONU", 3], ["PC/Laptop", 4], ["Furniture", 7], ["Tools", 3], ["Vehicle", 8],
] as const;

/** Adds the usual ones on request. They used to come back by themselves after every delete. */
dec14Modules.post("/assets/categories/common", requirePermission("assets.manage"), async (c) => {
  const user = c.get("user");
  const added = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const names: string[] = [];
    for (const [name, life] of COMMON_ASSET_CATEGORIES) {
      const r = await tx`
        INSERT INTO asset_categories (tenant_id, name, useful_life_years) VALUES (${user.tenantId}, ${name}, ${life})
        ON CONFLICT (tenant_id, name) DO NOTHING`;
      if (r.count) names.push(name);
    }
    if (names.length) await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "asset.categories_added", entity: "asset_category", diff: { names } });
    return names.length;
  });
  return c.json({ added }, 201);
});

dec14Modules.post(
  "/assets/categories",
  requirePermission("assets.manage"),
  zValidator("json", z.object({ name: z.string().trim().min(1).max(60), usefulLifeYears: z.number().positive().max(50).default(5) })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [r] = await tx<{ id: string }[]>`
        INSERT INTO asset_categories (tenant_id, name, useful_life_years)
        VALUES (${user.tenantId}, ${b.name}, ${b.usefulLifeYears})
        ON CONFLICT (tenant_id, name) DO UPDATE SET useful_life_years = EXCLUDED.useful_life_years
        RETURNING id, name, useful_life_years::float AS "usefulLifeYears"`;
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "asset.category_added", entity: "asset_category", entityId: r!.id, diff: b });
      return r!;
    });
    return c.json(row, 201);
  },
);

dec14Modules.patch(
  "/assets/categories/:id",
  requirePermission("assets.manage"),
  zValidator("json", z.object({ name: z.string().trim().min(1).max(60).optional(), usefulLifeYears: z.number().positive().max(50).optional() })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cur] = await tx<{ name: string }[]>`SELECT name FROM asset_categories WHERE id = ${id} FOR UPDATE`;
      if (!cur) throw new CodedError(404, "asset_category_missing", "category not found");
      await tx`
        UPDATE asset_categories SET name = COALESCE(${b.name ?? null}, name), useful_life_years = COALESCE(${b.usefulLifeYears ?? null}, useful_life_years) WHERE id = ${id}`;
      if (b.name) await tx`UPDATE assets SET category_name = ${b.name} WHERE category_id = ${id}`;
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "asset.category_edited", entity: "asset_category", entityId: id, diff: { before: cur.name, after: b } });
    }).catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") throw new CodedError(409, "asset_category_taken", "A category with this name already exists");
      throw e;
    });
    return c.json({ ok: true });
  },
);

dec14Modules.delete("/assets/categories/:id", requirePermission("assets.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cur] = await tx<{ name: string; n: number }[]>`
      SELECT name, (SELECT COUNT(*)::int FROM assets WHERE category_id = c.id) AS n FROM asset_categories c WHERE id = ${id} FOR UPDATE`;
    if (!cur) throw new CodedError(404, "asset_category_missing", "category not found");
    if (cur.n > 0) throw new CodedError(409, "asset_category_used", `${cur.n} assets use this category`);
    await keepDeleted(tx, user.tenantId, user.userId, { section: "assets", table: "asset_categories", id, name: cur.name });
    await tx`DELETE FROM asset_categories WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "asset.category_deleted", entity: "asset_category", entityId: id, diff: { name: cur.name } });
  });
  return c.json({ ok: true });
});

const ASSET_CONDITION = z.enum(["new", "good", "needs_repair", "under_repair", "damaged", "lost"]);

/** The category an asset is saved under always exists in the list, so it can be renamed and filtered there. */
async function assetCategory(tx: Tx, tenantId: string, name: string, life: number): Promise<string> {
  const [r] = await tx<{ id: string }[]>`
    INSERT INTO asset_categories (tenant_id, name, useful_life_years) VALUES (${tenantId}, ${name}, ${life})
    ON CONFLICT (tenant_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`;
  return r!.id;
}
const tagTaken = (e: unknown): never => {
  if (e && typeof e === "object" && "code" in e && e.code === "23505") throw new CodedError(409, "asset_tag_taken", "Another asset has this tag");
  throw e;
};

dec14Modules.get("/assets", requirePermission("assets.view"), async (c) => {
  const user = c.get("user");
  const canAll = user.role === "merchant" || user.permissions.has("assets.manage");
  const custodianOnly = !canAll ? user.userId : (c.req.query("custodianId") || null);
  const items = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const rows = await tx<Record<string, unknown>[]>`
      SELECT a.id, a.asset_tag AS "assetTag", a.name, a.category_id AS "categoryId", a.category_name AS "categoryName",
             a.brand_model AS "brandModel", a.serial_number AS "serialNumber", a.mac_address AS "macAddress",
             to_char(a.purchase_date, 'YYYY-MM-DD') AS "purchaseDate",
             a.purchase_price_paisa::text AS "purchasePricePaisa",
             a.useful_life_years::float AS "usefulLifeYears",
             a.supplier, to_char(a.warranty_end_date, 'YYYY-MM-DD') AS "warrantyEndDate",
             a.branch_id AS "branchId", br.name AS "branchName",
             a.pop_id AS "popId", pop.name AS "popName",
             a.location_label AS "locationLabel", a.custodian_user_id AS "custodianUserId", u.name AS "custodianName",
             a.condition, a.router_id AS "routerId", a.olt_id AS "oltId",
             to_char(a.disposed_at, 'YYYY-MM-DD') AS "disposedAt", a.disposal_reason AS "disposalReason",
             a.disposal_sale_paisa::text AS "disposalSalePaisa"
      FROM assets a
      LEFT JOIN branches br ON br.id = a.branch_id
      LEFT JOIN pops pop ON pop.id = a.pop_id
      LEFT JOIN users u ON u.id = a.custodian_user_id
      WHERE (${custodianOnly}::uuid IS NULL OR a.custodian_user_id = ${custodianOnly})
        AND (${c.req.query("categoryId") || null}::uuid IS NULL OR a.category_id = ${c.req.query("categoryId") || null}::uuid)
        AND (${c.req.query("condition") || null}::text IS NULL OR a.condition = ${c.req.query("condition") || null})
      ORDER BY a.created_at DESC`;
    const todayStr = dhakaToday();
    const todayUtc = Date.parse(`${todayStr}T00:00:00Z`);
    return rows.map((r) => {
      const price = Number(r["purchasePricePaisa"] ?? 0);
      const life = Math.max(0.5, Number(r["usefulLifeYears"] ?? 5));
      const pDateStr = r["purchaseDate"] ? String(r["purchaseDate"]).slice(0, 10) : todayStr;
      const pUtc = Date.parse(`${pDateStr}T00:00:00Z`);
      const elapsedDays = Number.isFinite(pUtc) ? Math.max(0, Math.floor((todayUtc - pUtc) / 86_400_000)) : 0;
      const elapsedYears = elapsedDays / 365;
      const bookValuePaisa = r["condition"] === "disposed" ? 0 : Math.max(0, Math.round(price * (1 - Math.min(1, elapsedYears / life))));
      return { ...r, bookValuePaisa };
    });
  });
  return c.json({ items });
});

dec14Modules.post(
  "/assets",
  requirePermission("assets.manage"),
  zValidator("json", z.object({
    assetTag: z.string().trim().min(2).max(40),
    name: z.string().trim().min(1).max(120),
    categoryName: z.string().trim().min(1).max(60).default("Network"),
    brandModel: z.string().max(120).optional(),
    serialNumber: z.string().max(80).optional(),
    macAddress: z.string().max(32).optional(),
    purchaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    purchasePriceTaka: z.number().nonnegative().default(0),
    usefulLifeYears: z.number().positive().max(50).default(5),
    supplier: z.string().max(120).optional(),
    warrantyEndDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    branchId: z.string().uuid().nullable().optional(),
    popId: z.string().uuid().nullable().optional(),
    locationLabel: z.string().max(120).optional(),
    custodianUserId: z.string().uuid().nullable().optional(),
    condition: ASSET_CONDITION.default("good"),
    routerId: z.string().uuid().nullable().optional(),
    oltId: z.string().uuid().nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const ins = await tx<{ id: string }[]>`
        INSERT INTO assets (
          tenant_id, asset_tag, name, category_id, category_name, brand_model, serial_number, mac_address,
          purchase_date, purchase_price_paisa, useful_life_years, supplier, warranty_end_date,
          branch_id, pop_id, location_label, custodian_user_id, condition, router_id, olt_id
        )
        VALUES (
          ${user.tenantId}, ${b.assetTag}, ${b.name}, ${await assetCategory(tx, user.tenantId, b.categoryName, b.usefulLifeYears)}, ${b.categoryName}, ${b.brandModel ?? null},
          ${b.serialNumber ?? null}, ${b.macAddress ?? null}, ${b.purchaseDate ?? dhakaToday()}::date,
          ${takaToPaisa(b.purchasePriceTaka)}, ${b.usefulLifeYears}, ${b.supplier ?? null},
          ${b.warrantyEndDate ?? null}::date, ${b.branchId ?? null}, ${b.popId ?? null},
          ${b.locationLabel ?? null}, ${b.custodianUserId ?? null}, ${b.condition},
          ${b.routerId ?? null}, ${b.oltId ?? null}
        )
        RETURNING id`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId, action: "asset.created", entity: "asset", entityId: ins[0]!.id, diff: b,
      });
      return ins;
    }).catch(tagTaken);
    return c.json(row, 201);
  },
);

dec14Modules.get("/assets/:id/movements", requirePermission("assets.view"), async (c) => {
  const id = c.req.param("id");
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT m.id, m.from_location AS "fromLocation", m.to_location AS "toLocation",
           fu.name AS "fromCustodianName", tu.name AS "toCustodianName",
           au.name AS "approvedByName", m.note, m.moved_at AS "movedAt"
    FROM asset_movements m
    LEFT JOIN users fu ON fu.id = m.from_custodian_id
    LEFT JOIN users tu ON tu.id = m.to_custodian_id
    LEFT JOIN users au ON au.id = m.approved_by
    WHERE m.asset_id = ${id}
    ORDER BY m.moved_at DESC LIMIT 50`);
  return c.json({ items });
});

dec14Modules.patch(
  "/assets/:id",
  requirePermission("assets.manage"),
  zValidator("json", z.object({
    assetTag: z.string().trim().min(2).max(40).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    categoryName: z.string().trim().min(1).max(60).optional(),
    brandModel: z.string().max(120).nullable().optional(),
    serialNumber: z.string().max(80).nullable().optional(),
    purchaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    purchasePriceTaka: z.number().nonnegative().optional(),
    usefulLifeYears: z.number().positive().max(50).optional(),
    locationLabel: z.string().max(120).nullable().optional(),
    custodianUserId: z.string().uuid().nullable().optional(),
    condition: ASSET_CONDITION.optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cur] = await tx<{ id: string; name: string }[]>`SELECT id, name FROM assets WHERE id = ${id}`;
      if (!cur) throw new HTTPException(404, { message: "asset not found" });
      await tx`
        UPDATE assets
        SET asset_tag = COALESCE(${b.assetTag ?? null}, asset_tag),
            name = COALESCE(${b.name ?? null}, name),
            category_id = COALESCE(${b.categoryName ? await assetCategory(tx, user.tenantId, b.categoryName, b.usefulLifeYears ?? 5) : null}::uuid, category_id),
            category_name = COALESCE(${b.categoryName ?? null}, category_name),
            brand_model = CASE WHEN ${b.brandModel !== undefined} THEN ${b.brandModel ?? null} ELSE brand_model END,
            serial_number = CASE WHEN ${b.serialNumber !== undefined} THEN ${b.serialNumber ?? null} ELSE serial_number END,
            purchase_date = COALESCE(${b.purchaseDate ?? null}::date, purchase_date),
            purchase_price_paisa = CASE WHEN ${b.purchasePriceTaka !== undefined} THEN ${b.purchasePriceTaka !== undefined ? takaToPaisa(b.purchasePriceTaka) : 0} ELSE purchase_price_paisa END,
            useful_life_years = COALESCE(${b.usefulLifeYears ?? null}, useful_life_years),
            location_label = CASE WHEN ${b.locationLabel !== undefined} THEN ${b.locationLabel ?? null} ELSE location_label END,
            custodian_user_id = CASE WHEN ${b.custodianUserId !== undefined} THEN ${b.custodianUserId ?? null}::uuid ELSE custodian_user_id END,
            condition = COALESCE(${b.condition ?? null}, condition)
        WHERE id = ${id}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "asset.updated",
        entity: "asset",
        entityId: id,
        diff: { name: cur.name, ...b },
      });
    }).catch(tagTaken);
    return c.json({ ok: true });
  },
);

dec14Modules.delete("/assets/:id", requirePermission("assets.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cur] = await tx<{ id: string; name: string; asset_tag: string }[]>`
      SELECT id, name, asset_tag FROM assets WHERE id = ${id}`;
    if (!cur) throw new HTTPException(404, { message: "asset not found" });
    await keepDeleted(tx, user.tenantId, user.userId, {
      section: "assets", table: "assets", id, name: `${cur.asset_tag} ${cur.name}`,
      children: [{ table: "asset_movements", column: "asset_id" }, { table: "asset_maintenance", column: "asset_id" }],
    });
    await tx`DELETE FROM assets WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "asset.deleted",
      entity: "asset",
      entityId: id,
      diff: { assetTag: cur.asset_tag, name: cur.name },
    });
  });
  return c.json({ ok: true });
});

dec14Modules.post(
  "/assets/:id/move",
  requirePermission("assets.manage"),
  zValidator("json", z.object({ toLocation: z.string().max(120), toCustodianId: z.string().uuid().nullable().optional(), note: z.string().max(250).optional() })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [a] = await tx<{ location_label: string | null; custodian_user_id: string | null }[]>`
        SELECT location_label, custodian_user_id FROM assets WHERE id = ${id}`;
      if (!a) throw new HTTPException(404, { message: "asset not found" });
      await tx`
        INSERT INTO asset_movements (tenant_id, asset_id, from_location, to_location, from_custodian_id, to_custodian_id, approved_by, note)
        VALUES (${user.tenantId}, ${id}, ${a.location_label}, ${b.toLocation}, ${a.custodian_user_id}, ${b.toCustodianId ?? null}, ${user.userId}, ${b.note ?? null})`;
      await tx`
        UPDATE assets SET location_label = ${b.toLocation}, custodian_user_id = ${b.toCustodianId ?? null} WHERE id = ${id}`;
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "asset.moved", entity: "asset", entityId: id, diff: b });
    });
    return c.json({ ok: true });
  },
);

dec14Modules.post(
  "/assets/:id/maintenance",
  requirePermission("assets.manage"),
  zValidator("json", z.object({
    serviceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    workDone: z.string().trim().min(2).max(300),
    costTaka: z.number().nonnegative().default(0),
    vendorOrTech: z.string().max(120).optional(),
    nextServiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      let expenseId: string | null = null;
      if (b.costTaka > 0) {
        const [catRow] = await tx<{ id: string }[]>`
          INSERT INTO expense_categories (tenant_id, name) VALUES (${user.tenantId}, 'Asset Maintenance')
          ON CONFLICT (tenant_id, name) DO UPDATE SET name = expense_categories.name
          RETURNING id`;
        expenseId = await addExpense(tx, user.tenantId, user.userId, {
          categoryId: catRow!.id,
          amountPaisa: takaToPaisa(b.costTaka),
          spentOn: b.serviceDate,
          note: `Asset #${id.slice(0, 8)}: ${b.workDone}`,
        });
      }
      await tx`
        INSERT INTO asset_maintenance (tenant_id, asset_id, service_date, work_done, cost_paisa, vendor_or_tech, next_service_date, expense_id, created_by)
        VALUES (${user.tenantId}, ${id}, ${b.serviceDate}::date, ${b.workDone}, ${takaToPaisa(b.costTaka)}, ${b.vendorOrTech ?? null}, ${b.nextServiceDate ?? null}::date, ${expenseId}, ${user.userId})`;
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "asset.maintenance", entity: "asset", entityId: id, diff: b });
    });
    return c.json({ ok: true }, 201);
  },
);

dec14Modules.post(
  "/assets/:id/dispose",
  requirePermission("assets.manage"),
  zValidator("json", z.object({
    reason: z.string().trim().min(2).max(250),
    saleTaka: z.number().nonnegative().default(0),
    buyer: z.string().max(120).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`
        UPDATE assets
        SET condition = 'disposed', disposed_at = ${dhakaToday()}::date,
            disposal_reason = ${b.reason}, disposal_sale_paisa = ${takaToPaisa(b.saleTaka)},
            disposal_buyer = ${b.buyer ?? null}, custodian_user_id = NULL
        WHERE id = ${id}`;
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "asset.disposed", entity: "asset", entityId: id, diff: b });
    });
    return c.json({ ok: true });
  },
);

/* ───────── 7. §10 Offer Vouchers, Printed Bearer Vouchers, Client Ranking & Referrals ───────── */

dec14Modules.get("/vouchers/ranking", requirePermission("vouchers.manage"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => computeClientRankings(tx, c.get("user").tenantId));
  return c.json({ items });
});

dec14Modules.get("/vouchers/win-back", requirePermission("vouchers.manage"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => listWinBackClients(tx, c.get("user").tenantId));
  return c.json({ items });
});

dec14Modules.get("/vouchers/batches", requirePermission("vouchers.manage"), async (c) => {
  const data = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const batches = await tx`
      SELECT id, kind, title, offer_text AS "offerText", discount_type AS "discountType",
             discount_value::text AS "discountValue", validity_days AS "validityDays",
             quantity, created_at AS "createdAt"
      FROM voucher_batches ORDER BY created_at DESC LIMIT 50`;
    const vouchers = await tx`
      SELECT v.id, v.batch_id AS "batchId", v.kind, ('****' || v.code_last2) AS "maskedCode",
             v.client_id AS "clientId", c.name AS "clientName", c.pppoe_username AS "pppoeUsername",
             v.is_bearer AS "isBearer", v.discount_type AS "discountType", v.discount_value::text AS "discountValue",
             v.status, v.sent_at AS "sentAt", v.expires_at AS "expiresAt", v.redeemed_at AS "redeemedAt", v.redeemed_door AS "redeemedDoor"
      FROM offer_vouchers v
      LEFT JOIN clients c ON c.id = v.client_id
      ORDER BY v.sent_at DESC LIMIT 5000`;
    const locks = await tx`
      SELECT l.client_id AS "clientId", c.code, c.name AS "clientName", c.pppoe_username AS "pppoeUsername",
             l.failed_attempts AS "failedAttempts", l.locked, l.locked_at AS "lockedAt"
      FROM client_voucher_locks l
      JOIN clients c ON c.id = l.client_id
      WHERE l.locked = true`;
    return { batches, vouchers, locks };
  });
  return c.json(data);
});

dec14Modules.post(
  "/vouchers/issue",
  requirePermission("vouchers.manage"),
  zValidator("json", z.object({
    kind: z.enum(["pppoe_offer", "printed"]),
    title: z.string().trim().min(1).max(120),
    offerText: z.string().max(300).optional(),
    discountType: z.enum(["fixed", "percent"]),
    discountValueTakaOrPct: z.number().positive(),
    validityDays: z.number().int().min(1).max(365).optional(),
    clientIds: z.array(z.string().uuid()).optional(),
    quantity: z.number().int().min(1).max(500).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const val = b.discountType === "fixed" ? takaToPaisa(b.discountValueTakaOrPct) : Math.min(100, Math.round(b.discountValueTakaOrPct));
    try {
      const out = await tenantTx(c.get("deps").sql, user, (tx) =>
        issueOfferVouchers(tx, {
          tenantId: user.tenantId,
          actorId: user.userId,
          kind: b.kind,
          title: b.title,
          offerText: b.offerText ?? null,
          discountType: b.discountType,
          discountValue: val,
          validityDays: b.validityDays,
          clientIds: b.clientIds,
          quantity: b.quantity,
        }),
      );
      return c.json(out, 201);
    } catch (e) {
      throw new HTTPException(400, { message: e instanceof Error ? e.message : "Failed to issue vouchers" });
    }
  },
);

dec14Modules.post(
  "/vouchers/validate",
  requirePermission("billing.collect"),
  zValidator("json", z.object({
    clientId: z.string().uuid(),
    code: z.string().trim().min(1).max(16),
    door: z.enum(["client_app", "portal", "website", "office"]).default("office"),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cl] = await tx<{ bill_paisa: string }[]>`
        SELECT GREATEST(0, p.price_paisa - c.discount_paisa)::text AS bill_paisa
        FROM clients c JOIN packages p ON p.id = c.package_id
        WHERE c.id = ${b.clientId}`;
      if (!cl) throw new HTTPException(404, { message: "client not found" });
      return redeemOfferVoucher(tx, {
        tenantId: user.tenantId,
        clientId: b.clientId,
        code: b.code,
        billPaisa: Number(cl.bill_paisa),
        door: b.door,
        commitRedeem: false,
      });
    });
    if (!out.ok) throw new HTTPException(400, { message: out.error });
    return c.json(out);
  },
);

dec14Modules.post("/vouchers/locks/:clientId/unlock", requirePermission("vouchers.unlock"), async (c) => {
  const user = c.get("user");
  const clientId = c.req.param("clientId");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    await tx`
      UPDATE client_voucher_locks
      SET locked = false, failed_attempts = 0, unlocked_by = ${user.userId}, unlocked_at = now()
      WHERE client_id = ${clientId}`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "vouchers.client_unlocked",
      entity: "client",
      entityId: clientId,
    });
  });
  return c.json({ ok: true });
});

dec14Modules.get("/vouchers/referrals", requirePermission("vouchers.manage"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT r.id, r.referrer_client_id AS "referrerClientId", rc.code AS "referrerCode", rc.name AS "referrerName",
           r.referred_client_id AS "referredClientId", rd.code AS "referredCode", rd.name AS "referredName",
           r.requested_bonus_paisa::text AS "requestedBonusPaisa", r.awarded_bonus_paisa::text AS "awardedBonusPaisa",
           r.status, r.created_at AS "createdAt", r.credited_at AS "creditedAt"
    FROM referral_links r
    JOIN clients rc ON rc.id = r.referrer_client_id
    JOIN clients rd ON rd.id = r.referred_client_id
    ORDER BY r.created_at DESC LIMIT 100`);
  return c.json({ items });
});

dec14Modules.post(
  "/vouchers/referrals",
  requirePermission("vouchers.manage"),
  zValidator("json", z.object({
    referrerClientId: z.string().uuid(),
    referredClientId: z.string().uuid(),
    bonusTaka: z.number().nonnegative(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [ins] = await tx<{ id: string }[]>`
        INSERT INTO referral_links (tenant_id, referrer_client_id, referred_client_id, requested_bonus_paisa)
        VALUES (${user.tenantId}, ${b.referrerClientId}, ${b.referredClientId}, ${takaToPaisa(b.bonusTaka)})
        RETURNING id`;
      const check = await checkAndCreditReferralBonus(tx, user.tenantId, b.referredClientId, user.userId);
      return { id: ins!.id, ...check };
    });
    return c.json(out, 201);
  },
);

/* ───────── 8. AI Assistant (§12: Merchant-only default + permission override, BN/EN/Banglish) ───────── */

dec14Modules.get("/ai-assistant/kb", requirePermission("dashboard.view"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant" && !user.permissions.has("ai_assistant.use")) {
    throw new HTTPException(403, { message: "AI Assistant access is restricted to Merchant unless granted" });
  }
  const items = await tenantTx(c.get("deps").sql, user, (tx) => tx`
    SELECT id, topic, keywords, answer_en AS "answerEn", answer_bn AS "answerBn", active
    FROM ai_kb_entries ORDER BY updated_at DESC`);
  return c.json({ items, isDemoScripted: true });
});

dec14Modules.post(
  "/ai-assistant/kb",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    topic: z.string().trim().min(1).max(120),
    keywords: z.array(z.string().trim().min(1)).min(1),
    answerEn: z.string().trim().min(1).max(1000),
    answerBn: z.string().trim().min(1).max(1000),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, (tx) => tx`
      INSERT INTO ai_kb_entries (tenant_id, topic, keywords, answer_en, answer_bn)
      VALUES (${user.tenantId}, ${b.topic}, ${b.keywords}, ${b.answerEn}, ${b.answerBn})
      RETURNING id`);
    return c.json(row, 201);
  },
);

dec14Modules.delete("/ai-assistant/kb/:id", requirePermission("settings.manage"), async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [kb] = await tx<{ row: Record<string, unknown> }[]>`SELECT to_jsonb(k) AS row FROM ai_kb_entries k WHERE id = ${id}`;
    if (!kb) return;
    await keepDeleted(tx, user.tenantId, user.userId, { section: "app", table: "ai_kb_entries", id, name: String(kb.row["question"] ?? kb.row["title"] ?? "FAQ").slice(0, 120) });
    await tx`DELETE FROM ai_kb_entries WHERE id = ${id}`;
  });
  return c.json({ ok: true });
});

dec14Modules.post(
  "/ai-assistant/ask",
  requirePermission("dashboard.view"),
  zValidator("json", z.object({ question: z.string().trim().min(1).max(500) })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant" && !user.permissions.has("ai_assistant.use")) {
      throw new HTTPException(403, { message: "AI Assistant access is restricted to Merchant unless granted" });
    }
    const q = c.req.valid("json").question;
    const isBanglaScript = /[\u0980-\u09FF]/.test(q);
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [mp] = await tx<{ support_phone: string | null }[]>`
        SELECT support_phone FROM merchant_profiles WHERE tenant_id = ${user.tenantId}`;
      const phone = mp?.support_phone || "Support";
      const kbs = await tx<{ topic: string; keywords: string[]; answer_en: string; answer_bn: string }[]>`
        SELECT topic, keywords, answer_en, answer_bn FROM ai_kb_entries WHERE active = true`;

      const ql = q.toLowerCase();
      for (const kb of kbs) {
        if (kb.keywords.some((kw) => ql.includes(kw.toLowerCase()))) {
          return { answer: isBanglaScript ? kb.answer_bn : kb.answer_en, matchedTopic: kb.topic, isDemoScripted: true };
        }
      }

      // Built-in intent matcher covering Bangla / English / Banglish for AutoNovaQ features only
      const intents: { keys: string[]; bn: string; en: string }[] = [
        {
          keys: ["recharge", "bill", "due", "advance", "রিচার্জ", "বিল", "বকেয়া", "অগ্রিম", "taka"],
          bn: "বিল ও কালেকশন থেকে রিচার্জ বা বকেয়া আদায় করতে পারবেন। এখানে শুধুমাত্র বিল, বকেয়া ও অগ্রিম আছে (ব্যালেন্স নেই); বকেয়া আদায়ে লাইন চালু হয় না, বর্তমান মাসের রিচার্জে লাইন চালু হয়।",
          en: "Go to Billing & Collection or the Client Profile to Recharge or Collect Due. Money uses Bill, Due, and Advance only; Collect Due never reactivates an expired line—only recharging the current bill does.",
        },
        {
          keys: ["mikrotik", "router", "tunnel", "cgnat", "মাইক্রোটিক", "রাউটার", "সিঙ্ক", "sync"],
          bn: "নেটওয়ার্ক → MikroTik মেনুতে প্রতিটি রাউটারের ⋮ মেনু থেকে Package Sync ও User Sync করা যায়। CGNAT থাকলে Direct বা Tunnel (CGNAT) মোড বেছে নিন।",
          en: "Open Network → MikroTik and use the per-router ⋮ menu for Package Sync and User Sync. For routers behind CGNAT, choose Tunnel (CGNAT) mode to generate an outbound SSTP script.",
        },
        {
          keys: ["olt", "onu", "dbm", "rx", "ওএলটি", "সিগন্যাল", "এক্সট্রা"],
          bn: "নেটওয়ার্ক → OLT এবং OLT Users থেকে ৩০ মিনিট অন্তর অটো-সিঙ্ক হয়। RX রঙ: -১২ থেকে -২৪ সবুজ, -২৪ থেকে -২৭ হলুদ, -২৭-এর নিচে লাল এবং -১২-এর বেশি হলে হলুদ সতর্কতা।",
          en: "OLT & OLT Users auto-sync every 30 minutes. RX colours: -12 to -24 dBm green, -24 to -27 yellow, below -27 red, above -12 yellow (too strong).",
        },
        {
          keys: ["telegram", "area down", "alert", "টেলিগ্রাম", "এলাকা", "ডাউন"],
          bn: "সেটিংস → Telegram Alert থেকে BotFather টোকেন ও Chat ID যোগ করে টেস্ট মেসেজ পাঠান। একটি এলাকা ডাউন হলে একটিই টেলিগ্রাম অ্যালার্ট যাবে।",
          en: "Configure your BotFather token and Chat IDs in Settings → Telegram Alert and click Test Message. Area Down sends one consolidated alert per outage incident.",
        },
        {
          keys: ["voucher", "offer", "referral", "ভাউচার", "অফার", "রেফারেল"],
          bn: "অফার ভাউচার ৬ অক্ষরের কোড; মাসে ১টি ব্যবহার করা যায় এবং ৩ বার ভুল কোড দিলে ক্লায়েন্ট আইডি লক হয়। রেফারেল বোনাস নতুন লাইন পেমেন্ট ও চালু হওয়ার পর অগ্রিমে যোগ হয়।",
          en: "Offer vouchers are 6-character codes (1 per month; 3 wrong tries lock the Client ID until office unlock). Referral bonuses credit automatically to Advance once the referred line pays and goes active.",
        },
      ];
      for (const it of intents) {
        if (it.keys.some((k) => ql.includes(k))) {
          return { answer: isBanglaScript ? it.bn : it.en, matchedTopic: "built_in", isDemoScripted: true };
        }
      }

      return {
        answer: isBanglaScript
          ? `দুঃখিত, এই বিষয়ে আমাদের সফটওয়্যার গাইডে নিশ্চিত তথ্য পাওয়া যায়নি। অনুগ্রহ করে সাপোর্টে কল করুন: ${phone}`
          : `I can only answer verified AutoNovaQ software questions and could not find a match for that. Please call Support: ${phone}`,
        matchedTopic: "fallback",
        isDemoScripted: true,
      };
    });
    return c.json(out);
  },
);

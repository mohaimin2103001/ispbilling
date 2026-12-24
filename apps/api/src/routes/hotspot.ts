import { zValidator } from "@hono/zod-validator";
import { isResellerRole } from "@isp/authz";
import { decrypt, encrypt } from "@isp/crypto";
import { keepDeleted,
  appendActivity, createHotspotBatch, getRouterOpts, hotspotCodeHash, kickHotspotUser, maskHotspotCode, newHotspotCode,
  readHotspotLive, recordHotspotSale, RouterOsError, syncHotspotRouter, tenantTx, type HotspotLive, type HotspotPushResult, type Sql, type Tx,
} from "@isp/db";
import { dhakaToday, normalizeBdPhone, normalizeMac } from "@isp/domain";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv, AuthUser } from "../context.js";
import { CodedError } from "../lib/errors.js";
import { naturalOrder, orderBy, pageSizeOf } from "../lib/lists.js";
import { getBranchScope, normalizeSearchQuery, requirePermission } from "../middleware.js";
import { tenantDek } from "../secrets.js";

export const hotspot = new Hono<AppEnv>();

/** Hotspot belongs to the merchant's own shop: a reseller never sees it, whatever extra permission they were given. */
hotspot.use("*", createMiddleware<AppEnv>(async (c, next) => {
  if (isResellerRole(c.get("user").role)) throw new HTTPException(403, { message: "Hotspot is not available to resellers" });
  await next();
}));

const view = requirePermission("hotspot.view");
const manage = requirePermission("hotspot.manage");
const mayManage = (u: AuthUser) => u.permissions.has("hotspot.manage");

const uuid = z.string().uuid();
const method = z.enum(["cash", "bkash", "nagad", "bank"]);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s), "invalid date");
const idParam = zValidator("param", z.object({ id: uuid }));

/** Routers this person may work with: staff of one branch see that branch's routers and the shared ones. */
const inBranch = (tx: Tx, u: AuthUser, col = "r") => {
  const b = getBranchScope(u);
  return tx`(${b}::uuid IS NULL OR ${tx(col)}.branch_id IS NULL OR ${tx(col)}.branch_id = ${b}::uuid)`;
};
const routersOf = (tx: Tx, u: AuthUser) => tx<{ id: string; name: string; host: string; status: string }[]>`
  SELECT r.id, r.name, r.host, r.status FROM routers r WHERE r.tenant_id = ${u.tenantId} AND ${inBranch(tx, u)} ORDER BY lower(r.name)`;
const needRouter = async (tx: Tx, u: AuthUser, id: string) => {
  if (!(await routersOf(tx, u)).some((r) => r.id === id)) throw new HTTPException(404, { message: "router not found" });
};

/** Sends what is waiting to these routers. The answer says whether the router has it yet; if not, the worker keeps trying. */
async function pushNow(sql: Sql, tenantId: string, kek: Buffer, routerIds: (string | null)[]): Promise<{ state: "pushed" | "pending"; reasonKey: string | null }> {
  const results = await Promise.all([...new Set(routerIds)].filter((r): r is string => !!r).map((id) =>
    syncHotspotRouter(sql, tenantId, kek, id).catch((e): HotspotPushResult => {
      console.error(`hotspot push failed for router ${id}`, e);
      return { ok: false, reasonKey: "unreachable", pushed: 0, failed: 0 };
    })));
  const bad = results.find((r) => !r.ok || r.failed > 0);
  return bad ? { state: "pending", reasonKey: bad.reasonKey } : { state: "pushed", reasonKey: null };
}

/** Reads several routers side by side, outside any transaction. */
async function readRouters(sql: Sql, kek: Buffer, u: AuthUser, want: "all" | "active", only?: string) {
  const list = await tenantTx(sql, u, async (tx) => {
    const rows = (await routersOf(tx, u)).filter((r) => !only || r.id === only);
    const out = [];
    for (const r of rows) {
      out.push({
        id: r.id, name: r.name,
        opts: await getRouterOpts(tx, u.tenantId, r.id, kek).catch((e) => {
          if (e instanceof RouterOsError) return e.reasonKey;
          throw e;
        }),
      });
    }
    return out;
  });
  return Promise.all(list.map(async (r) => ({
    id: r.id, name: r.name,
    live: typeof r.opts === "string" ? ({ ok: false, reasonKey: r.opts } as HotspotLive) : await readHotspotLive(r.opts, want),
  })));
}

/* ───────── Dashboard ───────── */

hotspot.get("/dashboard", view, async (c) => {
  const u = c.get("user");
  const today = dhakaToday();
  return c.json(await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [v] = await tx`
      SELECT count(*) FILTER (WHERE v.status = 'unused')::int AS unused, count(*) FILTER (WHERE v.status = 'active')::int AS active,
             count(*) FILTER (WHERE v.status = 'expired')::int AS expired, count(*) FILTER (WHERE v.status = 'disabled')::int AS disabled,
             count(*) FILTER (WHERE v.status = 'unused' AND v.sold_at IS NULL)::int AS "inStock",
             count(*) FILTER (WHERE v.push_state = 'pending')::int AS waiting
      FROM hotspot_vouchers v LEFT JOIN routers r ON r.id = v.router_id WHERE v.tenant_id = ${u.tenantId} AND ${inBranch(tx, u)}`;
    const [m] = await tx`
      SELECT count(*) FILTER (WHERE h.deleted_at IS NULL AND h.status = 'active')::int AS active,
             count(*) FILTER (WHERE h.deleted_at IS NULL AND h.status = 'expired')::int AS expired,
             count(*) FILTER (WHERE h.deleted_at IS NULL AND h.status = 'disabled')::int AS disabled,
             count(*) FILTER (WHERE h.deleted_at IS NULL AND h.status = 'active' AND h.expires_on <= ${today}::date + 3)::int AS "endingSoon",
             count(*) FILTER (WHERE h.push_state = 'pending')::int AS waiting
      FROM hotspot_clients h LEFT JOIN routers r ON r.id = h.router_id WHERE h.tenant_id = ${u.tenantId} AND ${inBranch(tx, u)}`;
    const sale = tx`FROM hotspot_sales s
      LEFT JOIN hotspot_clients h ON h.id = s.hotspot_client_id LEFT JOIN hotspot_voucher_batches b ON b.id = s.batch_id
      LEFT JOIN routers r ON r.id = COALESCE(h.router_id, b.router_id) WHERE s.tenant_id = ${u.tenantId} AND ${inBranch(tx, u)}`;
    const [i] = await tx`
      SELECT COALESCE(sum(s.amount_paisa) FILTER (WHERE (s.received_at AT TIME ZONE 'Asia/Dhaka')::date = ${today}::date), 0)::float8 AS "todayPaisa",
             COALESCE(sum(s.amount_paisa) FILTER (WHERE s.kind = 'voucher'), 0)::float8 AS "voucherPaisa",
             COALESCE(sum(s.amount_paisa) FILTER (WHERE s.kind = 'monthly'), 0)::float8 AS "monthlyPaisa"
      ${sale} AND to_char(s.received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = ${today.slice(0, 7)}`;
    const recent = await tx`
      SELECT s.id, s.kind, s.quantity, s.amount_paisa::float8 AS "amountPaisa", s.method, s.received_at AS "receivedAt", w.name AS "receivedBy",
             h.name AS "clientName", h.code AS "clientCode", b.batch_no AS "batchNo"
      FROM (SELECT s.id ${sale} ORDER BY s.received_at DESC LIMIT 10) x JOIN hotspot_sales s ON s.id = x.id
      LEFT JOIN hotspot_clients h ON h.id = s.hotspot_client_id LEFT JOIN hotspot_voucher_batches b ON b.id = s.batch_id LEFT JOIN users w ON w.id = s.received_by
      ORDER BY s.received_at DESC`;
    return { vouchers: v, monthly: m, income: i, recent };
  }));
});

/* ───────── MikroTik ───────── */

hotspot.get("/routers", view, async (c) => {
  const u = c.get("user");
  const items = await tenantTx(c.get("deps").sql, u, (tx) => tx`
    SELECT r.id, r.name, r.host,
      (SELECT count(*)::int FROM hotspot_vouchers v WHERE v.router_id = r.id AND v.status IN ('unused', 'active')) AS vouchers,
      (SELECT count(*)::int FROM hotspot_clients h WHERE h.router_id = r.id AND h.deleted_at IS NULL) AS clients,
      (SELECT count(*)::int FROM hotspot_vouchers v WHERE v.router_id = r.id AND v.push_state = 'pending')
        + (SELECT count(*)::int FROM hotspot_clients h WHERE h.router_id = r.id AND h.push_state = 'pending')
        + (SELECT count(*)::int FROM hotspot_profile_pushes p WHERE p.router_id = r.id AND p.push_state = 'pending') AS waiting
    FROM routers r WHERE r.tenant_id = ${u.tenantId} AND ${inBranch(tx, u)} ORDER BY lower(r.name)`);
  return c.json({ items });
});

/** Which MikroTiks really run a hotspot server, read from them now. */
hotspot.get("/routers/live", view, async (c) => {
  const { sql, kek } = c.get("deps");
  const items = await readRouters(sql, kek, c.get("user"), "all");
  return c.json({
    items: items.map((r) => ({
      id: r.id,
      ...(r.live.ok
        ? { ok: true, servers: r.live.servers, userProfiles: r.live.userProfiles, userCount: r.live.userCount, activeCount: r.live.active.length }
        : { ok: false, reasonKey: r.live.reasonKey }),
    })),
  });
});

hotspot.post("/push", manage, zValidator("json", z.object({ routerId: uuid.optional() })), async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const only = c.req.valid("json").routerId;
  const ids = (await tenantTx(sql, u, (tx) => routersOf(tx, u))).map((r) => r.id).filter((id) => !only || id === only);
  if (only && ids.length === 0) throw new HTTPException(404, { message: "router not found" });
  return c.json({ push: await pushNow(sql, u.tenantId, kek, ids) });
});

/* ───────── Packages ───────── */

const packageBody = z.object({
  kind: z.enum(["voucher", "monthly"]),
  name: z.string().trim().min(1).max(60),
  pricePaisa: z.number().int().min(0).max(100_000_000),
  validityMinutes: z.number().int().min(5).max(527_040).optional(),
  dataLimitMb: z.number().int().min(1).max(10_000_000).nullable().optional(),
  downMbps: z.number().min(0.1).max(10_000),
  upMbps: z.number().min(0.1).max(10_000),
  sharedUsers: z.number().int().min(1).max(100).default(1),
  active: z.boolean().optional(),
});
const MONTH_MINUTES = 43_200;
const needMinutes = (b: { kind: string; validityMinutes?: number | undefined }) => {
  if (b.kind === "monthly") return MONTH_MINUTES;
  if (!b.validityMinutes) throw new HTTPException(400, { message: "validityMinutes is required for a voucher package" });
  return b.validityMinutes;
};
const uniqueAs = (code: string, message: string) => (e: unknown): never => {
  if ((e as { code?: string }).code === "23505") throw new CodedError(409, code, message);
  throw e;
};

hotspot.get("/packages", view, async (c) => {
  const u = c.get("user");
  const items = await tenantTx(c.get("deps").sql, u, (tx) => tx`
    SELECT p.id, p.kind, p.name, p.price_paisa::float8 AS "pricePaisa", p.validity_minutes AS "validityMinutes", p.data_limit_mb AS "dataLimitMb",
           p.down_mbps::float8 AS "downMbps", p.up_mbps::float8 AS "upMbps", p.shared_users AS "sharedUsers", p.profile_name AS "profileName", p.active,
           (SELECT count(*)::int FROM hotspot_vouchers v WHERE v.package_id = p.id AND v.status IN ('unused', 'active')) AS vouchers,
           (SELECT count(*)::int FROM hotspot_clients h WHERE h.package_id = p.id AND h.deleted_at IS NULL) AS clients
    FROM hotspot_packages p WHERE p.tenant_id = ${u.tenantId} ORDER BY p.kind DESC, p.price_paisa, lower(p.name)`);
  return c.json({ items });
});

hotspot.post("/packages", manage, zValidator("json", packageBody), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const minutes = needMinutes(b);
  // The suffix keeps two packages, or a profile made by hand on the router, from sharing a name.
  const slug = b.name.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "package";
  const id = await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [p] = await tx<{ id: string }[]>`
      INSERT INTO hotspot_packages (tenant_id, kind, name, price_paisa, validity_minutes, data_limit_mb, down_mbps, up_mbps, shared_users, profile_name)
      VALUES (${u.tenantId}, ${b.kind}, ${b.name}, ${b.pricePaisa}, ${minutes}, ${b.dataLimitMb ?? null}, ${b.downMbps}, ${b.upMbps}, ${b.sharedUsers}, ${`hs-${slug}-${newHotspotCode(4)}`})
      RETURNING id`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "hotspot.package.created", entity: "hotspot_package", entityId: p!.id, diff: { ...b, validityMinutes: minutes } });
    return p!.id;
  }).catch(uniqueAs("hs_name_taken", "A hotspot package with this name already exists"));
  return c.json({ id }, 201);
});

hotspot.patch("/packages/:id", manage, idParam, zValidator("json", packageBody.omit({ kind: true })), async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const { id } = c.req.valid("param");
  const b = c.req.valid("json");
  const routers = await tenantTx(sql, u, async (tx) => {
    const [old] = await tx<{ kind: string; name: string; price: number; data_limit_mb: number | null; down: number; up: number; shared_users: number; active: boolean }[]>`
      SELECT kind, name, price_paisa::float8 AS price, data_limit_mb, down_mbps::float8 AS down, up_mbps::float8 AS up, shared_users, active
      FROM hotspot_packages WHERE id = ${id} AND tenant_id = ${u.tenantId} FOR UPDATE`;
    if (!old) throw new HTTPException(404, { message: "package not found" });
    const limit = b.dataLimitMb ?? null;
    await tx`
      UPDATE hotspot_packages SET name = ${b.name}, price_paisa = ${b.pricePaisa}, validity_minutes = ${needMinutes({ ...b, kind: old.kind })}, data_limit_mb = ${limit},
        down_mbps = ${b.downMbps}, up_mbps = ${b.upMbps}, shared_users = ${b.sharedUsers}, active = ${b.active ?? old.active}
      WHERE id = ${id} AND tenant_id = ${u.tenantId}`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "hotspot.package.updated", entity: "hotspot_package", entityId: id, diff: { from: old, to: b } });
    const touched: { router_id: string }[] = [];
    if (old.down !== b.downMbps || old.up !== b.upMbps || old.shared_users !== b.sharedUsers) {
      touched.push(...await tx<{ router_id: string }[]>`
        UPDATE hotspot_profile_pushes SET push_state = 'pending', push_error = NULL, push_rev = push_rev + 1 WHERE tenant_id = ${u.tenantId} AND package_id = ${id} RETURNING router_id`);
    }
    // Vouchers keep the limits they were printed with; monthly clients follow their package.
    if (old.data_limit_mb !== limit) {
      touched.push(...await tx<{ router_id: string }[]>`
        UPDATE hotspot_clients SET push_state = 'pending', push_error = NULL, push_rev = push_rev + 1
        WHERE tenant_id = ${u.tenantId} AND package_id = ${id} AND deleted_at IS NULL AND router_id IS NOT NULL RETURNING router_id`);
    }
    return touched.map((t) => t.router_id);
  }).catch(uniqueAs("hs_name_taken", "A hotspot package with this name already exists"));
  return c.json({ ok: true, push: await pushNow(sql, u.tenantId, kek, routers) });
});

hotspot.delete("/packages/:id", manage, idParam, async (c) => {
  const u = c.get("user");
  const { id } = c.req.valid("param");
  await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [used] = await tx`
      SELECT 1 FROM hotspot_voucher_batches WHERE tenant_id = ${u.tenantId} AND package_id = ${id}
      UNION ALL SELECT 1 FROM hotspot_clients WHERE tenant_id = ${u.tenantId} AND package_id = ${id} LIMIT 1`;
    if (used) throw new CodedError(409, "hs_package_in_use", "This package has vouchers or clients. Turn it off instead");
    const [pk] = await tx<{ name: string }[]>`SELECT name FROM hotspot_packages WHERE id = ${id} AND tenant_id = ${u.tenantId}`;
    if (pk) await keepDeleted(tx, u.tenantId, u.userId, { section: "hotspot", table: "hotspot_packages", id, name: pk.name });
    const [gone] = await tx<{ name: string }[]>`DELETE FROM hotspot_packages WHERE id = ${id} AND tenant_id = ${u.tenantId} RETURNING name`;
    if (!gone) throw new HTTPException(404, { message: "package not found" });
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "hotspot.package.deleted", entity: "hotspot_package", entityId: id, diff: { name: gone.name } });
  });
  return c.json({ ok: true });
});

/* ───────── Vouchers ───────── */

hotspot.get("/batches", view, async (c) => {
  const u = c.get("user");
  const items = await tenantTx(c.get("deps").sql, u, (tx) => tx`
    SELECT b.id, b.batch_no AS "batchNo", b.quantity, b.note, b.created_at AS "createdAt", p.name AS "packageName", r.name AS "routerName", w.name AS "createdBy",
           (SELECT count(*)::int FROM hotspot_vouchers v WHERE v.batch_id = b.id AND v.sold_at IS NOT NULL) AS sold,
           (SELECT count(*)::int FROM hotspot_vouchers v WHERE v.batch_id = b.id AND v.sold_at IS NULL AND v.status = 'unused') AS "inStock"
    FROM hotspot_voucher_batches b JOIN hotspot_packages p ON p.id = b.package_id LEFT JOIN routers r ON r.id = b.router_id LEFT JOIN users w ON w.id = b.created_by
    WHERE b.tenant_id = ${u.tenantId} AND ${inBranch(tx, u)} ORDER BY b.batch_no DESC LIMIT 1000`);
  return c.json({ items });
});

const VOUCHER_SORT = {
  batchNo: ["b.batch_no", "v.serial"], packageName: "lower(p.name)", routerName: "lower(r.name)", pricePaisa: "v.price_paisa", status: "v.status",
  soldAt: "v.sold_at", firstUsedAt: "v.first_used_at", expiresAt: "v.expires_at", usedBytes: "v.used_bytes", pushState: "v.push_state",
};

hotspot.get("/vouchers", view, async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const q = c.req.query();
  const size = pageSizeOf(q["pageSize"], 100);
  const page = Math.max(1, Math.floor(Number(q["page"])) || 1);
  const pick = (k: string) => (uuid.safeParse(q[k]).success ? q[k]! : null);
  const status = ["unused", "active", "expired", "disabled"].includes(q["status"] ?? "") ? q["status"]! : null;
  const sold = q["sold"] === "yes" ? true : q["sold"] === "no" ? false : null;
  const typed = (normalizeSearchQuery(q["q"]).q ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "") || null;
  const full = mayManage(u);
  return c.json(await tenantTx(sql, u, async (tx) => {
    const from = tx`FROM hotspot_vouchers v JOIN hotspot_voucher_batches b ON b.id = v.batch_id JOIN hotspot_packages p ON p.id = v.package_id
      LEFT JOIN routers r ON r.id = v.router_id LEFT JOIN users w ON w.id = v.sold_by
      WHERE v.tenant_id = ${u.tenantId} AND ${inBranch(tx, u)}
        AND (${status}::text IS NULL OR v.status = ${status}) AND (${sold}::boolean IS NULL OR (v.sold_at IS NOT NULL) = ${sold}::boolean)
        AND (${pick("batchId")}::uuid IS NULL OR v.batch_id = ${pick("batchId")}::uuid) AND (${pick("packageId")}::uuid IS NULL OR v.package_id = ${pick("packageId")}::uuid)
        AND (${pick("routerId")}::uuid IS NULL OR v.router_id = ${pick("routerId")}::uuid)
        AND (${typed}::text IS NULL OR v.code_hash = ${typed ? hotspotCodeHash(u.tenantId, typed) : ""} OR v.code_tail = ${typed ?? ""})`;
    const [n] = await tx<{ total: number }[]>`SELECT count(*)::int AS total ${from}`;
    const rows = await tx<{ codeEnc: Buffer; codeTail: string }[]>`
      SELECT v.id, v.code_enc AS "codeEnc", v.code_tail AS "codeTail", v.serial, b.batch_no AS "batchNo", p.name AS "packageName", r.name AS "routerName",
             v.price_paisa::float8 AS "pricePaisa", v.validity_minutes AS "validityMinutes", v.data_limit_mb AS "dataLimitMb", v.status,
             v.sold_at AS "soldAt", w.name AS "soldBy", v.first_used_at AS "firstUsedAt", v.expires_at AS "expiresAt",
             v.used_bytes::float8 AS "usedBytes", v.push_state AS "pushState", v.push_error AS "pushError"
      ${from} ORDER BY ${tx.unsafe(orderBy(VOUCHER_SORT, q["sort"], q["dir"], "b.batch_no DESC, v.serial"))} LIMIT ${size} OFFSET ${(page - 1) * size}`;
    const dek = full && rows.length > 0 ? await tenantDek(tx, u.tenantId, kek) : null;
    return {
      total: n!.total, page, pageSize: size,
      items: rows.map(({ codeEnc, codeTail, ...r }) => ({ ...r, code: dek ? decrypt(codeEnc, dek).toString("utf8") : maskHotspotCode(codeTail) })),
    };
  }));
});

hotspot.post("/vouchers", manage, zValidator("json", z.object({
  packageId: uuid, routerId: uuid, quantity: z.number().int().min(1).max(500), note: z.string().trim().max(200).optional(),
})), async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const b = c.req.valid("json");
  const batch = await tenantTx(sql, u, async (tx) => {
    await needRouter(tx, u, b.routerId);
    const made = await createHotspotBatch(tx, u.tenantId, kek, { ...b, note: b.note || null, createdBy: u.userId });
    if (!made) throw new CodedError(409, "hs_package_off", "Choose a voucher package that is turned on");
    return made;
  });
  return c.json({ ...batch, push: await pushNow(sql, u.tenantId, kek, [b.routerId]) }, 201);
});

/** Codes for the printed cards. Every print is written to the log, since a printed code is as good as money. */
hotspot.get("/batches/:id/print", manage, idParam, async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const { id } = c.req.valid("param");
  return c.json(await tenantTx(sql, u, async (tx) => {
    const [batch] = await tx<{ batchNo: number }[]>`
      SELECT b.batch_no AS "batchNo", p.name AS "packageName", r.name AS "routerName", p.down_mbps::float8 AS "downMbps", p.up_mbps::float8 AS "upMbps", t.name AS "shopName"
      FROM hotspot_voucher_batches b JOIN hotspot_packages p ON p.id = b.package_id JOIN tenants t ON t.id = b.tenant_id LEFT JOIN routers r ON r.id = b.router_id
      WHERE b.id = ${id} AND b.tenant_id = ${u.tenantId} AND ${inBranch(tx, u)}`;
    if (!batch) throw new HTTPException(404, { message: "batch not found" });
    const rows = await tx<{ serial: number; code_enc: Buffer; price: number; minutes: number; mb: number | null }[]>`
      SELECT serial, code_enc, price_paisa::float8 AS price, validity_minutes AS minutes, data_limit_mb AS mb FROM hotspot_vouchers
      WHERE batch_id = ${id} AND tenant_id = ${u.tenantId} AND status = 'unused' ORDER BY serial`;
    const dek = await tenantDek(tx, u.tenantId, kek);
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "hotspot.vouchers.printed", entity: "hotspot_batch", entityId: id, diff: { batchNo: batch.batchNo, count: rows.length } });
    return { batch, cards: rows.map((r) => ({ serial: r.serial, code: decrypt(r.code_enc, dek).toString("utf8"), pricePaisa: r.price, validityMinutes: r.minutes, dataLimitMb: r.mb })) };
  }));
});

const voucherIds = z.array(uuid).min(1).max(500);

/** Counter sale: one receipt for the vouchers handed over. Selling the same voucher twice is refused. */
hotspot.post("/vouchers/sell", manage, zValidator("json", z.object({ ids: voucherIds, method, requestKey: uuid })), async (c) => {
  const u = c.get("user");
  const b = c.req.valid("json");
  const ids = [...new Set(b.ids)];
  return c.json(await tenantTx(c.get("deps").sql, u, async (tx) => {
    const [again] = await tx<{ id: string; quantity: number; amount: number }[]>`
      SELECT id, quantity, amount_paisa::float8 AS amount FROM hotspot_sales WHERE tenant_id = ${u.tenantId} AND request_key = ${b.requestKey}`;
    if (again) return { saleId: again.id, count: again.quantity, amountPaisa: again.amount };
    const rows = await tx<{ price: number; batch_id: string; status: string; sold: boolean }[]>`
      SELECT v.price_paisa::float8 AS price, v.batch_id, v.status, v.sold_at IS NOT NULL AS sold FROM hotspot_vouchers v LEFT JOIN routers r ON r.id = v.router_id
      WHERE v.tenant_id = ${u.tenantId} AND v.id = ANY(${ids}::uuid[]) AND ${inBranch(tx, u)} FOR UPDATE OF v`;
    if (rows.length !== ids.length) throw new HTTPException(404, { message: "voucher not found" });
    if (rows.some((r) => r.sold || r.status === "expired" || r.status === "disabled")) throw new CodedError(409, "hs_not_sellable", "Some of these vouchers are already sold, ended or turned off");
    const amountPaisa = rows.reduce((a, r) => a + r.price, 0);
    const batches = new Set(rows.map((r) => r.batch_id));
    const saleId = await recordHotspotSale(tx, u.tenantId, {
      kind: "voucher", batchId: batches.size === 1 ? rows[0]!.batch_id : null, quantity: rows.length, amountPaisa, method: b.method, receivedBy: u.userId, requestKey: b.requestKey,
    });
    await tx`UPDATE hotspot_vouchers SET sold_at = now(), sold_by = ${u.userId}, sale_id = ${saleId} WHERE tenant_id = ${u.tenantId} AND id = ANY(${ids}::uuid[])`;
    return { saleId, count: rows.length, amountPaisa };
  }));
});

hotspot.post("/vouchers/status", manage, zValidator("json", z.object({ ids: voucherIds, enabled: z.boolean() })), async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const b = c.req.valid("json");
  const rows = await tenantTx(sql, u, async (tx) => {
    const done = await tx<{ router_id: string | null; code_tail: string }[]>`
      UPDATE hotspot_vouchers v SET push_state = 'pending', push_error = NULL, push_rev = push_rev + 1,
        status = CASE WHEN NOT ${b.enabled} THEN 'disabled' WHEN v.expires_at <= now() THEN 'expired' WHEN v.first_used_at IS NULL THEN 'unused' ELSE 'active' END
      WHERE v.tenant_id = ${u.tenantId} AND v.id = ANY(${b.ids}::uuid[])
        AND (v.router_id IS NULL OR v.router_id IN (SELECT r.id FROM routers r WHERE ${inBranch(tx, u)}))
        AND CASE WHEN ${b.enabled} THEN v.status = 'disabled' ELSE v.status IN ('unused', 'active') END
      RETURNING v.router_id, v.code_tail`;
    if (done.length > 0) {
      await appendActivity(tx, u.tenantId, {
        actorId: u.userId, action: b.enabled ? "hotspot.vouchers.enabled" : "hotspot.vouchers.disabled", entity: "hotspot_voucher",
        diff: { count: done.length, codes: done.slice(0, 50).map((r) => maskHotspotCode(r.code_tail)) },
      });
    }
    return done;
  });
  return c.json({ count: rows.length, push: await pushNow(sql, u.tenantId, kek, rows.map((r) => r.router_id)) });
});

/* ───────── Monthly clients ───────── */

const username = z.string().trim().regex(/^[A-Za-z0-9._@-]{2,64}$/, "Use 2 to 64 English letters, numbers or . _ @ -");
const clientFields = {
  name: z.string().trim().min(1).max(120),
  phone: z.string().trim().max(30).nullable().optional(),
  packageId: uuid,
  mac: z.string().trim().max(30).nullable().optional(),
  password: z.string().min(4).max(64).regex(/^[\x21-\x7e]+$/, "Use English letters, numbers or symbols without spaces").optional(),
};
const cleanPhone = (raw: string | null | undefined) => {
  if (!raw) return null;
  const p = normalizeBdPhone(raw);
  if (!p) throw new CodedError(400, "phone_invalid", "Enter a valid mobile number");
  return p;
};
const cleanMac = (raw: string | null | undefined) => {
  if (!raw) return null;
  const m = normalizeMac(raw);
  if (!m) throw new CodedError(400, "hs_mac_invalid", "Enter a valid MAC address, for example AA:BB:CC:DD:EE:FF");
  return m;
};
const monthlyPackage = async (tx: Tx, u: AuthUser, id: string, mayBeOff = false) => {
  const [p] = await tx<{ price: number }[]>`
    SELECT price_paisa::float8 AS price FROM hotspot_packages WHERE id = ${id} AND tenant_id = ${u.tenantId} AND kind = 'monthly' AND (active OR ${mayBeOff})`;
  if (!p) throw new CodedError(409, "hs_package_off", "Choose a monthly package that is turned on");
  return p;
};
const lockClient = async (tx: Tx, u: AuthUser, id: string, trashed = false) => {
  const [h] = await tx<{ id: string; username: string; status: string; package_id: string; router_id: string | null; expires_on: string; name: string; phone: string | null; mac: string | null; password_enc: Buffer }[]>`
    SELECT h.id, h.username, h.status, h.package_id, h.router_id, h.expires_on::text, h.name, h.phone, h.mac, h.password_enc
    FROM hotspot_clients h LEFT JOIN routers r ON r.id = h.router_id
    WHERE h.id = ${id} AND h.tenant_id = ${u.tenantId} AND (h.deleted_at IS NOT NULL) = ${trashed} AND ${inBranch(tx, u)} FOR UPDATE OF h`;
  if (!h) throw new HTTPException(404, { message: "client not found" });
  return h;
};

const CLIENT_SORT = {
  code: naturalOrder("h.code"), name: "lower(h.name)", username: "lower(h.username)", packageName: "lower(p.name)", routerName: "lower(r.name)", pricePaisa: "p.price_paisa",
  expiresOn: "h.expires_on", status: "h.status", usedBytes: "h.used_bytes", pushState: "h.push_state", deletedAt: "h.deleted_at",
};

hotspot.get("/clients", view, async (c) => {
  const u = c.get("user");
  const q = c.req.query();
  const size = pageSizeOf(q["pageSize"], 100);
  const page = Math.max(1, Math.floor(Number(q["page"])) || 1);
  const trashed = q["trash"] === "1";
  const pick = (k: string) => (uuid.safeParse(q[k]).success ? q[k]! : null);
  const status = ["active", "expired", "disabled"].includes(q["status"] ?? "") ? q["status"]! : null;
  const s = normalizeSearchQuery(q["q"]);
  return c.json(await tenantTx(c.get("deps").sql, u, async (tx) => {
    const from = tx`FROM hotspot_clients h JOIN hotspot_packages p ON p.id = h.package_id LEFT JOIN routers r ON r.id = h.router_id
      WHERE h.tenant_id = ${u.tenantId} AND ${inBranch(tx, u)} AND (h.deleted_at IS NOT NULL) = ${trashed}
        AND (${status}::text IS NULL OR h.status = ${status}) AND (${pick("packageId")}::uuid IS NULL OR h.package_id = ${pick("packageId")}::uuid)
        AND (${pick("routerId")}::uuid IS NULL OR h.router_id = ${pick("routerId")}::uuid)
        AND (${s.like}::text IS NULL OR h.name ILIKE ${s.like} OR h.username ILIKE ${s.like} OR h.code ILIKE ${s.like} OR h.phone LIKE ${s.phoneDigits ? `%${s.phoneDigits}%` : ""})`;
    const [n] = await tx<{ total: number }[]>`SELECT count(*)::int AS total ${from}`;
    const items = await tx`
      SELECT h.id, h.code, h.name, h.phone, h.username, h.package_id AS "packageId", p.name AS "packageName", p.price_paisa::float8 AS "pricePaisa", h.router_id AS "routerId", r.name AS "routerName",
             h.mac, h.expires_on::text AS "expiresOn", h.status, h.used_bytes::float8 AS "usedBytes", p.data_limit_mb AS "dataLimitMb",
             h.push_state AS "pushState", h.push_error AS "pushError", h.deleted_at AS "deletedAt"
      ${from} ORDER BY ${tx.unsafe(orderBy(CLIENT_SORT, q["sort"], q["dir"], trashed ? "h.deleted_at DESC" : "h.created_at DESC"))} LIMIT ${size} OFFSET ${(page - 1) * size}`;
    return { items, total: n!.total, page, pageSize: size };
  }));
});

const payment = z.object({ months: z.number().int().min(1).max(12), method, requestKey: uuid });

hotspot.post("/clients", manage, zValidator("json", z.object({
  ...clientFields, username, routerId: uuid, expiresOn: isoDate.optional(), payment: payment.optional(),
}).refine((b) => !!b.expiresOn !== !!b.payment, "Give either the first payment or an expiry date")), async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const b = c.req.valid("json");
  const [phone, mac] = [cleanPhone(b.phone), cleanMac(b.mac)];
  const today = dhakaToday();
  const made = await tenantTx(sql, u, async (tx) => {
    await needRouter(tx, u, b.routerId);
    const pkg = await monthlyPackage(tx, u, b.packageId);
    const [no] = await tx<{ value: string }[]>`
      INSERT INTO counters (tenant_id, name, value) VALUES (${u.tenantId}, 'hotspot_client', 1)
      ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1 RETURNING value`;
    const code = `HS-${no!.value.padStart(4, "0")}`;
    const password = b.password ?? newHotspotCode();
    const [row] = await tx<{ id: string; expires_on: string }[]>`
      INSERT INTO hotspot_clients (tenant_id, code, name, phone, username, password_enc, package_id, router_id, mac, expires_on, status, created_by)
      SELECT ${u.tenantId}, ${code}, ${b.name}, ${phone}, ${b.username}, ${encrypt(password, await tenantDek(tx, u.tenantId, kek))}, ${b.packageId}, ${b.routerId}, ${mac}, d.day,
             CASE WHEN d.day < ${today}::date THEN 'expired' ELSE 'active' END, ${u.userId}
      FROM (SELECT COALESCE(${b.expiresOn ?? null}::date, (${today}::date + make_interval(months => ${b.payment?.months ?? 0}))::date) AS day) d
      RETURNING id, expires_on::text`;
    await appendActivity(tx, u.tenantId, {
      actorId: u.userId, action: "hotspot.client.created", entity: "hotspot_client", entityId: row!.id,
      diff: { code, name: b.name, username: b.username, packageId: b.packageId, routerId: b.routerId, expiresOn: row!.expires_on },
    });
    if (b.payment) {
      await recordHotspotSale(tx, u.tenantId, {
        kind: "monthly", clientId: row!.id, quantity: b.payment.months, amountPaisa: pkg.price * b.payment.months, method: b.payment.method, receivedBy: u.userId, requestKey: b.payment.requestKey,
      });
    }
    return { id: row!.id, code, expiresOn: row!.expires_on };
  }).catch((e: unknown): never => {
    if ((e as { constraint_name?: string }).constraint_name === "hotspot_sales_tenant_id_request_key_key") throw new CodedError(409, "hs_username_taken", "This client was already saved");
    return uniqueAs("hs_username_taken", "This hotspot username is already used")(e);
  });
  return c.json({ ...made, push: await pushNow(sql, u.tenantId, kek, [b.routerId]) }, 201);
});

/** The username and the MikroTik stay as they were made; everything else can be changed here. */
hotspot.patch("/clients/:id", manage, idParam, zValidator("json", z.object({ ...clientFields, expiresOn: isoDate, enabled: z.boolean() })), async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const { id } = c.req.valid("param");
  const b = c.req.valid("json");
  const [phone, mac] = [cleanPhone(b.phone), cleanMac(b.mac)];
  const routerId = await tenantTx(sql, u, async (tx) => {
    const old = await lockClient(tx, u, id);
    await monthlyPackage(tx, u, b.packageId, old.package_id === b.packageId);
    const status = !b.enabled ? "disabled" : b.expiresOn < dhakaToday() ? "expired" : "active";
    const secret = b.password ? encrypt(b.password, await tenantDek(tx, u.tenantId, kek)) : old.password_enc;
    await tx`
      UPDATE hotspot_clients SET name = ${b.name}, phone = ${phone}, package_id = ${b.packageId}, mac = ${mac}, password_enc = ${secret}, expires_on = ${b.expiresOn}::date, status = ${status},
        push_state = 'pending', push_error = NULL, push_rev = push_rev + 1
      WHERE id = ${id} AND tenant_id = ${u.tenantId}`;
    const was = { name: old.name, phone: old.phone, packageId: old.package_id, mac: old.mac, expiresOn: old.expires_on, status: old.status };
    const is: typeof was = { name: b.name, phone, packageId: b.packageId, mac, expiresOn: b.expiresOn, status };
    const changed = (Object.keys(is) as (keyof typeof is)[]).filter((k) => was[k] !== is[k]);
    await appendActivity(tx, u.tenantId, {
      actorId: u.userId, action: "hotspot.client.updated", entity: "hotspot_client", entityId: id,
      diff: { username: old.username, ...Object.fromEntries(changed.map((k) => [k, { from: was[k], to: is[k] }])), ...(b.password ? { passwordChanged: true } : {}) },
    });
    return old.router_id;
  });
  return c.json({ ok: true, push: await pushNow(sql, u.tenantId, kek, [routerId]) });
});

/** Takes the money and adds the months, counted from the later of today and the current last day. */
hotspot.post("/clients/:id/renew", manage, idParam, zValidator("json", payment), async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const { id } = c.req.valid("param");
  const b = c.req.valid("json");
  const r = await tenantTx(sql, u, async (tx) => {
    const h = await lockClient(tx, u, id);
    const [again] = await tx<{ amount: number }[]>`SELECT amount_paisa::float8 AS amount FROM hotspot_sales WHERE tenant_id = ${u.tenantId} AND request_key = ${b.requestKey}`;
    if (again) return { routerId: h.router_id, expiresOn: h.expires_on, amountPaisa: again.amount };
    const pkg = await monthlyPackage(tx, u, h.package_id, true);
    const amountPaisa = pkg.price * b.months;
    const [row] = await tx<{ expires_on: string }[]>`
      UPDATE hotspot_clients SET expires_on = (GREATEST(expires_on, ${dhakaToday()}::date) + make_interval(months => ${b.months}))::date, status = 'active', reset_usage = true,
        push_state = 'pending', push_error = NULL, push_rev = push_rev + 1
      WHERE id = ${id} AND tenant_id = ${u.tenantId} RETURNING expires_on::text`;
    await recordHotspotSale(tx, u.tenantId, { kind: "monthly", clientId: id, quantity: b.months, amountPaisa, method: b.method, receivedBy: u.userId, requestKey: b.requestKey });
    return { routerId: h.router_id, expiresOn: row!.expires_on, amountPaisa };
  });
  return c.json({ expiresOn: r.expiresOn, amountPaisa: r.amountPaisa, push: await pushNow(sql, u.tenantId, kek, [r.routerId]) });
});

hotspot.get("/clients/:id/password", manage, idParam, async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const { id } = c.req.valid("param");
  const password = await tenantTx(sql, u, async (tx) => {
    const h = await lockClient(tx, u, id);
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "hotspot.client.password_seen", entity: "hotspot_client", entityId: id, diff: { username: h.username } });
    return decrypt(h.password_enc, await tenantDek(tx, u.tenantId, kek)).toString("utf8");
  });
  return c.json({ password });
});

for (const [verb, path, trashed] of [["delete", "/clients/:id", false], ["post", "/clients/:id/restore", true]] as const) {
  hotspot[verb](path, manage, idParam, async (c) => {
    const u = c.get("user");
    const { sql, kek } = c.get("deps");
    const { id } = c.req.valid("param");
    const routerId = await tenantTx(sql, u, async (tx) => {
      const h = await lockClient(tx, u, id, trashed);
      await tx`
        UPDATE hotspot_clients SET deleted_at = ${trashed ? null : new Date()}, deleted_by = ${trashed ? null : u.userId},
          status = CASE WHEN status = 'active' AND expires_on < ${dhakaToday()}::date THEN 'expired' ELSE status END, push_state = 'pending', push_error = NULL, push_rev = push_rev + 1
        WHERE id = ${id} AND tenant_id = ${u.tenantId}`;
      await appendActivity(tx, u.tenantId, { actorId: u.userId, action: trashed ? "hotspot.client.restored" : "hotspot.client.trashed", entity: "hotspot_client", entityId: id, diff: { name: h.name, username: h.username } });
      return h.router_id;
    }).catch(uniqueAs("hs_username_taken", "This hotspot username is already used"));
    return c.json({ ok: true, push: await pushNow(sql, u.tenantId, kek, [routerId]) });
  });
}

/* ───────── Active users ───────── */

/** Who is logged in right now, straight from the routers. A login made with a voucher shows its code only to those who may see codes. */
hotspot.get("/active", view, async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const only = c.req.query("routerId");
  const routers = await readRouters(sql, kek, u, "active", uuid.safeParse(only).success ? only : undefined);
  const rows = routers.flatMap((r) => (r.live.ok ? r.live.active.map((a) => ({ ...a, routerId: r.id, routerName: r.name })) : []));
  const users = [...new Set(rows.map((r) => r.user))];
  const hashes = new Map(users.map((x) => [hotspotCodeHash(u.tenantId, x), x]));
  const known = await tenantTx(sql, u, async (tx) => {
    const out = new Map<string, { kind: "voucher" | "monthly"; label: string; packageName: string }>();
    if (users.length === 0) return out;
    for (const v of await tx<{ code_hash: string; code_tail: string; batch_no: number; package_name: string }[]>`
      SELECT v.code_hash, v.code_tail, b.batch_no, p.name AS package_name FROM hotspot_vouchers v JOIN hotspot_voucher_batches b ON b.id = v.batch_id JOIN hotspot_packages p ON p.id = v.package_id
      WHERE v.tenant_id = ${u.tenantId} AND v.code_hash = ANY(${[...hashes.keys()]}::text[])`) {
      const code = hashes.get(v.code_hash)!;
      out.set(code, { kind: "voucher", label: mayManage(u) ? code : maskHotspotCode(v.code_tail), packageName: v.package_name });
    }
    for (const h of await tx<{ username: string; name: string; package_name: string }[]>`
      SELECT h.username, h.name, p.name AS package_name FROM hotspot_clients h JOIN hotspot_packages p ON p.id = h.package_id
      WHERE h.tenant_id = ${u.tenantId} AND h.deleted_at IS NULL AND h.username = ANY(${users}::text[])`) out.set(h.username, { kind: "monthly", label: h.name, packageName: h.package_name });
    return out;
  });
  return c.json({
    routers: routers.map((r) => ({ id: r.id, name: r.name, ok: r.live.ok, reasonKey: r.live.ok ? null : r.live.reasonKey })),
    items: rows.map(({ user, ...r }) => {
      const k = known.get(user);
      return { ...r, user: k?.kind === "voucher" ? k.label : user, kind: k?.kind ?? null, name: k?.kind === "monthly" ? k.label : null, packageName: k?.packageName ?? null };
    }),
  });
});

hotspot.post("/active/kick", manage, zValidator("json", z.object({ routerId: uuid, id: z.string().regex(/^\*[0-9A-Fa-f]{1,16}$/), user: z.string().min(1).max(200) })), async (c) => {
  const u = c.get("user");
  const { sql, kek } = c.get("deps");
  const b = c.req.valid("json");
  const opts = await tenantTx(sql, u, async (tx) => {
    await needRouter(tx, u, b.routerId);
    return getRouterOpts(tx, u.tenantId, b.routerId, kek);
  }).catch((e) => {
    if (e instanceof RouterOsError) throw new CodedError(503, "hs_router_off", "The MikroTik did not answer");
    throw e;
  });
  const r = await kickHotspotUser(opts, b.user, b.id);
  if (!r.ok) throw new CodedError(503, "hs_router_off", "The MikroTik did not answer");
  await tenantTx(sql, u, async (tx) => {
    const [v] = await tx<{ code_tail: string }[]>`SELECT code_tail FROM hotspot_vouchers WHERE tenant_id = ${u.tenantId} AND code_hash = ${hotspotCodeHash(u.tenantId, b.user)}`;
    await appendActivity(tx, u.tenantId, { actorId: u.userId, action: "hotspot.active.kicked", entity: "router", entityId: b.routerId, diff: { user: v ? maskHotspotCode(v.code_tail) : b.user, removed: r.removed } });
  });
  return c.json({ removed: r.removed });
});

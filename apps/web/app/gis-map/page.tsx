"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDisplayDate, formatLastOnline, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

interface GisData {
  pops: { id: string; name: string; latitude: number; longitude: number }[];
  olts: { id: string; name: string; status: string; latitude: number; longitude: number; popName: string | null }[];
  boxes: { id: string; name: string; capacity: number; latitude: number; longitude: number; popName: string | null; areaName: string | null }[];
  clients: {
    id: string;
    code: string;
    name: string;
    phone?: string | null;
    pppoeUsername: string | null;
    isMacUser?: boolean;
    macAddress?: string | null;
    status: string;
    isOnline: boolean | null;
    lastSeenAt?: string | null;
    lastLogoutAt?: string | null;
    createdAt?: string | null;
    latitude: number;
    longitude: number;
    packageName?: string | null;
    displaySpeedMbps?: number | null;
    expiresOn?: string | null;
    duePaisa?: string | number | null;
    rxPowerDbm?: number | null;
    hierarchyPath: string;
  }[];
  unpinnedClientCount: number;
  allPops: { id: string; name: string; latitude: number | null; longitude: number | null }[];
  allBoxes: { id: string; name: string; latitude: number | null; longitude: number | null }[];
}

export default function GisMapPage() {
  const { lang } = useAppShell();
  const [data, setData] = useState<GisData | null>(null);
  const [filterStatus, setFilterStatus] = useState<string>("all");
  const [layer, setLayer] = useState<"street" | "satellite" | "fallback">("street");
  const [pickTarget, setPickTarget] = useState<{ kind: "pop" | "box"; id: string } | null>(null);
  const [pickedMsg, setPickedMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const mapElRef = useRef<HTMLDivElement | null>(null);
  const mapObjRef = useRef<any>(null);

  const load = useCallback(() => {
    setErr(null);
    api<GisData>("/v1/merchant/gis/nodes").then(setData).catch((e: unknown) => setErr(errText(lang, e)));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!mapElRef.current || !data) return;
    let cancelled = false;
    (async () => {
      const L = (await import("leaflet")).default;
      (globalThis as unknown as { L: typeof L }).L = L;
      await import("leaflet.markercluster");
      // Bundled CSS (no external CDN requests)
      await Promise.all([
        import("leaflet/dist/leaflet.css"),
        import("leaflet.markercluster/dist/MarkerCluster.css"),
        import("leaflet.markercluster/dist/MarkerCluster.Default.css"),
      ]).catch(() => {});

      if (cancelled || !mapElRef.current) return;
      if (mapObjRef.current) {
        mapObjRef.current.remove();
        mapObjRef.current = null;
      }

      L.Icon.Default.mergeOptions({
        iconUrl: "/vendor/leaflet/marker-icon.png",
        iconRetinaUrl: "/vendor/leaflet/marker-icon-2x.png",
        shadowUrl: "/vendor/leaflet/marker-shadow.png",
      });

      const firstClient = data.clients[0];
      const firstPop = data.pops[0];
      const center: [number, number] = firstClient
        ? [firstClient.latitude, firstClient.longitude]
        : firstPop
          ? [firstPop.latitude, firstPop.longitude]
          : [24.3745, 88.6042];

      const map = L.map(mapElRef.current, { center, zoom: 13, maxZoom: 19 });
      mapObjRef.current = map;

      // Compliant tile sources (§5): NO tile.openstreetmap.org hotlink, NO CARTO watermark
      const tileUrl =
        layer === "satellite"
          ? "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
          : layer === "fallback"
            ? "https://tile.openstreetmap.de/{z}/{x}/{y}.png"
            : "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}";
      L.tileLayer(tileUrl, {
        maxNativeZoom: layer === "street" ? 17 : 19,
        maxZoom: 19,
        attribution: layer === "fallback" ? "© OpenStreetMap contributors" : "Esri",
      }).addTo(map);

      // Zero fiber route lines (§5 confirmed: no route lines, text hierarchy path in popup only)
      const cluster = (L as any).markerClusterGroup ? (L as any).markerClusterGroup() : L.layerGroup();

      for (const p of data.pops) {
        L.circleMarker([p.latitude, p.longitude], { radius: 9, color: "#0f9d58", fillColor: "#0f9d58", fillOpacity: 0.9 })
          .bindPopup(`<strong>POP: ${p.name}</strong>`)
          .addTo(map);
      }
      for (const o of data.olts) {
        const col = o.status === "online" ? "#16a34a" : o.status === "failed" ? "#dc2626" : "#6b7280";
        L.circleMarker([o.latitude, o.longitude], { radius: 8, color: col, fillColor: col, fillOpacity: 0.85 })
          .bindPopup(`<strong>OLT: ${o.name}</strong><br/>POP: ${o.popName ?? "—"}<br/>Status: ${formatStatusLabel(o.status, lang)}`)
          .addTo(map);
      }
      for (const b of data.boxes) {
        L.circleMarker([b.latitude, b.longitude], { radius: 6, color: "#d97706", fillColor: "#f59e0b", fillOpacity: 0.85 })
          .bindPopup(`<strong>Box: ${b.name}</strong><br/>${[b.popName, b.areaName].filter(Boolean).join(" > ")}`)
          .addTo(map);
      }

      const filteredClients = data.clients.filter((cl) => {
        if (filterStatus === "online") return cl.isOnline;
        if (filterStatus === "offline") return cl.isOnline === false && cl.status !== "expired";
        if (filterStatus === "expired") return cl.status === "expired";
        return true;
      });
      for (const cl of filteredClients) {
        const col = cl.status === "expired" || cl.status === "blocked" ? "#dc2626" : cl.isOnline ? "#16a34a" : cl.isOnline === null ? "#64748b" : "#d97706";
        const m = L.circleMarker([cl.latitude, cl.longitude], { radius: 6, color: col, fillColor: col, fillOpacity: 0.9 });
        const statusText = cl.status === "expired"
          ? formatStatusLabel("expired", lang)
          : cl.status === "blocked"
            ? formatStatusLabel("blocked", lang)
            : cl.isOnline === null ? t(lang, "noLiveDataMsg") : formatStatusLabel(cl.isOnline ? "online" : "offline", lang);
        const rxStr = cl.rxPowerDbm != null ? `${formatNum(Number(cl.rxPowerDbm).toFixed(1), lang)} dBm` : "—";
        const dueStr = formatMoney(Number(cl.duePaisa ?? 0), lang);
        const pkgStr = cl.packageName
          ? `${cl.packageName}${cl.displaySpeedMbps ? ` (${formatNum(cl.displaySpeedMbps, lang)} Mbps)` : ""}`
          : "—";
        const telHtml = cl.phone
          ? `<a href="tel:${cl.phone}">${formatNum(cl.phone, lang)}</a>`
          : "—";
        const lo = formatLastOnline(
          {
            isOnline: cl.isOnline,
            lastSeenAt: cl.lastSeenAt ?? null,
            lastLogoutAt: cl.lastLogoutAt ?? null,
            createdAt: cl.createdAt ?? null,
          },
          lang,
        );
        const identityHtml = cl.isMacUser
          ? `<div>MAC: <code>${cl.macAddress || "—"}</code></div>`
          : `<div>PPPoE: <code>${cl.pppoeUsername || "—"}</code></div>`;
        m.bindPopup(
          `<div style="min-width:210px;line-height:1.45;font-size:12.5px">` +
            `<div><strong>${cl.name}</strong> <span style="opacity:.7">(${cl.code})</span></div>` +
            `<div style="margin:3px 0;display:flex;align-items:center;gap:6px;flex-wrap:wrap">` +
              `<span style="display:inline-block;padding:1px 7px;border-radius:999px;background:${col};color:#fff;font-size:11px;font-weight:600">${statusText}</span>` +
              `<span style="font-size:11px;color:#555">${lo.primary}${lo.secondary ? ` (${lo.secondary})` : ""}</span>` +
            `</div>` +
            identityHtml +
            `<div>${t(lang, "packageLabel")}: <strong>${pkgStr}</strong></div>` +
            `<div>${t(lang, "expireDate")}: ${formatDisplayDate(cl.expiresOn ?? null, lang)}</div>` +
            `<div>${t(lang, "dueCard")}: <strong>${dueStr}</strong></div>` +
            `<div>ONU RX: <strong>${rxStr}</strong></div>` +
            `<div>${t(lang, "phone")}: ${telHtml}</div>` +
            `<div style="color:#555;margin-top:3px">${cl.hierarchyPath || "—"}</div>` +
            `<div style="margin-top:6px"><a class="sc-btn primary" style="display:inline-block;padding:4px 10px;font-size:11.5px;text-decoration:none" href="/clients/profile/?id=${cl.id}">${t(lang, "viewProfileBtn")}</a></div>` +
          `</div>`,
        );
        cluster.addLayer(m);
      }
      map.addLayer(cluster);

      map.on("click", async (ev: { latlng: { lat: number; lng: number } }) => {
        if (!pickTarget) return;
        await api("/v1/merchant/gis/node-coords", {
          method: "PATCH",
          json: {
            kind: pickTarget.kind,
            id: pickTarget.id,
            latitude: Number(ev.latlng.lat.toFixed(6)),
            longitude: Number(ev.latlng.lng.toFixed(6)),
          },
        });
        setPickedMsg(`${pickTarget.kind.toUpperCase()} ✓ (${ev.latlng.lat.toFixed(5)}, ${ev.latlng.lng.toFixed(5)})`);
        setPickTarget(null);
        load();
      });
    })();
    return () => {
      cancelled = true;
      if (mapObjRef.current) {
        mapObjRef.current.remove();
        mapObjRef.current = null;
      }
    };
  }, [data, filterStatus, layer, lang, pickTarget, load]);

  return (
    <Shell>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "gisMapNav")}</h2>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}>
            <option value="all">{t(lang, "allStatus")}</option>
            <option value="online">{formatStatusLabel("online", lang)}</option>
            <option value="offline">{formatStatusLabel("offline", lang)}</option>
            <option value="expired">{formatStatusLabel("expired", lang)}</option>
          </select>
          <select value={layer} onChange={(e) => setLayer(e.target.value as typeof layer)}>
            <option value="street">{t(lang, "esriStreetLayerLabel")}</option>
            <option value="satellite">{t(lang, "esriSatLayerLabel")}</option>
            <option value="fallback">{t(lang, "osmFallbackLayerLabel")}</option>
          </select>
        </div>
      </div>

      {data && (
        <div className="stats" style={{ marginBottom: 12 }}>
          <div className="stat"><div className="label">POP</div><div className="num">{formatNum(data.pops.length, lang)}</div></div>
          <div className="stat"><div className="label">OLT</div><div className="num">{formatNum(data.olts.length, lang)}</div></div>
          <div className="stat"><div className="label">{t(lang, "lg_box")}</div><div className="num">{formatNum(data.boxes.length, lang)}</div></div>
          <div className="stat"><div className="label">{t(lang, "clients")}</div><div className="num">{formatNum(data.clients.length, lang)}</div></div>
          <div className="stat"><div className="label">{t(lang, "unpinnedNoticeLabel")}</div><div className="num">{formatNum(data.unpinnedClientCount, lang)}</div></div>
        </div>
      )}

      {data && data.unpinnedClientCount > 0 && (
        <div className="banner" style={{ marginBottom: 12 }}>
          {t(lang, "unpinnedNoticeLabel")}: <strong>{formatNum(data.unpinnedClientCount, lang)}</strong>
        </div>
      )}

      {data && (
        <div className="toolbar" style={{ marginBottom: 10, flexWrap: "wrap", gap: 8 }}>
          <select
            value={pickTarget ? `${pickTarget.kind}:${pickTarget.id}` : ""}
            onChange={(e) => {
              const v = e.target.value;
              if (!v) { setPickTarget(null); return; }
              const [kind, id] = v.split(":");
              if ((kind === "pop" || kind === "box") && id) setPickTarget({ kind, id });
            }}
          >
            <option value="">{t(lang, "mapClickPlaceOpt")}</option>
            {data.allPops.map((p) => <option key={`pop:${p.id}`} value={`pop:${p.id}`}>POP: {p.name}</option>)}
            {data.allBoxes.map((b) => <option key={`box:${b.id}`} value={`box:${b.id}`}>{t(lang, "lg_box")}: {b.name}</option>)}
          </select>
          {pickTarget && <span className="pill amber">{t(lang, "clickMapSetCoords")}</span>}
          {pickedMsg && <span className="pill green">{pickedMsg}</span>}
        </div>
      )}

      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      <div ref={mapElRef} className="card" style={{ height: 540, width: "100%", padding: 0, overflow: "hidden" }} />
    </Shell>
  );
}

"use client";
import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatStatusLabel, toBanglaDigits } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";
import { TableBox } from "../../components/TableBox";

interface DiagramRouter {
  id: string;
  name: string;
  boardModel: string | null;
  status: string;
  oltCount: number;
  onlineOnus: number;
  offlineOnus: number;
}

interface PonPortSummary {
  ponPort: string;
  onlineCount: number;
  totalCount: number;
  capacity: number;
}

interface DiagramOlt {
  id: string;
  name: string;
  host: string;
  routerId: string | null;
  uplinkPort: string | null;
  brand: string;
  ponType: "epon" | "gpon" | "generic";
  status: string;
  ponPorts: PonPortSummary[];
  onlineOnus: number;
  totalOnus: number;
}

interface DiagramAlert {
  id: string;
  oltId: string;
  alertType: string;
  messageKey: string;
}

interface OnuTableRow {
  id: string;
  ponPort: string;
  onuIndex: number;
  macAddress: string | null;
  serialNumber: string | null;
  status: string;
  clientId: string | null;
  pppoeUsername: string | null;
}

function fmtN(n: number, lang: Lang): string {
  return lang === "bn" ? toBanglaDigits(n) : String(n);
}

export default function NetworkDiagramPage() {
  const { lang, me } = useAppShell();
  const [routers, setRouters] = useState<DiagramRouter[]>([]);
  const [olts, setOlts] = useState<DiagramOlt[]>([]);
  const [alerts, setAlerts] = useState<DiagramAlert[]>([]);
  const [selectedRouterId, setSelectedRouterId] = useState<string | null>(null);
  const [expandedOltId, setExpandedOltId] = useState<string | null>(null);
  const [selectedPon, setSelectedPon] = useState<{ oltId: string; oltName: string; ponPort: string } | null>(null);
  const [onus, setOnus] = useState<OnuTableRow[]>([]);
  const [highlightOnuId, setHighlightOnuId] = useState<string | null>(null);

  // Separate Search Inputs (PPPoE username + OLT name)
  const [pppoeQ, setPppoeQ] = useState("");
  const [oltQ, setOltQ] = useState("");
  const [searchNotice, setSearchNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  // Canvas Zoom & Pan
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  // Edit Connections modal
  const [connOpen, setConnOpen] = useState(false);
  const [connLinks, setConnLinks] = useState<Record<string, string>>({});

  const loadDiagram = useCallback(() => {
    api<{ routers: DiagramRouter[]; olts: DiagramOlt[]; alerts: DiagramAlert[] }>("/v1/merchant/network-diagram")
      .then((res) => {
        setRouters(res.routers);
        setOlts(res.olts);
        setAlerts(res.alerts);
        if (!selectedRouterId && res.routers[0]) {
          setSelectedRouterId(res.routers[0].id);
        }
      })
      .catch(() => {});
  }, [selectedRouterId]);

  useEffect(() => {
    loadDiagram();
  }, [loadDiagram]);

  const openPonTable = useCallback((oltId: string, oltName: string, ponPort: string) => {
    setSelectedPon({ oltId, oltName, ponPort });
    api<{ items: OnuTableRow[] }>(`/v1/merchant/olts/${oltId}/onus?q=${encodeURIComponent(ponPort)}`)
      .then((r) => setOnus(r.items.filter((x) => x.ponPort === ponPort)))
      .catch(() => setOnus([]));
  }, []);

  const runSearchQuery = async (rawQuery: string) => {
    const q = rawQuery.trim();
    if (!q) return;
    setSearchNotice(null);
    setHighlightOnuId(null);
    try {
      const hit = await api<
        | { kind: "not_found" }
        | { kind: "olt"; oltId: string; routerId: string | null; name: string }
        | { kind: "pppoe"; onuId: string; oltId: string; routerId: string | null; ponPort: string; status: string; pppoeUsername: string }
      >(`/v1/merchant/network-diagram/search?q=${encodeURIComponent(q)}`);

      if (hit.kind === "not_found") {
        setSearchNotice({ type: "err", text: t(lang, "diagramNotFoundMsg") });
        return;
      }
      if (hit.routerId) setSelectedRouterId(hit.routerId);
      setExpandedOltId(hit.oltId);
      if (hit.kind === "olt") {
        setSearchNotice({ type: "ok", text: `OLT: ${hit.name}` });
      } else {
        setHighlightOnuId(hit.onuId);
        const oltName = olts.find((o) => o.id === hit.oltId)?.name ?? "OLT";
        openPonTable(hit.oltId, oltName, hit.ponPort);
        setSearchNotice({
          type: "ok",
          text: `${t(lang, "diagramFoundPppoeMsg")}: ${hit.pppoeUsername} (${formatStatusLabel(hit.status === "online" || hit.status === "unknown" ? hit.status : "offline", lang)})`,
        });
      }
    } catch {
      setSearchNotice({ type: "err", text: t(lang, "diagramNotFoundMsg") });
    }
  };

  const activeRouter = routers.find((r) => r.id === selectedRouterId) ?? null;
  const visibleOlts = selectedRouterId ? olts.filter((o) => o.routerId === selectedRouterId) : olts;
  const activeOlt = visibleOlts.find((o) => o.id === expandedOltId) ?? visibleOlts[0] ?? null;
  const ponPorts = activeOlt?.ponPorts ?? [];
  const canEdit = Boolean(me?.role === "merchant" || me?.permissions.includes("olt.manage"));

  // Left-to-right horizontal geometry (MikroTik -> OLT -> PON)
  const routerBox = { x: 28, w: 205, h: 86 };
  const oltBox = { x: 305, w: 215, h: 88, pitch: 108 };
  const ponBox = { x: 595, w: 200, h: 76, pitch: 94 };

  const oltCount = visibleOlts.length;
  const ponCount = ponPorts.length;
  const innerH = Math.max(300, Math.max(oltCount * oltBox.pitch, ponCount * ponBox.pitch) + 56);
  const innerW = 830;

  const routerTop = (innerH - routerBox.h) / 2;
  const oltStartTop = Math.max(24, (innerH - oltCount * oltBox.pitch + (oltBox.pitch - oltBox.h)) / 2);
  const ponStartTop = Math.max(24, (innerH - ponCount * ponBox.pitch + (ponBox.pitch - ponBox.h)) / 2);

  const activeOltIdx = activeOlt ? visibleOlts.findIndex((o) => o.id === activeOlt.id) : -1;
  const activeOltY = activeOltIdx >= 0 ? oltStartTop + activeOltIdx * oltBox.pitch + oltBox.h / 2 : innerH / 2;

  return (
    <Shell>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "networkDiagramTitle")}</h2>
      </div>

      {/* MikroTik Overview Cards */}
      <div style={{ display: "flex", gap: 10, overflowX: "auto", paddingBottom: 8, marginBottom: 12 }}>
        <div
          className="stat clickable"
          style={{ minWidth: 140, border: selectedRouterId === null ? "2px solid var(--green-600)" : undefined }}
          onClick={() => { setSelectedRouterId(null); setExpandedOltId(null); setPan({ x: 0, y: 0 }); }}
        >
          <div className="k">{t(lang, "allRoutersTab")}</div>
          <div className="v">{fmtN(routers.length, lang)}</div>
        </div>
        {routers.map((r) => {
          const isOnline = r.status === "online" || r.status === "connected";
          const active = selectedRouterId === r.id;
          return (
            <div
              key={r.id}
              className="stat clickable"
              style={{
                minWidth: 220,
                border: active ? "2px solid var(--green-600)" : undefined,
                opacity: isOnline ? 1 : 0.65,
              }}
              onClick={() => { setSelectedRouterId(r.id); setExpandedOltId(null); setPan({ x: 0, y: 0 }); }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ width: 9, height: 9, borderRadius: "50%", background: isOnline ? "var(--ok)" : "var(--red)", display: "inline-block" }} />
                <strong>{r.name}</strong>
              </div>
              <div style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 4 }}>
                {r.boardModel ?? "MikroTik"} · {fmtN(r.oltCount, lang)} {t(lang, "oltsCountLabel")} ·{" "}
                {fmtN(r.onlineOnus, lang)}/{fmtN(r.onlineOnus + r.offlineOnus, lang)} {t(lang, "onuOnlineCard")}
              </div>
            </div>
          );
        })}
      </div>

      {/* Two Separate Search Bars: PPPoE Username (left) & OLT Name (right) */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 10, marginBottom: 12 }}>
        <form
          onSubmit={(e: FormEvent) => { e.preventDefault(); runSearchQuery(pppoeQ); }}
          style={{ display: "flex", gap: 8 }}
        >
          <input type="search"
            style={{ flex: 1, padding: "8px 12px", borderRadius: 10, border: "1px solid var(--line)", background: "var(--surface)", color: "var(--ink)" }}
            placeholder={t(lang, "diagramPppoePlaceholder")}
            value={pppoeQ}
            onChange={(e) => setPppoeQ(e.target.value)}
          />
          <button type="submit" className="sc-btn primary">{t(lang, "searchBtn")}</button>
        </form>
        <form
          onSubmit={(e: FormEvent) => { e.preventDefault(); runSearchQuery(oltQ); }}
          style={{ display: "flex", gap: 8 }}
        >
          <input type="search"
            style={{ flex: 1, padding: "8px 12px", borderRadius: 10, border: "1px solid var(--line)", background: "var(--surface)", color: "var(--ink)" }}
            placeholder={t(lang, "diagramOltPlaceholder")}
            value={oltQ}
            onChange={(e) => setOltQ(e.target.value)}
          />
          <button type="submit" className="sc-btn">{t(lang, "searchBtn")}</button>
        </form>
      </div>

      {searchNotice && (
        <div className={searchNotice.type === "ok" ? "notice" : "error"} style={{ marginBottom: 12 }}>
          {searchNotice.text}
        </div>
      )}

      {/* Theme-Aware Dotted Canvas (Light by default, Dark in data-theme="dark") */}
      <div
        style={{
          position: "relative",
          minHeight: 380,
          borderRadius: 14,
          border: "1px solid var(--line)",
          backgroundColor: "var(--surface)",
          backgroundImage: "radial-gradient(var(--line) 1.3px, transparent 1.3px)",
          backgroundSize: "18px 18px",
          overflow: "hidden",
          cursor: dragging ? "grabbing" : "grab",
          userSelect: "none",
        }}
        onMouseDown={(e) => setDragging({ startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y })}
        onMouseMove={(e) => {
          if (!dragging) return;
          setPan({ x: dragging.origX + (e.clientX - dragging.startX), y: dragging.origY + (e.clientY - dragging.startY) });
        }}
        onMouseUp={() => setDragging(null)}
        onMouseLeave={() => setDragging(null)}
      >
        {/* Top Overlay: Alert Badges + Canvas Controls (− / + / Fit / Edit Connections) */}
        <div
          style={{
            position: "absolute",
            top: 12,
            left: 12,
            right: 12,
            zIndex: 5,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: 8,
            pointerEvents: "none",
          }}
        >
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", pointerEvents: "auto" }}>
            {alerts.map((a) => (
              <span key={a.id} className="pill red">
                {a.alertType === "fiber_cut" ? t(lang, "fiberCutAlertBadge") : t(lang, "popPowerAlertBadge")}
              </span>
            ))}
          </div>
          <div
            style={{ display: "flex", gap: 6, pointerEvents: "auto" }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {canEdit && activeRouter && visibleOlts.length > 0 && (
              <button
                type="button"
                className="sc-btn"
                onClick={() => {
                  const map: Record<string, string> = {};
                  for (const o of visibleOlts) map[o.id] = o.uplinkPort ?? "";
                  setConnLinks(map);
                  setConnOpen(true);
                }}
              >
                {t(lang, "editConnectionsBtn")}
              </button>
            )}
            <button type="button" className="sc-btn" style={{ minWidth: 34, padding: "4px 10px" }} onClick={() => setZoom((z) => Math.max(0.55, +(z - 0.15).toFixed(2)))}>
              {t(lang, "zoomOutBtn")}
            </button>
            <button type="button" className="sc-btn" style={{ minWidth: 34, padding: "4px 10px" }} onClick={() => setZoom((z) => Math.min(1.6, +(z + 0.15).toFixed(2)))}>
              {t(lang, "zoomInBtn")}
            </button>
            <button type="button" className="sc-btn" style={{ padding: "4px 10px" }} onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }}>
              {t(lang, "fitBtn")}
            </button>
          </div>
        </div>

        {/* Left-to-Right Horizontal Topology Stage */}
        <div
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "top left",
            padding: "46px 16px 24px",
            minWidth: innerW,
            minHeight: innerH,
          }}
        >
          <div style={{ position: "relative", width: innerW, height: innerH, margin: "0 auto" }}>
            {/* Horizontal SVG Bezier Curves */}
            <svg width={innerW} height={innerH} style={{ position: "absolute", inset: 0, pointerEvents: "none", overflow: "visible" }}>
              {/* MikroTik -> OLT curves */}
              {visibleOlts.map((o, i) => {
                const startX = routerBox.x + routerBox.w;
                const startY = routerTop + routerBox.h / 2;
                const endX = oltBox.x;
                const endY = oltStartTop + i * oltBox.pitch + oltBox.h / 2;
                const cx = (startX + endX) / 2;
                const up = o.status === "online";
                return (
                  <path
                    key={`m-o-${o.id}`}
                    d={`M ${startX} ${startY} C ${cx} ${startY}, ${cx} ${endY}, ${endX} ${endY}`}
                    fill="none"
                    stroke={up ? "var(--green-600)" : "var(--red)"}
                    strokeWidth="2"
                    strokeDasharray={up ? undefined : "5 4"}
                  />
                );
              })}
              {/* Expanded OLT -> PON curves */}
              {activeOlt && ponPorts.map((p, j) => {
                const startX = oltBox.x + oltBox.w;
                const startY = activeOltY;
                const endX = ponBox.x;
                const endY = ponStartTop + j * ponBox.pitch + ponBox.h / 2;
                const cx = (startX + endX) / 2;
                const up = activeOlt.status === "online" && p.onlineCount > 0;
                return (
                  <path
                    key={`o-p-${p.ponPort}`}
                    d={`M ${startX} ${startY} C ${cx} ${startY}, ${cx} ${endY}, ${endX} ${endY}`}
                    fill="none"
                    stroke={up ? "var(--green-600)" : "var(--line-strong)"}
                    strokeWidth="2"
                    strokeDasharray={up ? undefined : "5 4"}
                  />
                );
              })}
            </svg>

            {/* Column 1: MikroTik Hub Node */}
            <div
              onMouseDown={(e) => e.stopPropagation()}
              style={{
                position: "absolute",
                left: routerBox.x,
                top: routerTop,
                width: routerBox.w,
                minHeight: routerBox.h,
                padding: "12px 14px",
                borderRadius: 12,
                background: "var(--green-50)",
                border: `2px solid ${!activeRouter || activeRouter.status === "online" || activeRouter.status === "connected" ? "var(--green-600)" : "var(--red)"}`,
                boxShadow: "var(--shadow)",
                color: "var(--ink)",
              }}
            >
              <div style={{ fontSize: 10.5, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--muted)", fontWeight: 700 }}>
                MIKROTIK
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 3 }}>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    background: !activeRouter || activeRouter.status === "online" || activeRouter.status === "connected" ? "var(--ok)" : "var(--red)",
                    display: "inline-block",
                    flexShrink: 0,
                  }}
                />
                <strong style={{ fontSize: 14.5 }}>{activeRouter ? activeRouter.name : t(lang, "allRoutersTab")}</strong>
              </div>
              <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 4 }}>
                {activeRouter
                  ? `${activeRouter.boardModel ?? "MikroTik"} · ${fmtN(activeRouter.oltCount, lang)} ${t(lang, "oltsCountLabel")}`
                  : `${fmtN(routers.length, lang)} MikroTik · ${fmtN(visibleOlts.length, lang)} ${t(lang, "oltsCountLabel")}`}
              </div>
            </div>

            {/* Column 2: OLT Nodes */}
            {visibleOlts.map((o, i) => {
              const oltOnline = o.status === "online";
              const routerDown = activeRouter && activeRouter.status !== "online" && activeRouter.status !== "connected";
              const dimmed = !oltOnline || routerDown;
              const isSelected = activeOlt?.id === o.id;
              return (
                <div
                  key={o.id}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => setExpandedOltId(o.id)}
                  style={{
                    position: "absolute",
                    left: oltBox.x,
                    top: oltStartTop + i * oltBox.pitch,
                    width: oltBox.w,
                    minHeight: oltBox.h,
                    padding: "12px 14px",
                    borderRadius: 12,
                    background: isSelected ? "var(--surface)" : "var(--surface)",
                    border: isSelected ? "2px solid var(--green-600)" : "1px solid var(--line)",
                    boxShadow: "var(--shadow)",
                    opacity: dimmed ? 0.55 : 1,
                    cursor: "pointer",
                    color: "var(--ink)",
                  }}
                >
                  <div style={{ fontSize: 10.5, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--muted)", fontWeight: 700 }}>
                    OLT · {o.ponType.toUpperCase()} {o.uplinkPort ? `· ${o.uplinkPort}` : ""}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 3 }}>
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: "50%",
                        background: oltOnline ? "var(--ok)" : "var(--red)",
                        display: "inline-block",
                        flexShrink: 0,
                      }}
                    />
                    <strong style={{ fontSize: 14.5 }}>{o.name}</strong>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 4 }}>
                    {o.brand} · {fmtN(o.onlineOnus, lang)}/{fmtN(o.totalOnus, lang)} {t(lang, "onuOnlineCard")}
                  </div>
                </div>
              );
            })}

            {visibleOlts.length === 0 && (
              <div style={{ position: "absolute", left: oltBox.x, top: routerTop + 26, color: "var(--muted)", fontSize: 13.5 }}>
                {t(lang, "noOltAddedYet")}
              </div>
            )}

            {/* Column 3: PON Port Nodes of Active OLT */}
            {activeOlt && ponPorts.map((p, j) => {
              const activePon = selectedPon?.oltId === activeOlt.id && selectedPon?.ponPort === p.ponPort;
              return (
                <button
                  key={p.ponPort}
                  type="button"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => openPonTable(activeOlt.id, activeOlt.name, p.ponPort)}
                  style={{
                    position: "absolute",
                    left: ponBox.x,
                    top: ponStartTop + j * ponBox.pitch,
                    width: ponBox.w,
                    minHeight: ponBox.h,
                    padding: "11px 14px",
                    borderRadius: 12,
                    background: "var(--surface)",
                    border: activePon ? "2px solid var(--green-600)" : "1px solid var(--line)",
                    boxShadow: "var(--shadow)",
                    textAlign: "left",
                    cursor: "pointer",
                    color: "var(--ink)",
                  }}
                >
                  <div style={{ fontSize: 10.5, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--muted)", fontWeight: 700 }}>
                    PON
                  </div>
                  <div style={{ fontWeight: 700, fontSize: 14, marginTop: 2 }}>PON {p.ponPort}</div>
                  <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 3 }}>
                    {fmtN(p.onlineCount, lang)}/{fmtN(p.totalCount, lang)} ({fmtN(p.capacity, lang)})
                  </div>
                </button>
              );
            })}

            {activeOlt && ponPorts.length === 0 && (
              <div style={{ position: "absolute", left: ponBox.x, top: activeOltY - 12, color: "var(--muted)", fontSize: 12.5 }}>
                {t(lang, "noPonPortsMsg")}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Subtle Canvas Instruction Line */}
      <div style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 8 }}>
        {t(lang, "diagramCanvasHint")}
      </div>

      {/* Selected PON -> 5-Column ONU Table */}
      {selectedPon && (
        <div className="card" style={{ marginTop: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
            <h3 style={{ margin: 0 }}>{selectedPon.oltName} · PON {selectedPon.ponPort}</h3>
            <button type="button" className="sc-btn" onClick={() => setSelectedPon(null)}>{t(lang, "closeBtn")}</button>
          </div>
          <TableBox>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "ponCol")}</th>
                  <th>{t(lang, "onuIdCol")}</th>
                  <th>{t(lang, "onuMacSerialCol")}</th>
                  <th>{t(lang, "runStateCol")}</th>
                  <th>PPPoE</th>
                </tr>
              </thead>
              <tbody>
                {onus.map((u) => (
                  <tr key={u.id} style={highlightOnuId === u.id ? { background: "var(--green-50)" } : undefined}>
                    <td>{u.ponPort}</td>
                    <td>{fmtN(u.onuIndex, lang)}</td>
                    <td>{u.macAddress ?? u.serialNumber ?? "—"}</td>
                    <td>
                      <span className={`pill ${u.status === "online" ? "green" : u.status === "unknown" ? "amber" : "red"}`}>
                        {formatStatusLabel(u.status === "online" || u.status === "unknown" ? u.status : "offline", lang)}
                      </span>
                    </td>
                    <td>
                      {u.clientId && u.pppoeUsername ? (
                        <Link href={`/clients/profile/?id=${u.clientId}`} style={{ fontWeight: 700, color: "var(--ink)" }}>
                          {u.pppoeUsername}
                        </Link>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
                {onus.length === 0 && (
                  <tr>
                    <td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {/* Edit Connections Modal */}
      {connOpen && activeRouter && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "editConnectionsBtn")} — {activeRouter.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setConnOpen(false)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form
              className="form"
              onSubmit={async (e) => {
                e.preventDefault();
                await api("/v1/merchant/network-diagram/connections", {
                  method: "PATCH",
                  json: {
                    routerId: activeRouter.id,
                    links: Object.entries(connLinks).map(([oltId, uplinkPort]) => ({ oltId, uplinkPort: uplinkPort || null })),
                  },
                });
                setConnOpen(false);
                loadDiagram();
              }}
            >
              {visibleOlts.map((o) => (
                <label key={o.id}>
                  {o.name} ({t(lang, "uplinkPortLabel")})
                  <input
                    value={connLinks[o.id] ?? ""}
                    placeholder="ether2 / sfp-sfpplus1"
                    onChange={(e) => setConnLinks({ ...connLinks, [o.id]: e.target.value })}
                  />
                </label>
              ))}
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
                <button type="button" className="sc-btn" onClick={() => setConnOpen(false)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}

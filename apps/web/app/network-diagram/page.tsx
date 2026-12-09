"use client";
import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatStatusLabel, toBanglaDigits } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";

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

  // Search
  const [searchQ, setSearchQ] = useState("");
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

  const runSearch = async (e?: FormEvent) => {
    e?.preventDefault();
    const q = searchQ.trim();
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
          text: `${t(lang, "diagramFoundPppoeMsg")}: ${hit.pppoeUsername} (${formatStatusLabel(hit.status === "online" ? "online" : "offline", lang)})`,
        });
      }
    } catch {
      setSearchNotice({ type: "err", text: t(lang, "diagramNotFoundMsg") });
    }
  };

  const activeRouter = routers.find((r) => r.id === selectedRouterId) ?? null;
  const visibleOlts = selectedRouterId ? olts.filter((o) => o.routerId === selectedRouterId) : olts;
  const canEdit = Boolean(me?.permissions.includes("olt.manage"));

  return (
    <Shell>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 12 }}>
        <h2>{t(lang, "networkDiagramTitle")}</h2>
        <form onSubmit={runSearch} style={{ display: "flex", gap: 8, flex: 1, maxWidth: 460 }}>
          <input
            style={{ flex: 1 }}
            placeholder={t(lang, "diagramSearchPlaceholder")}
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
          />
          <button type="submit" className="sc-btn primary">{t(lang, "searchBtn")}</button>
        </form>
      </div>

      {searchNotice && (
        <div className={searchNotice.type === "ok" ? "notice" : "error"} style={{ marginBottom: 12 }}>
          {searchNotice.text}
        </div>
      )}

      {/* MikroTik Overview Cards */}
      <div style={{ display: "flex", gap: 10, overflowX: "auto", paddingBottom: 8, marginBottom: 12 }}>
        <div
          className="stat clickable"
          style={{ minWidth: 150, border: selectedRouterId === null ? "2px solid var(--green-600)" : undefined }}
          onClick={() => setSelectedRouterId(null)}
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
                minWidth: 210,
                border: active ? "2px solid var(--green-600)" : undefined,
                opacity: isOnline ? 1 : 0.7,
              }}
              onClick={() => { setSelectedRouterId(r.id); setPan({ x: 0, y: 0 }); }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <strong>{r.name}</strong>
                <span style={{ width: 10, height: 10, borderRadius: "50%", background: isOnline ? "#16a34a" : "#dc2626", display: "inline-block" }} />
              </div>
              <div style={{ fontSize: 12, color: "var(--muted)" }}>{r.boardModel ?? "MikroTik"}</div>
              <div style={{ fontSize: 12.5, marginTop: 6 }}>
                {t(lang, "oltsCountLabel")}: <strong>{fmtN(r.oltCount, lang)}</strong> ·{" "}
                <span style={{ color: "var(--green-600)" }}>{fmtN(r.onlineOnus, lang)}</span> /{" "}
                <span style={{ color: "var(--red)" }}>{fmtN(r.offlineOnus, lang)}</span>
              </div>
            </div>
          );
        })}
      </div>

      {/* n8n-style Dark Dotted Canvas */}
      <div
        style={{
          position: "relative",
          minHeight: 420,
          borderRadius: 14,
          border: "1px solid var(--line)",
          backgroundColor: "#0c1411",
          backgroundImage: "radial-gradient(#243830 1.2px, transparent 1.2px)",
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
        {/* Alerts & Controls Overlay */}
        <div
          style={{ position: "absolute", top: 12, left: 12, right: 12, zIndex: 5, display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, pointerEvents: "none" }}
        >
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", pointerEvents: "auto" }}>
            {alerts.map((a) => (
              <span key={a.id} className="pill red">
                {a.alertType === "fiber_cut" ? t(lang, "fiberCutAlertBadge") : t(lang, "popPowerAlertBadge")}
              </span>
            ))}
          </div>
          <div style={{ display: "flex", gap: 6, pointerEvents: "auto" }}>
            {canEdit && activeRouter && visibleOlts.length > 0 && (
              <button
                type="button"
                className="sc-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  const map: Record<string, string> = {};
                  for (const o of visibleOlts) map[o.id] = o.uplinkPort ?? "";
                  setConnLinks(map);
                  setConnOpen(true);
                }}
              >
                {t(lang, "editConnectionsBtn")}
              </button>
            )}
            <button type="button" className="sc-btn" onClick={(e) => { e.stopPropagation(); setZoom((z) => Math.min(1.6, +(z + 0.15).toFixed(2))); }}>{t(lang, "zoomInBtn")}</button>
            <button type="button" className="sc-btn" onClick={(e) => { e.stopPropagation(); setZoom((z) => Math.max(0.6, +(z - 0.15).toFixed(2))); }}>{t(lang, "zoomOutBtn")}</button>
            <button type="button" className="sc-btn" onClick={(e) => { e.stopPropagation(); setZoom(1); setPan({ x: 0, y: 0 }); }}>{t(lang, "resetZoomBtn")}</button>
          </div>
        </div>

        {/* Transformed Node Tree */}
        <div
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "top center",
            padding: "64px 28px 36px",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 28,
            color: "#ecfdf5",
          }}
        >
          {/* MikroTik Hub Node */}
          {activeRouter && (
            <div
              style={{
                padding: "12px 22px",
                borderRadius: 12,
                background: "#13231d",
                border: `2px solid ${activeRouter.status === "online" || activeRouter.status === "connected" ? "#16a34a" : "#dc2626"}`,
                opacity: activeRouter.status === "online" || activeRouter.status === "connected" ? 1 : 0.5,
                textAlign: "center",
                minWidth: 220,
              }}
            >
              <div style={{ fontSize: 11, color: "#94a3b8" }}>MikroTik</div>
              <div style={{ fontWeight: 700, fontSize: 16 }}>{activeRouter.name}</div>
              <div style={{ fontSize: 12, color: "#a7f3d0" }}>
                {formatStatusLabel(activeRouter.status === "connected" ? "online" : activeRouter.status, lang)}
              </div>
            </div>
          )}

          {/* Smooth SVG Connector */}
          {activeRouter && visibleOlts.length > 0 && (
            <svg width={Math.max(320, visibleOlts.length * 240)} height="42" style={{ overflow: "visible", marginTop: -20, marginBottom: -20 }}>
              {visibleOlts.map((o, idx) => {
                const totalW = Math.max(320, visibleOlts.length * 240);
                const startX = totalW / 2;
                const endX = ((idx + 0.5) / visibleOlts.length) * totalW;
                const isUp = o.status === "online";
                return (
                  <path
                    key={o.id}
                    d={`M ${startX} 0 C ${startX} 22, ${endX} 20, ${endX} 42`}
                    fill="none"
                    stroke={isUp ? "#10b981" : "#ef4444"}
                    strokeWidth="2.2"
                    strokeDasharray={isUp ? undefined : "5 4"}
                  />
                );
              })}
            </svg>
          )}

          {/* OLT Nodes + PON Boxes */}
          <div style={{ display: "flex", gap: 22, flexWrap: "wrap", justifyContent: "center" }}>
            {visibleOlts.map((o) => {
              const oltOnline = o.status === "online";
              const routerDown = activeRouter && activeRouter.status !== "online" && activeRouter.status !== "connected";
              const dimmed = !oltOnline || routerDown;
              const isExpanded = expandedOltId === o.id || expandedOltId === null;
              return (
                <div
                  key={o.id}
                  onClick={(e) => { e.stopPropagation(); setExpandedOltId((prev) => (prev === o.id ? null : o.id)); }}
                  style={{
                    minWidth: 230,
                    maxWidth: 320,
                    padding: 14,
                    borderRadius: 12,
                    background: "#13231d",
                    border: `2px solid ${expandedOltId === o.id ? "#34d399" : oltOnline ? "#16a34a" : "#dc2626"}`,
                    opacity: dimmed ? 0.45 : 1,
                    cursor: "pointer",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <span style={{ fontSize: 11, color: "#94a3b8" }}>OLT {o.uplinkPort ? `· ${o.uplinkPort}` : ""}</span>
                    <span style={{ width: 9, height: 9, borderRadius: "50%", background: oltOnline ? "#16a34a" : "#dc2626" }} />
                  </div>
                  <div style={{ fontWeight: 700, fontSize: 15, marginTop: 2 }}>{o.name}</div>
                  <div style={{ fontSize: 12, color: "#94a3b8" }}>
                    {o.brand.toUpperCase()} · {fmtN(o.ponPorts.length, lang)} PON
                  </div>

                  {isExpanded && (
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 12 }}>
                      {o.ponPorts.map((p) => {
                        const activePon = selectedPon?.oltId === o.id && selectedPon?.ponPort === p.ponPort;
                        return (
                          <button
                            key={p.ponPort}
                            type="button"
                            onClick={(e) => { e.stopPropagation(); openPonTable(o.id, o.name, p.ponPort); }}
                            style={{
                              padding: "8px 10px",
                              borderRadius: 8,
                              border: activePon ? "2px solid #34d399" : "1px solid #2b453a",
                              background: "#0e1a15",
                              color: "#ecfdf5",
                              textAlign: "left",
                              cursor: "pointer",
                            }}
                          >
                            <div style={{ fontSize: 11.5, fontWeight: 700 }}>PON {p.ponPort}</div>
                            <div style={{ fontSize: 12, color: "#6ee7b7" }}>
                              {fmtN(p.onlineCount, lang)}/{fmtN(p.totalCount, lang)} ({fmtN(p.capacity, lang)})
                            </div>
                          </button>
                        );
                      })}
                      {o.ponPorts.length === 0 && (
                        <div style={{ gridColumn: "1 / -1", fontSize: 12, color: "#94a3b8" }}>
                          {t(lang, "noPonPortsMsg")}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {visibleOlts.length === 0 && (
              <div style={{ color: "#94a3b8", padding: 24 }}>{t(lang, "noOltAddedYet")}</div>
            )}
          </div>
        </div>
      </div>

      {/* Selected PON -> 5-Column ONU Table */}
      {selectedPon && (
        <div className="card" style={{ marginTop: 16 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
            <h3>{selectedPon.oltName} · PON {selectedPon.ponPort}</h3>
            <button type="button" className="sc-btn" onClick={() => setSelectedPon(null)}>{t(lang, "closeBtn")}</button>
          </div>
          <div className="table-wrap">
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
                      <span className={`pill ${u.status === "online" ? "green" : "red"}`}>
                        {formatStatusLabel(u.status === "online" ? "online" : "offline", lang)}
                      </span>
                    </td>
                    <td>
                      {u.clientId && u.pppoeUsername ? (
                        <Link href={`/clients/profile/?id=${u.clientId}`} style={{ fontWeight: 700, color: "var(--green-600)" }}>
                          {u.pppoeUsername}
                        </Link>
                      ) : (
                        ""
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
          </div>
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

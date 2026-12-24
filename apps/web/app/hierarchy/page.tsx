"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { CopyIdField } from "../../components/CopyIdBadge";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatMoney, formatNum } from "../../lib/format";
import { t } from "../../lib/i18n";
import { TableBox } from "../../components/TableBox";
import { MyPlaces } from "./MyPlaces";

interface BranchRow {
  id: string;
  name: string;
}

interface PopRow {
  id: string;
  branchId: string;
  branchName: string;
  name: string;
  note: string | null;
  zoneCount: number;
  clientCount: number;
  totalCollectionPaisa: number;
  totalDuePaisa: number;
}

interface ZoneRow {
  id: string;
  popId: string;
  popName: string;
  branchId: string;
  branchName: string;
  name: string;
  note: string | null;
  areaCount: number;
  clientCount: number;
  totalCollectionPaisa: number;
  totalDuePaisa: number;
}

interface AreaRow {
  id: string;
  zoneId: string | null;
  zoneName: string | null;
  popId: string;
  popName: string;
  branchId: string;
  branchName: string;
  name: string;
  note: string | null;
  clientCount: number;
  totalCollectionPaisa: number;
  totalDuePaisa: number;
}

interface OverviewResponse {
  collectionScope: "all_time";
  summary: {
    totalPops: number;
    totalZones: number;
    totalAreas: number;
    clientsMapped: number;
  };
  samplePath: {
    branchName: string;
    popName: string;
    zoneName: string | null;
    areaName: string | null;
  } | null;
  branches: BranchRow[];
  pops: PopRow[];
  zones: ZoneRow[];
  areas: AreaRow[];
}

type HierTab = "pop" | "zone" | "area";

export default function HierarchyPage() {
  const { lang, me } = useAppShell();
  if (me && ["reseller", "sub_reseller", "retailer"].includes(me.role)) {
    return <Shell><MyPlaces lang={lang} permissions={me.permissions} /></Shell>;
  }
  return me ? <AllPlaces /> : <Shell>{null}</Shell>;
}

/** Every POP, zone and area, for the merchant and its staff. */
function AllPlaces() {
  const { lang, me } = useAppShell();
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [branchFilter, setBranchFilter] = useState("");
  const [tab, setTab] = useState<HierTab>("pop");
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Add / Edit modal state
  const [modalLevel, setModalLevel] = useState<HierTab | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formName, setFormName] = useState("");
  const [formParentId, setFormParentId] = useState("");
  const [origParentId, setOrigParentId] = useState("");
  const [formNote, setFormNote] = useState("");
  const [saving, setSaving] = useState(false);

  const canManage = !me || me.role === "merchant" || me.permissions.includes("settings.manage");

  const load = useCallback(() => {
    const qs = branchFilter ? `?branchId=${encodeURIComponent(branchFilter)}` : "";
    api<OverviewResponse>(`/v1/merchant/hierarchy/overview${qs}`)
      .then((res) => {
        setData(res);
        setErr(null);
      })
      .catch((e: unknown) => setErr(errText(lang, e)));
  }, [branchFilter]);

  useEffect(() => {
    load();
  }, [load]);

  const openAdd = () => {
    setErr(null);
    setNotice(null);
    setEditingId(null);
    setFormName("");
    setFormNote("");
    setOrigParentId("");
    if (tab === "pop") {
      setFormParentId(branchFilter || data?.branches[0]?.id || "");
    } else if (tab === "zone") {
      setFormParentId(data?.pops[0]?.id || "");
    } else {
      setFormParentId(data?.zones[0]?.id || "");
    }
    setModalLevel(tab);
  };

  const openEditPop = (p: PopRow) => {
    setErr(null);
    setNotice(null);
    setModalLevel("pop");
    setEditingId(p.id);
    setFormName(p.name);
    setFormParentId(p.branchId);
    setOrigParentId(p.branchId);
    setFormNote(p.note ?? "");
  };

  const openEditZone = (z: ZoneRow) => {
    setErr(null);
    setNotice(null);
    setModalLevel("zone");
    setEditingId(z.id);
    setFormName(z.name);
    setFormParentId(z.popId);
    setOrigParentId(z.popId);
    setFormNote(z.note ?? "");
  };

  const openEditArea = (a: AreaRow) => {
    setErr(null);
    setNotice(null);
    setModalLevel("area");
    setEditingId(a.id);
    setFormName(a.name);
    setFormParentId(a.zoneId ?? "");
    setOrigParentId(a.zoneId ?? "");
    setFormNote(a.note ?? "");
  };

  const submitModal = async (e: FormEvent) => {
    e.preventDefault();
    if (!modalLevel) return;
    if (editingId && modalLevel === "zone" && origParentId && formParentId !== origParentId) {
      if (!window.confirm(t(lang, "hierConfirmMoveZone"))) return;
    }
    if (editingId && modalLevel === "area" && origParentId && formParentId !== origParentId) {
      if (!window.confirm(t(lang, "hierConfirmMoveArea"))) return;
    }

    setSaving(true);
    setErr(null);
    try {
      const note = formNote.trim() || null;
      if (modalLevel === "pop") {
        if (editingId) {
          await api(`/v1/merchant/hierarchy/pops/${editingId}`, {
            method: "PATCH",
            json: { branchId: formParentId, name: formName.trim(), note },
          });
        } else {
          await api("/v1/merchant/hierarchy/pops", {
            method: "POST",
            json: { branchId: formParentId, name: formName.trim(), note },
          });
        }
      } else if (modalLevel === "zone") {
        if (editingId) {
          await api(`/v1/merchant/hierarchy/zones/${editingId}`, {
            method: "PATCH",
            json: { popId: formParentId, name: formName.trim(), note },
          });
        } else {
          await api("/v1/merchant/hierarchy/zones", {
            method: "POST",
            json: { popId: formParentId, name: formName.trim(), note },
          });
        }
      } else {
        if (editingId) {
          await api(`/v1/merchant/hierarchy/areas/${editingId}`, {
            method: "PATCH",
            json: { zoneId: formParentId, name: formName.trim(), note },
          });
        } else {
          await api("/v1/merchant/hierarchy/areas", {
            method: "POST",
            json: { zoneId: formParentId, name: formName.trim(), note },
          });
        }
      }
      setNotice(`${formName.trim()} ✓`);
      setModalLevel(null);
      load();
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (level: HierTab, id: string, name: string) => {
    const confirmKey =
      level === "pop" ? "hierConfirmDeletePop" : level === "zone" ? "hierConfirmDeleteZone" : "hierConfirmDeleteArea";
    if (!window.confirm(`${name}: ${t(lang, confirmKey)}`)) return;
    setErr(null);
    setNotice(null);
    const path =
      level === "pop"
        ? `/v1/merchant/hierarchy/pops/${id}`
        : level === "zone"
          ? `/v1/merchant/hierarchy/zones/${id}`
          : `/v1/merchant/hierarchy/areas/${id}`;
    try {
      await api(path, { method: "DELETE" });
      setNotice(`${name} ✓`);
      load();
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const pops = data?.pops ?? [];
  const zones = data?.zones ?? [];
  const areas = data?.areas ?? [];
  const branches = data?.branches ?? [];
  const selectedAreaZone = modalLevel === "area" ? zones.find((z) => z.id === formParentId) : null;

  return (
    <Shell>
      {/* Header + Branch Filter */}
      <div className="toolbar" style={{ alignItems: "flex-start", marginBottom: 14 }}>
        <div>
          <h2 style={{ margin: 0 }}>{t(lang, "popAccountingTitle")}</h2>
          <div style={{ fontSize: 13, color: "var(--muted)", marginTop: 4 }}>{t(lang, "hierSubtitle")}</div>
        </div>
        {(me?.role === "merchant" || ["settings.manage", "zones.manage", "areas.manage"].some((p) => me?.permissions.includes(p))) && (
          <span style={{ marginLeft: "auto" }}><SectionTrash section="places" lang={lang} onRestored={load} /></span>
        )}
        {branches.length > 0 && (
          <div>
            <select
              value={branchFilter}
              onChange={(e) => setBranchFilter(e.target.value)}
              aria-label={t(lang, "hierBranchCol")}
            >
              <option value="">{t(lang, "hierAllBranches")}</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </select>
          </div>
        )}
      </div>

      {/* Part 1: 4 Summary Cards */}
      <div className="stats" style={{ marginBottom: 16 }}>
        <div className="stat clickable" onClick={() => setTab("pop")}>
          <div className="k">{t(lang, "hierTotalPops")}</div>
          <div className="v">{formatNum(data?.summary.totalPops ?? 0, lang)}</div>
          <div className="sub">{t(lang, "hierTotalPopsHint")}</div>
        </div>
        <div className="stat clickable" onClick={() => setTab("zone")}>
          <div className="k">{t(lang, "hierTotalZones")}</div>
          <div className="v">{formatNum(data?.summary.totalZones ?? 0, lang)}</div>
          <div className="sub">{t(lang, "hierTotalZonesHint")}</div>
        </div>
        <div className="stat clickable" onClick={() => setTab("area")}>
          <div className="k">{t(lang, "hierTotalAreas")}</div>
          <div className="v">{formatNum(data?.summary.totalAreas ?? 0, lang)}</div>
          <div className="sub">{t(lang, "hierTotalAreasHint")}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "hierClientsMapped")}</div>
          <div className="v" style={{ color: "var(--green-600)" }}>{formatNum(data?.summary.clientsMapped ?? 0, lang)}</div>
          <div className="sub">{t(lang, "hierClientsMappedHint")}</div>
        </div>
      </div>

      {/* Part 1.2: Real Hierarchy Strip */}
      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ fontSize: 11.5, fontWeight: 700, letterSpacing: ".06em", color: "var(--muted)", marginBottom: 10 }}>
          {t(lang, "hierExampleBannerTitle")}
        </div>
        {data?.samplePath ? (
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: "8px 14px", background: "var(--surface2)" }}>
              <div style={{ fontSize: 11, color: "var(--muted)" }}>{t(lang, "hierBranchCol")}</div>
              <div style={{ fontWeight: 700 }}>{data.samplePath.branchName}</div>
            </div>
            <span style={{ color: "var(--green-600)", fontWeight: 700 }}>→</span>
            <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: "8px 14px", background: "var(--surface2)" }}>
              <div style={{ fontSize: 11, color: "var(--muted)" }}>{t(lang, "hierTabPop")}</div>
              <div style={{ fontWeight: 700 }}>{data.samplePath.popName}</div>
            </div>
            {data.samplePath.zoneName && (
              <>
                <span style={{ color: "var(--green-600)", fontWeight: 700 }}>→</span>
                <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: "8px 14px", background: "var(--surface2)" }}>
                  <div style={{ fontSize: 11, color: "var(--muted)" }}>{t(lang, "hierTabZone")}</div>
                  <div style={{ fontWeight: 700 }}>{data.samplePath.zoneName}</div>
                </div>
              </>
            )}
            {data.samplePath.areaName && (
              <>
                <span style={{ color: "var(--green-600)", fontWeight: 700 }}>→</span>
                <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: "8px 14px", background: "var(--surface2)" }}>
                  <div style={{ fontSize: 11, color: "var(--muted)" }}>{t(lang, "hierTabArea")}</div>
                  <div style={{ fontWeight: 700 }}>{data.samplePath.areaName}</div>
                </div>
              </>
            )}
          </div>
        ) : (
          <div style={{ color: "var(--muted)", fontSize: 13 }}>{t(lang, "noData")}</div>
        )}
      </div>

      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      {notice && <div className="banner" style={{ marginBottom: 12, borderColor: "var(--green-600)" }}>{notice}</div>}

      {/* Part 1.3: Three tabs in one row + Add button */}
      <div className="card">
        <div className="toolbar" style={{ alignItems: "center", marginBottom: 14 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className={`sc-btn ${tab === "pop" ? "primary" : ""}`} onClick={() => setTab("pop")}>
              {t(lang, "hierTabPop")} <span className="pill gray" style={{ marginLeft: 6 }}>{formatNum(pops.length, lang)}</span>
            </button>
            <button type="button" className={`sc-btn ${tab === "zone" ? "primary" : ""}`} onClick={() => setTab("zone")}>
              {t(lang, "hierTabZone")} <span className="pill gray" style={{ marginLeft: 6 }}>{formatNum(zones.length, lang)}</span>
            </button>
            <button type="button" className={`sc-btn ${tab === "area" ? "primary" : ""}`} onClick={() => setTab("area")}>
              {t(lang, "hierTabArea")} <span className="pill gray" style={{ marginLeft: 6 }}>{formatNum(areas.length, lang)}</span>
            </button>
          </div>
          {canManage && (
            <button type="button" className="sc-btn primary" style={{ marginLeft: "auto" }} onClick={openAdd}>
              {tab === "pop" ? t(lang, "hierAddPopBtn") : tab === "zone" ? t(lang, "hierAddZoneBtn") : t(lang, "hierAddAreaBtn")}
            </button>
          )}
        </div>

        {/* Part 2: POP Table */}
        {tab === "pop" && (
          <TableBox>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "hierNameCol")}</th>
                  <th>{t(lang, "hierBranchCol")}</th>
                  <th>{t(lang, "hierZonesCol")}</th>
                  <th>{t(lang, "clientsCountCol")}</th>
                  <th>{t(lang, "totalCollectionCol")}</th>
                  <th>{t(lang, "dueAmountCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {pops.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <strong>{p.name}</strong>
                      {p.note && <div style={{ fontSize: 12, color: "var(--muted)" }}>{p.note}</div>}
                    </td>
                    <td>{p.branchName}</td>
                    <td>{formatNum(p.zoneCount, lang)}</td>
                    <td>{formatNum(p.clientCount, lang)}</td>
                    <td>{formatMoney(p.totalCollectionPaisa, lang)}</td>
                    <td style={{ color: p.totalDuePaisa > 0 ? "var(--red)" : "var(--green-600)", fontWeight: 700 }}>
                      {formatMoney(p.totalDuePaisa, lang)}
                    </td>
                    <td>
                      {canManage ? (
                        <div style={{ display: "flex", gap: 6 }}>
                          <button type="button" className="sc-btn" onClick={() => openEditPop(p)}>{t(lang, "editBtn")}</button>
                          <button type="button" className="sc-btn danger" onClick={() => handleDelete("pop", p.id, p.name)}>{t(lang, "deleteBtn")}</button>
                        </div>
                      ) : "—"}
                    </td>
                  </tr>
                ))}
                {pops.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noPopsFound")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        )}

        {/* Part 3: Zone Table */}
        {tab === "zone" && (
          <TableBox>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "hierNameCol")}</th>
                  <th>{t(lang, "hierUnderPopCol")}</th>
                  <th>{t(lang, "hierAreasCol")}</th>
                  <th>{t(lang, "clientsCountCol")}</th>
                  <th>{t(lang, "totalCollectionCol")}</th>
                  <th>{t(lang, "dueAmountCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {zones.map((z) => (
                  <tr key={z.id}>
                    <td>
                      <strong>{z.name}</strong>
                      {z.note && <div style={{ fontSize: 12, color: "var(--muted)" }}>{z.note}</div>}
                    </td>
                    <td>{z.popName}</td>
                    <td>{formatNum(z.areaCount, lang)}</td>
                    <td>{formatNum(z.clientCount, lang)}</td>
                    <td>{formatMoney(z.totalCollectionPaisa, lang)}</td>
                    <td style={{ color: z.totalDuePaisa > 0 ? "var(--red)" : "var(--green-600)", fontWeight: 700 }}>
                      {formatMoney(z.totalDuePaisa, lang)}
                    </td>
                    <td>
                      {canManage ? (
                        <div style={{ display: "flex", gap: 6 }}>
                          <button type="button" className="sc-btn" onClick={() => openEditZone(z)}>{t(lang, "editBtn")}</button>
                          <button type="button" className="sc-btn danger" onClick={() => handleDelete("zone", z.id, z.name)}>{t(lang, "deleteBtn")}</button>
                        </div>
                      ) : "—"}
                    </td>
                  </tr>
                ))}
                {zones.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        )}

        {/* Part 4: Area (Sub-Zone) Table */}
        {tab === "area" && (
          <TableBox>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "hierNameCol")}</th>
                  <th>{t(lang, "hierUnderZoneCol")}</th>
                  <th>{t(lang, "hierUnderPopCol")}</th>
                  <th>{t(lang, "clientsCountCol")}</th>
                  <th>{t(lang, "totalCollectionCol")}</th>
                  <th>{t(lang, "dueAmountCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {areas.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <strong>{a.name}</strong>
                      {a.note && <div style={{ fontSize: 12, color: "var(--muted)" }}>{a.note}</div>}
                    </td>
                    <td>{a.zoneName ?? "—"}</td>
                    <td>{a.popName}</td>
                    <td>{formatNum(a.clientCount, lang)}</td>
                    <td>{formatMoney(a.totalCollectionPaisa, lang)}</td>
                    <td style={{ color: a.totalDuePaisa > 0 ? "var(--red)" : "var(--green-600)", fontWeight: 700 }}>
                      {formatMoney(a.totalDuePaisa, lang)}
                    </td>
                    <td>
                      {canManage ? (
                        <div style={{ display: "flex", gap: 6 }}>
                          <button type="button" className="sc-btn" onClick={() => openEditArea(a)}>{t(lang, "editBtn")}</button>
                          <button type="button" className="sc-btn danger" onClick={() => handleDelete("area", a.id, a.name)}>{t(lang, "deleteBtn")}</button>
                        </div>
                      ) : "—"}
                    </td>
                  </tr>
                ))}
                {areas.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        )}

        <div className="notice" style={{ marginTop: 14, fontSize: 13 }}>
          {t(lang, "hierDeleteSafetyNote")}
        </div>
      </div>

      {/* Add / Edit Modal */}
      {modalLevel && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(480px, 96vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>
              {modalLevel === "pop"
                ? (editingId ? t(lang, "hierEditPopTitle") : t(lang, "hierAddPopBtn").replace(/^\+\s*/, ""))
                : modalLevel === "zone"
                  ? (editingId ? t(lang, "hierEditZoneTitle") : t(lang, "hierAddZoneBtn").replace(/^\+\s*/, ""))
                  : (editingId ? t(lang, "hierEditAreaTitle") : t(lang, "hierAddAreaBtn").replace(/^\+\s*/, ""))}
            </h3>
              <button type="button" className="sc-btn" onClick={() => setModalLevel(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            {editingId && (
              <div style={{ marginBottom: 10 }}>
                <CopyIdField idValue={editingId} lang={lang} />
              </div>
            )}
            <form className="form" onSubmit={submitModal}>
              <label>
                {modalLevel === "pop"
                  ? t(lang, "hierPopNameLabel")
                  : modalLevel === "zone"
                    ? t(lang, "hierZoneNameLabel")
                    : t(lang, "hierAreaNameLabel")}
                <input required value={formName} onChange={(e) => setFormName(e.target.value)} />
              </label>

              {modalLevel === "pop" && (
                <label>
                  {t(lang, "hierBranchCol")}
                  <select required value={formParentId} onChange={(e) => setFormParentId(e.target.value)}>
                    <option value="">{t(lang, "selectShort")}</option>
                    {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                </label>
              )}

              {modalLevel === "zone" && (
                <label>
                  {t(lang, "hierUnderPopCol")}
                  <select required value={formParentId} onChange={(e) => setFormParentId(e.target.value)}>
                    <option value="">{t(lang, "selectShort")}</option>
                    {pops.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.branchName})</option>)}
                  </select>
                </label>
              )}

              {modalLevel === "area" && (
                <>
                  <label>
                    {t(lang, "hierUnderZoneCol")}
                    <select required value={formParentId} onChange={(e) => setFormParentId(e.target.value)}>
                      <option value="">{t(lang, "selectShort")}</option>
                      {zones.map((z) => <option key={z.id} value={z.id}>{z.name} ({z.popName})</option>)}
                    </select>
                  </label>
                  <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                    {t(lang, "hierAutoPopHint")}:{" "}
                    <strong>{selectedAreaZone ? selectedAreaZone.popName : t(lang, "hierSelectZoneFirst")}</strong>
                  </div>
                </>
              )}

              <label>
                {t(lang, "hierNoteLabel")}
                <input value={formNote} onChange={(e) => setFormNote(e.target.value)} />
              </label>

              {err && <div className="error">{err}</div>}

              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 6 }}>
                <button type="button" className="sc-btn" onClick={() => setModalLevel(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary" disabled={saving || !formName.trim() || !formParentId}>
                  {saving ? t(lang, "saving") : t(lang, "save")}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}

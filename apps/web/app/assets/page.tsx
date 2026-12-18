"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

interface AssetMovement {
  id: string;
  fromLocation: string | null;
  toLocation: string | null;
  fromCustodianName: string | null;
  toCustodianName: string | null;
  approvedByName: string | null;
  note: string | null;
  movedAt: string;
}

interface AssetItem {
  id: string;
  assetTag: string;
  name: string;
  categoryName: string;
  brandModel: string | null;
  serialNumber: string | null;
  macAddress: string | null;
  purchaseDate: string | null;
  purchasePricePaisa: string;
  bookValuePaisa: number;
  warrantyEndDate: string | null;
  branchName: string | null;
  popName: string | null;
  locationLabel: string | null;
  custodianUserId: string | null;
  custodianName: string | null;
  condition: string;
  routerId: string | null;
  oltId: string | null;
  disposedAt: string | null;
}

export default function AssetsPage() {
  const { lang, me } = useAppShell();
  const canManage = !me || me.role === "merchant" || me.role === "branch_manager" || me.role === "manager" || me.permissions.includes("assets.manage");
  const [items, setItems] = useState<AssetItem[]>([]);
  const [cats, setCats] = useState<{ id: string; name: string; usefulLifeYears: number }[]>([]);
  const [emps, setEmps] = useState<{ id: string; name?: string; fullName?: string }[]>([]);
  const [exitEmpId, setExitEmpId] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [editAsset, setEditAsset] = useState<AssetItem | null>(null);
  const [maintAsset, setMaintAsset] = useState<AssetItem | null>(null);
  const [dispAsset, setDispAsset] = useState<AssetItem | null>(null);
  const [moveAsset, setMoveAsset] = useState<AssetItem | null>(null);
  const [moveToLoc, setMoveToLoc] = useState("");
  const [moveToCustId, setMoveToCustId] = useState("");
  const [moveNote, setMoveNote] = useState("");
  const [movements, setMovements] = useState<AssetMovement[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Form states
  const [tag, setTag] = useState("");
  const [name, setName] = useState("");
  const [catName, setCatName] = useState("Router");
  const [addingCat, setAddingCat] = useState(false);
  const [newCatInput, setNewCatInput] = useState("");
  const [brandModel, setBrandModel] = useState("");
  const [serial, setSerial] = useState("");
  const [purchaseDate, setPurchaseDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [priceTaka, setPriceTaka] = useState("0");
  const [custodianId, setCustodianId] = useState("");
  const [locLabel, setLocLabel] = useState("");
  const [editCond, setEditCond] = useState<"new" | "good" | "damaged" | "under_repair">("good");

  // Maint / Dispose
  const [workDone, setWorkDone] = useState("");
  const [maintCost, setMaintCost] = useState("0");
  const [maintDate, setMaintDate] = useState(new Date().toISOString().slice(0, 10));
  const [dispReason, setDispReason] = useState("");
  const [dispSale, setDispSale] = useState("0");

  const load = useCallback(() => {
    const qs = exitEmpId ? `?custodianId=${exitEmpId}` : "";
    api<{ items: AssetItem[] }>(`/v1/merchant/assets${qs}`).then((r) => setItems(r.items)).catch(() => {});
  }, [exitEmpId]);

  useEffect(() => {
    load();
    api<{ items: typeof cats }>("/v1/merchant/assets/categories").then((r) => {
      setCats(r.items);
      if (r.items.length > 0) {
        setCatName((prev) => (r.items.some((c) => c.name === prev) ? prev : r.items[0]!.name));
      }
    }).catch(() => {});
    api<{ items: typeof emps }>("/v1/merchant/employees").then((r) => setEmps(r.items)).catch(() => {});
  }, [load]);

  async function handleAddInlineCategory() {
    const trimmed = newCatInput.trim();
    if (!trimmed) return;
    setErr(null);
    try {
      const created = await api<{ id: string; name: string; usefulLifeYears: number }>("/v1/merchant/assets/categories", {
        method: "POST",
        json: { name: trimmed, usefulLifeYears: 5 },
      });
      setCats((prev) => (prev.some((c) => c.id === created.id) ? prev : [...prev, created].sort((a, b) => a.name.localeCompare(b.name))));
      setCatName(created.name);
      setNewCatInput("");
      setAddingCat(false);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  async function saveAsset(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    const cat = cats.find((c) => c.name === catName);
    try {
      await api("/v1/merchant/assets", {
        method: "POST",
        json: {
          assetTag: tag,
          name,
          categoryName: catName,
          brandModel: brandModel || undefined,
          serialNumber: serial || undefined,
          purchaseDate: purchaseDate || undefined,
          purchasePriceTaka: Number(priceTaka || 0),
          usefulLifeYears: cat?.usefulLifeYears ?? 5,
          locationLabel: locLabel || undefined,
          custodianUserId: custodianId || null,
        },
      });
      setTag(""); setName(""); setBrandModel(""); setSerial(""); setPriceTaka("0"); setLocLabel("");
      setAddOpen(false);
      setNotice(t(lang, "savedMsg"));
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  function openEditModal(a: AssetItem) {
    setEditAsset(a);
    setTag(a.assetTag);
    setName(a.name);
    setCatName(a.categoryName);
    setBrandModel(a.brandModel ?? "");
    setSerial(a.serialNumber ?? "");
    setPurchaseDate(a.purchaseDate ?? new Date().toISOString().slice(0, 10));
    setPriceTaka(String(Math.round(Number(a.purchasePricePaisa ?? 0) / 100)));
    setLocLabel(a.locationLabel ?? "");
    setCustodianId(a.custodianUserId ?? "");
    setEditCond((["new", "good", "damaged", "under_repair"].includes(a.condition) ? a.condition : "good") as typeof editCond);
  }

  async function saveEditAsset(e: FormEvent) {
    e.preventDefault();
    if (!editAsset) return;
    setErr(null);
    try {
      await api(`/v1/merchant/assets/${editAsset.id}`, {
        method: "PATCH",
        json: {
          assetTag: tag,
          name,
          categoryName: catName,
          brandModel: brandModel || null,
          serialNumber: serial || null,
          purchaseDate: purchaseDate || undefined,
          purchasePriceTaka: Number(priceTaka || 0),
          locationLabel: locLabel || null,
          custodianUserId: custodianId || null,
          condition: editCond,
        },
      });
      setEditAsset(null);
      setNotice(t(lang, "assetUpdatedMsg"));
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  async function deleteAsset(a: AssetItem) {
    if (!window.confirm(`${t(lang, "assetDeleteConfirmMsg")} ${a.name} (${a.assetTag})?`)) return;
    setErr(null);
    try {
      await api(`/v1/merchant/assets/${a.id}`, { method: "DELETE" });
      setNotice(`${a.name}: ${t(lang, "deletedMsg")}`);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  const activeItems = items.filter((x) => x.condition !== "disposed");
  const totalPurchase = activeItems.reduce((s, x) => s + Number(x.purchasePricePaisa ?? 0), 0);
  const totalBook = activeItems.reduce((s, x) => s + Number(x.bookValuePaisa ?? 0), 0);

  const openMoveModal = (a: AssetItem) => {
    setMoveAsset(a);
    setMoveToLoc(a.locationLabel ?? "");
    setMoveToCustId(a.custodianUserId ?? "");
    setMoveNote("");
    setMovements([]);
    api<{ items: AssetMovement[] }>(`/v1/merchant/assets/${a.id}/movements`)
      .then((r) => setMovements(r.items ?? []))
      .catch(() => {});
  };

  return (
    <Shell>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "assetsNav")}</h2>
        <div style={{ display: "flex", gap: 8 }}>
          <select value={exitEmpId} onChange={(e) => setExitEmpId(e.target.value)}>
            <option value="">{t(lang, "assetAllCustodiansOpt")}</option>
            {emps.map((em) => <option key={em.id} value={em.id}>{em.fullName ?? em.name ?? em.id}</option>)}
          </select>
          {canManage && <button type="button" className="sc-btn primary" onClick={() => setAddOpen(true)}>{t(lang, "assetAddBtn")}</button>}
        </div>
      </div>

      {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}
      {err && <div className="banner danger" style={{ marginBottom: 12 }}>{err}</div>}

      <div className="stats" style={{ marginBottom: 14 }}>
        <div className="stat"><div className="label">{t(lang, "assetTotalCountLabel")}</div><div className="num">{formatNum(activeItems.length, lang)}</div></div>
        <div className="stat"><div className="label">{t(lang, "assetPurchaseValueLabel")}</div><div className="num">{formatMoney(totalPurchase, lang)}</div></div>
        <div className="stat"><div className="label">{t(lang, "bookValueCol")}</div><div className="num">{formatMoney(totalBook, lang)}</div></div>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t(lang, "assetTagCol")}</th>
              <th>{t(lang, "nameCol")}</th>
              <th>{t(lang, "assetCategoryCol")}</th>
              <th>{t(lang, "assetLocationCol")}</th>
              <th>{t(lang, "invCustodianLabel")}</th>
              <th>{t(lang, "assetPurchaseCol")}</th>
              <th>{t(lang, "bookValueCol")}</th>
              <th>{t(lang, "assetConditionCol")}</th>
              <th>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((a) => (
              <tr key={a.id}>
                <td><code>{a.assetTag}</code></td>
                <td>
                  <strong>{a.name}</strong>
                  {a.serialNumber && <div style={{ fontSize: 11.5, color: "var(--muted)" }}>SN: {a.serialNumber}</div>}
                </td>
                <td>{a.categoryName}</td>
                <td>{[a.branchName, a.popName, a.locationLabel].filter(Boolean).join(" / ") || "—"}</td>
                <td>{a.custodianName ?? "—"}</td>
                <td>{formatMoney(a.purchasePricePaisa, lang)}</td>
                <td><strong>{formatMoney(a.bookValuePaisa, lang)}</strong></td>
                <td>
                  <span className={`pill ${a.condition === "disposed" ? "red" : a.condition === "damaged" || a.condition === "under_repair" ? "amber" : "green"}`}>
                    {formatStatusLabel(a.condition, lang)}
                  </span>
                </td>
                <td>
                  {canManage && a.condition !== "disposed" ? (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button type="button" className="sc-btn" onClick={() => openEditModal(a)}>{t(lang, "assetEditBtn")}</button>
                      <button type="button" className="sc-btn" onClick={() => openMoveModal(a)}>{t(lang, "assetMoveBtn")}</button>
                      <button type="button" className="sc-btn" onClick={() => setMaintAsset(a)}>{t(lang, "assetMaintenanceBtn")}</button>
                      <button type="button" className="sc-btn danger" onClick={() => setDispAsset(a)}>{t(lang, "assetDisposalBtn")}</button>
                      <button type="button" className="sc-btn danger" onClick={() => void deleteAsset(a)}>{t(lang, "assetDeleteBtn")}</button>
                    </div>
                  ) : a.condition === "disposed" ? (
                    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      <span style={{ fontSize: 11.5, color: "var(--muted)" }}>{formatDisplayDate(a.disposedAt, lang)}</span>
                      {canManage && <button type="button" className="sc-btn danger" onClick={() => void deleteAsset(a)}>{t(lang, "assetDeleteBtn")}</button>}
                    </div>
                  ) : "—"}
                </td>
              </tr>
            ))}
            {items.length === 0 && <tr><td colSpan={9} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
          </tbody>
        </table>
      </div>

      {addOpen && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "assetAddBtn")}</h3>
              <button type="button" className="sc-btn" onClick={() => setAddOpen(false)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={saveAsset}>
              <div className="wiz-grid">
                <label>{t(lang, "assetTagCol")} *<input required value={tag} onChange={(e) => setTag(e.target.value)} placeholder="AST-001" /></label>
                <label>{t(lang, "nameCol")} *<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
              </div>
              <div className="wiz-grid">
                <label>{t(lang, "assetCategoryCol")}
                  <select
                    value={addingCat ? "__add__" : catName}
                    onChange={(e) => {
                      if (e.target.value === "__add__") {
                        setAddingCat(true);
                      } else {
                        setAddingCat(false);
                        setCatName(e.target.value);
                      }
                    }}
                  >
                    {cats.map((c) => <option key={c.id} value={c.name}>{c.name} ({formatNum(c.usefulLifeYears, lang)}y)</option>)}
                    <option value="__add__">{t(lang, "addCategoryOption")}</option>
                  </select>
                  {addingCat && (
                    <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                      <input
                        placeholder={t(lang, "nameCol")}
                        value={newCatInput}
                        onChange={(e) => setNewCatInput(e.target.value)}
                      />
                      <button type="button" className="sc-btn primary" onClick={() => void handleAddInlineCategory()}>{t(lang, "addBtn")}</button>
                      <button type="button" className="sc-btn" onClick={() => setAddingCat(false)}>{t(lang, "cancel")}</button>
                    </div>
                  )}
                </label>
                <label>{t(lang, "assetBrandModelLabel")}<input value={brandModel} onChange={(e) => setBrandModel(e.target.value)} /></label>
              </div>
              <div className="wiz-grid">
                <label>{t(lang, "invSerialLabel")}<input value={serial} onChange={(e) => setSerial(e.target.value)} /></label>
                <label>{t(lang, "assetPriceTakaLabel")}<input type="number" min={0} step="any" value={priceTaka} onChange={(e) => setPriceTaka(e.target.value)} /></label>
                <label>{t(lang, "dateLabel")}<DateInput value={purchaseDate} onChange={setPurchaseDate} /></label>
              </div>
              <div className="wiz-grid">
                <label>{t(lang, "assetLocationCol")}<input value={locLabel} onChange={(e) => setLocLabel(e.target.value)} /></label>
                <label>{t(lang, "invCustodianLabel")}
                  <select value={custodianId} onChange={(e) => setCustodianId(e.target.value)}>
                    <option value="">—</option>
                    {emps.map((em) => <option key={em.id} value={em.id}>{em.fullName ?? em.name ?? em.id}</option>)}
                  </select>
                </label>
              </div>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setAddOpen(false)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {editAsset && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "assetEditTitle")}: {editAsset.assetTag}</h3>
              <button type="button" className="sc-btn" onClick={() => setEditAsset(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={saveEditAsset}>
              <div className="wiz-grid">
                <label>{t(lang, "assetTagCol")} *<input required value={tag} onChange={(e) => setTag(e.target.value)} /></label>
                <label>{t(lang, "nameCol")} *<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
              </div>
              <div className="wiz-grid">
                <label>{t(lang, "assetCategoryCol")}
                  <select
                    value={addingCat ? "__add__" : catName}
                    onChange={(e) => {
                      if (e.target.value === "__add__") {
                        setAddingCat(true);
                      } else {
                        setAddingCat(false);
                        setCatName(e.target.value);
                      }
                    }}
                  >
                    {cats.map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
                    <option value="__add__">{t(lang, "addCategoryOption")}</option>
                  </select>
                  {addingCat && (
                    <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                      <input
                        placeholder={t(lang, "nameCol")}
                        value={newCatInput}
                        onChange={(e) => setNewCatInput(e.target.value)}
                      />
                      <button type="button" className="sc-btn primary" onClick={() => void handleAddInlineCategory()}>{t(lang, "addBtn")}</button>
                      <button type="button" className="sc-btn" onClick={() => setAddingCat(false)}>{t(lang, "cancel")}</button>
                    </div>
                  )}
                </label>
                <label>{t(lang, "assetConditionCol")}
                  <select value={editCond} onChange={(e) => setEditCond(e.target.value as typeof editCond)}>
                    <option value="new">{formatStatusLabel("new", lang)}</option>
                    <option value="good">{formatStatusLabel("good", lang)}</option>
                    <option value="damaged">{formatStatusLabel("damaged", lang)}</option>
                    <option value="under_repair">{formatStatusLabel("under_repair", lang)}</option>
                  </select>
                </label>
              </div>
              <div className="wiz-grid">
                <label>{t(lang, "assetPriceTakaLabel")}<input type="number" min={0} step="any" value={priceTaka} onChange={(e) => setPriceTaka(e.target.value)} /></label>
                <label>{t(lang, "dateLabel")}<DateInput value={purchaseDate} onChange={setPurchaseDate} /></label>
              </div>
              <div className="wiz-grid">
                <label>{t(lang, "assetLocationCol")}<input value={locLabel} onChange={(e) => setLocLabel(e.target.value)} /></label>
                <label>{t(lang, "invCustodianLabel")}
                  <select value={custodianId} onChange={(e) => setCustodianId(e.target.value)}>
                    <option value="">—</option>
                    {emps.map((em) => <option key={em.id} value={em.id}>{em.fullName ?? em.name ?? em.id}</option>)}
                  </select>
                </label>
              </div>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setEditAsset(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {maintAsset && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "assetMaintenanceBtn")}: {maintAsset.assetTag}</h3>
              <button type="button" className="sc-btn" onClick={() => setMaintAsset(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              setErr(null);
              try {
                await api(`/v1/merchant/assets/${maintAsset.id}/maintenance`, {
                  method: "POST",
                  json: { serviceDate: maintDate, workDone, costTaka: Number(maintCost || 0) },
                });
                setMaintAsset(null); setWorkDone(""); setMaintCost("0"); load();
              } catch (ex) {
                setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
              }
            }}>
              <label>{t(lang, "dateLabel")}<DateInput required value={maintDate} onChange={setMaintDate} /></label>
              <label>{t(lang, "assetWorkDoneLabel")} *<input required value={workDone} onChange={(e) => setWorkDone(e.target.value)} /></label>
              <label>{t(lang, "assetMaintCostLabel")}<input type="number" min={0} value={maintCost} onChange={(e) => setMaintCost(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setMaintAsset(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {dispAsset && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "assetDisposalBtn")}: {dispAsset.assetTag}</h3>
              <button type="button" className="sc-btn" onClick={() => setDispAsset(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              setErr(null);
              try {
                await api(`/v1/merchant/assets/${dispAsset.id}/dispose`, {
                  method: "POST",
                  json: { reason: dispReason, saleTaka: Number(dispSale || 0) },
                });
                setDispAsset(null); setDispReason(""); setDispSale("0"); load();
              } catch (ex) {
                setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
              }
            }}>
              <label>{t(lang, "assetDisposeReasonLabel")} *<input required value={dispReason} onChange={(e) => setDispReason(e.target.value)} /></label>
              <label>{t(lang, "assetSalePriceLabel")}<input type="number" min={0} value={dispSale} onChange={(e) => setDispSale(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setDispAsset(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn danger">{t(lang, "assetDisposalBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {moveAsset && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(620px, 95vw)", maxHeight: "88vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "assetMoveBtn")}: {moveAsset.assetTag} — {moveAsset.name}</h3>
              <button type="button" className="sc-btn" onClick={() => setMoveAsset(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              setErr(null);
              try {
                await api(`/v1/merchant/assets/${moveAsset.id}/move`, {
                  method: "POST",
                  json: { toLocation: moveToLoc, toCustodianId: moveToCustId || null, note: moveNote || undefined },
                });
                setMoveNote("");
                const hist = await api<{ items: AssetMovement[] }>(`/v1/merchant/assets/${moveAsset.id}/movements`);
                setMovements(hist.items ?? []);
                load();
              } catch (ex) {
                setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
              }
            }}>
              <label>{t(lang, "assetToLocationLabel")}<input required value={moveToLoc} onChange={(e) => setMoveToLoc(e.target.value)} /></label>
              <label>{t(lang, "assetToCustodianLabel")}
                <select value={moveToCustId} onChange={(e) => setMoveToCustId(e.target.value)}>
                  <option value="">—</option>
                  {emps.map((em) => <option key={em.id} value={em.id}>{em.fullName ?? em.name ?? em.id}</option>)}
                </select>
              </label>
              <label>{t(lang, "noteLabel")}<input value={moveNote} onChange={(e) => setMoveNote(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setMoveAsset(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "assetMoveBtn")}</button>
              </div>
            </form>

            <h4 style={{ marginTop: 16, marginBottom: 8 }}>{t(lang, "assetMoveHistoryTitle")} ({formatNum(movements.length, lang)})</h4>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t(lang, "dateCol")}</th>
                    <th>{t(lang, "assetFromToCol")}</th>
                    <th>{t(lang, "invCustodianLabel")}</th>
                    <th>{t(lang, "noteLabel")}</th>
                  </tr>
                </thead>
                <tbody>
                  {movements.map((m) => (
                    <tr key={m.id}>
                      <td style={{ fontSize: 12 }}>{formatDateTime(m.movedAt, lang)}</td>
                      <td>{(m.fromLocation ?? "—") + " → " + (m.toLocation ?? "—")}</td>
                      <td>{(m.fromCustodianName ?? "—") + " → " + (m.toCustodianName ?? "—")}</td>
                      <td>{m.note ?? "—"}</td>
                    </tr>
                  ))}
                  {movements.length === 0 && <tr><td colSpan={4} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </Shell>
  );
}

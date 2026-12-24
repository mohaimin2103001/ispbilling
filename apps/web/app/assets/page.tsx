"use client";
import { readyName } from "../../lib/readyNames";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum } from "../../lib/format";
import { t, tf } from "../../lib/i18n";
import { SectionTrash } from "../../components/SectionTrash";
import { TableBox } from "../../components/TableBox";
import { AssetForm, Categories, CONDITIONS, conditionText, type AssetCategory } from "./AssetForms";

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

export interface AssetItem {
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
  const [cats, setCats] = useState<AssetCategory[] | null>(null);
  const [catFilter, setCatFilter] = useState("");
  const [condFilter, setCondFilter] = useState("");
  const [catsOpen, setCatsOpen] = useState(false);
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

  // Maint / Dispose
  const [workDone, setWorkDone] = useState("");
  const [maintCost, setMaintCost] = useState("0");
  const [maintDate, setMaintDate] = useState(new Date().toISOString().slice(0, 10));
  const [dispReason, setDispReason] = useState("");
  const [dispSale, setDispSale] = useState("0");

  const load = useCallback(() => {
    const qs = new URLSearchParams(Object.entries({ custodianId: exitEmpId, categoryId: catFilter, condition: condFilter }).filter(([, v]) => v));
    api<{ items: AssetItem[] }>(`/v1/merchant/assets?${qs}`).then((r) => setItems(r.items)).catch((e: unknown) => setErr(errText(lang, e)));
  }, [exitEmpId, catFilter, condFilter, lang]);
  const loadCats = useCallback(() => {
    api<{ items: AssetCategory[] }>("/v1/merchant/assets/categories").then((r) => setCats(r.items)).catch((e: unknown) => setErr(errText(lang, e)));
  }, [lang]);

  useEffect(load, [load]);
  useEffect(() => {
    loadCats();
    api<{ items: typeof emps }>("/v1/merchant/employees").then((r) => setEmps(r.items)).catch(() => {});
  }, [loadCats]);
  const reload = () => (load(), loadCats());

  async function deleteAsset(a: AssetItem) {
    if (!window.confirm(tf(lang, "as_deleteAsk", { n: `${a.assetTag} ${a.name}` }))) return;
    setErr(null);
    try {
      await api(`/v1/merchant/assets/${a.id}`, { method: "DELETE" });
      setNotice(`${a.name}: ${t(lang, "deletedMsg")}`);
      reload();
    } catch (ex) {
      setErr(errText(lang, ex));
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
      <div className="page-head">
        <div><h1>{t(lang, "assetsNav")}</h1><p>{t(lang, "as_catLead")}</p></div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <SectionTrash section="assets" lang={lang} onRestored={reload} />
          <button type="button" className="sc-btn" onClick={() => setCatsOpen(true)}>{t(lang, "as_categories")}</button>
          {canManage && <button type="button" className="sc-btn primary" disabled={!cats?.length} onClick={() => (setErr(null), setAddOpen(true))}>{t(lang, "assetAddBtn")}</button>}
        </div>
      </div>
      {canManage && cats?.length === 0 && <div className="notice" style={{ marginBottom: 12 }}>{t(lang, "as_catFirst")}</div>}
      <div className="toolbar">
        <select value={catFilter} onChange={(e) => setCatFilter(e.target.value)} aria-label={t(lang, "assetCategoryCol")}>
          <option value="">{t(lang, "iv_allCategories")}</option>
          {cats?.map((c) => <option key={c.id} value={c.id}>{readyName(c.name, lang)}</option>)}
        </select>
        <select value={condFilter} onChange={(e) => setCondFilter(e.target.value)} aria-label={t(lang, "assetConditionCol")}>
          <option value="">{t(lang, "as_allConditions")}</option>
          {[...CONDITIONS, "disposed"].map((k) => <option key={k} value={k}>{conditionText(lang, k)}</option>)}
        </select>
        <select value={exitEmpId} onChange={(e) => setExitEmpId(e.target.value)} aria-label={t(lang, "invCustodianLabel")}>
          <option value="">{t(lang, "assetAllCustodiansOpt")}</option>
          {emps.map((em) => <option key={em.id} value={em.id}>{em.fullName ?? em.name ?? em.id}</option>)}
        </select>
      </div>

      {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      <div className="stats" style={{ marginBottom: 14 }}>
        <div className="stat"><div className="label">{t(lang, "assetTotalCountLabel")}</div><div className="num">{formatNum(activeItems.length, lang)}</div></div>
        <div className="stat"><div className="label">{t(lang, "assetPurchaseValueLabel")}</div><div className="num">{formatMoney(totalPurchase, lang)}</div></div>
        <div className="stat"><div className="label">{t(lang, "bookValueCol")}</div><div className="num">{formatMoney(totalBook, lang)}</div></div>
      </div>

      <TableBox>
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
                  {a.serialNumber && <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{t(lang, "lg_serial")}: {a.serialNumber}</div>}
                </td>
                <td>{readyName(a.categoryName, lang)}</td>
                <td>{[a.branchName, a.popName, a.locationLabel].filter(Boolean).join(" / ") || "—"}</td>
                <td>{a.custodianName ?? "—"}</td>
                <td>{formatMoney(a.purchasePricePaisa, lang)}</td>
                <td><strong>{formatMoney(a.bookValuePaisa, lang)}</strong></td>
                <td>
                  <span className={`pill ${["disposed", "lost", "damaged"].includes(a.condition) ? "red" : a.condition.endsWith("_repair") ? "amber" : "green"}`}>
                    {conditionText(lang, a.condition)}
                  </span>
                </td>
                <td>
                  {canManage && a.condition !== "disposed" ? (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button type="button" className="sc-btn" onClick={() => (setErr(null), setEditAsset(a))}>{t(lang, "assetEditBtn")}</button>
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
      </TableBox>

      {catsOpen && <Categories lang={lang} items={cats ?? []} canManage={canManage} onClose={() => setCatsOpen(false)} onChanged={reload} />}
      {(addOpen || editAsset) && cats && (
        <AssetForm lang={lang} asset={editAsset} categories={cats} staff={emps} onClose={() => (setAddOpen(false), setEditAsset(null))} onDone={() => {
          setNotice(t(lang, editAsset ? "assetUpdatedMsg" : "savedMsg"));
          setAddOpen(false);
          setEditAsset(null);
          reload();
        }} />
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
                setErr(errText(lang, ex));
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
                setErr(errText(lang, ex));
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
                setErr(errText(lang, ex));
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
            <TableBox>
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
            </TableBox>
          </div>
        </div>
      )}
    </Shell>
  );
}

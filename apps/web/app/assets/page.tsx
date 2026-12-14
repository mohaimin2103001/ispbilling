"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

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
  const { lang } = useAppShell();
  const [items, setItems] = useState<AssetItem[]>([]);
  const [cats, setCats] = useState<{ id: string; name: string; usefulLifeYears: number }[]>([]);
  const [emps, setEmps] = useState<{ id: string; fullName: string }[]>([]);
  const [exitEmpId, setExitEmpId] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [maintAsset, setMaintAsset] = useState<AssetItem | null>(null);
  const [dispAsset, setDispAsset] = useState<AssetItem | null>(null);

  // Form states
  const [tag, setTag] = useState("");
  const [name, setName] = useState("");
  const [catName, setCatName] = useState("Network");
  const [brandModel, setBrandModel] = useState("");
  const [serial, setSerial] = useState("");
  const [priceTaka, setPriceTaka] = useState("0");
  const [custodianId, setCustodianId] = useState("");
  const [locLabel, setLocLabel] = useState("");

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
    api<{ items: typeof cats }>("/v1/merchant/assets/categories").then((r) => setCats(r.items)).catch(() => {});
    api<{ items: typeof emps }>("/v1/merchant/employees").then((r) => setEmps(r.items)).catch(() => {});
  }, [load]);

  async function saveAsset(e: FormEvent) {
    e.preventDefault();
    const cat = cats.find((c) => c.name === catName);
    await api("/v1/merchant/assets", {
      method: "POST",
      json: {
        assetTag: tag,
        name,
        categoryName: catName,
        brandModel: brandModel || undefined,
        serialNumber: serial || undefined,
        purchasePriceTaka: Number(priceTaka || 0),
        usefulLifeYears: cat?.usefulLifeYears ?? 5,
        locationLabel: locLabel || undefined,
        custodianUserId: custodianId || null,
      },
    });
    setTag(""); setName(""); setBrandModel(""); setSerial(""); setPriceTaka("0"); setLocLabel("");
    setAddOpen(false);
    load();
  }

  const totalPurchase = items.reduce((s, x) => s + Number(x.purchasePricePaisa ?? 0), 0);
  const totalBook = items.reduce((s, x) => s + Number(x.bookValuePaisa ?? 0), 0);

  return (
    <Shell>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "assetsNav")}</h2>
        <div style={{ display: "flex", gap: 8 }}>
          <select value={exitEmpId} onChange={(e) => setExitEmpId(e.target.value)}>
            <option value="">All Custodians (or Employee Exit Checklist)</option>
            {emps.map((em) => <option key={em.id} value={em.id}>{em.fullName}</option>)}
          </select>
          <button type="button" className="sc-btn primary" onClick={() => setAddOpen(true)}>{t(lang, "assetAddBtn")}</button>
        </div>
      </div>

      <div className="stats" style={{ marginBottom: 14 }}>
        <div className="stat"><div className="label">Total Assets</div><div className="num">{formatNum(items.length, lang)}</div></div>
        <div className="stat"><div className="label">Purchase Value</div><div className="num">{formatMoney(totalPurchase, lang)}</div></div>
        <div className="stat"><div className="label">{t(lang, "bookValueCol")}</div><div className="num">{formatMoney(totalBook, lang)}</div></div>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Tag</th>
              <th>{t(lang, "nameCol")}</th>
              <th>Category</th>
              <th>Location</th>
              <th>Custodian</th>
              <th>Purchase</th>
              <th>{t(lang, "bookValueCol")}</th>
              <th>Condition</th>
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
                  {a.condition !== "disposed" ? (
                    <div style={{ display: "flex", gap: 6 }}>
                      <button type="button" className="sc-btn" onClick={() => setMaintAsset(a)}>{t(lang, "assetMaintenanceBtn")}</button>
                      <button type="button" className="sc-btn danger" onClick={() => setDispAsset(a)}>{t(lang, "assetDisposalBtn")}</button>
                    </div>
                  ) : (
                    <span style={{ fontSize: 11.5, color: "var(--muted)" }}>{formatDisplayDate(a.disposedAt, lang)}</span>
                  )}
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
                <label>Asset Tag *<input required value={tag} onChange={(e) => setTag(e.target.value)} placeholder="AST-001" /></label>
                <label>{t(lang, "nameCol")} *<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
              </div>
              <div className="wiz-grid">
                <label>Category
                  <select value={catName} onChange={(e) => setCatName(e.target.value)}>
                    {cats.map((c) => <option key={c.id} value={c.name}>{c.name} ({c.usefulLifeYears}y)</option>)}
                  </select>
                </label>
                <label>Brand / Model<input value={brandModel} onChange={(e) => setBrandModel(e.target.value)} /></label>
              </div>
              <div className="wiz-grid">
                <label>Serial<input value={serial} onChange={(e) => setSerial(e.target.value)} /></label>
                <label>Purchase Price (৳)<input type="number" min={0} value={priceTaka} onChange={(e) => setPriceTaka(e.target.value)} /></label>
              </div>
              <div className="wiz-grid">
                <label>Location<input value={locLabel} onChange={(e) => setLocLabel(e.target.value)} /></label>
                <label>Custodian
                  <select value={custodianId} onChange={(e) => setCustodianId(e.target.value)}>
                    <option value="">—</option>
                    {emps.map((em) => <option key={em.id} value={em.id}>{em.fullName}</option>)}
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

      {maintAsset && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "assetMaintenanceBtn")}: {maintAsset.assetTag}</h3>
              <button type="button" className="sc-btn" onClick={() => setMaintAsset(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              await api(`/v1/merchant/assets/${maintAsset.id}/maintenance`, {
                method: "POST",
                json: { serviceDate: maintDate, workDone, costTaka: Number(maintCost || 0) },
              });
              setMaintAsset(null); setWorkDone(""); setMaintCost("0"); load();
            }}>
              <label>{t(lang, "dateLabel")}<DateInput required value={maintDate} onChange={setMaintDate} /></label>
              <label>Work Done *<input required value={workDone} onChange={(e) => setWorkDone(e.target.value)} /></label>
              <label>Cost (৳ → Accounts Expense)<input type="number" min={0} value={maintCost} onChange={(e) => setMaintCost(e.target.value)} /></label>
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
              await api(`/v1/merchant/assets/${dispAsset.id}/dispose`, {
                method: "POST",
                json: { reason: dispReason, saleTaka: Number(dispSale || 0) },
              });
              setDispAsset(null); setDispReason(""); setDispSale("0"); load();
            }}>
              <label>Reason *<input required value={dispReason} onChange={(e) => setDispReason(e.target.value)} /></label>
              <label>Sale Price (৳)<input type="number" min={0} value={dispSale} onChange={(e) => setDispSale(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setDispAsset(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn danger">{t(lang, "assetDisposalBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}

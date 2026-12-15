"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

interface StockRow {
  id: string;
  name: string;
  parent: string | null;
  unit: string;
  categoryKind: string;
  tjPorts: number | null;
  splitterRatio: string | null;
  balance: string;
  lowStockAt: string;
  low: boolean;
}

interface TjBox {
  id: string;
  boxCode: string;
  name: string;
  tjPorts: number;
  locationLabel: string | null;
  custodianName: string | null;
  notes: string | null;
}

interface TjSplitter {
  id: string;
  tjBoxId: string;
  splitterRatio: "1:2" | "1:4" | "1:8" | "1:16";
  label: string;
  usedPorts: number;
}

interface DeviceRow {
  id: string;
  deviceKind: string;
  serialNumber: string | null;
  macAddress: string | null;
  vendorModel: string | null;
  custodianUserId: string | null;
  custodianName: string | null;
  clientId: string | null;
  clientName: string | null;
  pppoeUsername: string | null;
  locationLabel: string | null;
  condition: string;
  damagedReason: string | null;
  damagedAt: string | null;
}

interface LedgerRow {
  id: string;
  itemName: string;
  unit: string;
  qty: string;
  reason: string;
  unitCostPaisa: string | null;
  locationLabel: string | null;
  clientName: string | null;
  technicianName: string | null;
  expenseId: string | null;
  note: string | null;
  createdAt: string;
}

export default function InventoryPage() {
  const { lang } = useAppShell();
  const [tab, setTab] = useState<"stock" | "tj" | "devices" | "damaged" | "ledger">("stock");
  const [items, setItems] = useState<StockRow[]>([]);
  const [tjBoxes, setTjBoxes] = useState<TjBox[]>([]);
  const [splitters, setSplitters] = useState<TjSplitter[]>([]);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [ledger, setLedger] = useState<LedgerRow[]>([]);
  const [emps, setEmps] = useState<{ id: string; name: string }[]>([]);
  const [clients, setClients] = useState<{ id: string; code: string; name: string; pppoeUsername: string }[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Add Item Type state
  const [catKind, setCatKind] = useState<"general" | "fiber" | "tj_box" | "splitter" | "onu" | "router">("fiber");
  const [tjSize, setTjSize] = useState<number>(8);
  const [spRatio, setSpRatio] = useState<"1:2" | "1:4" | "1:8" | "1:16">("1:8");

  // Stock move modal (purchase / issue / return)
  const [moveModal, setMoveModal] = useState<{ row: StockRow; reason: "purchase" | "issue" | "return" } | null>(null);
  const [moveQty, setMoveQty] = useState("");
  const [moveCost, setMoveCost] = useState("0");
  const [moveLoc, setMoveLoc] = useState("");
  const [moveTechId, setMoveTechId] = useState("");
  const [moveClientId, setMoveClientId] = useState("");
  const [moveNote, setMoveNote] = useState("");

  // TJ Box & Splitter state
  const [boxCode, setBoxCode] = useState("");
  const [boxName, setBoxName] = useState("");
  const [boxPorts, setBoxPorts] = useState<number>(8);
  const [boxLoc, setBoxLoc] = useState("");
  const [boxCustId, setBoxCustId] = useState("");
  const [addSpBoxId, setAddSpBoxId] = useState<string | null>(null);
  const [addSpRatio, setAddSpRatio] = useState<"1:2" | "1:4" | "1:8" | "1:16">("1:8");
  const [addSpLabel, setAddSpLabel] = useState("");
  const [addSpUsed, setAddSpUsed] = useState("0");

  // Device Registry state
  const [devKind, setDevKind] = useState<"onu" | "router" | "fiber_drum" | "splitter" | "tj_box" | "other">("onu");
  const [devSerial, setDevSerial] = useState("");
  const [devMac, setDevMac] = useState("");
  const [devModel, setDevModel] = useState("");
  const [devCustId, setDevCustId] = useState("");
  const [devLoc, setDevLoc] = useState("");
  const [devCond, setDevCond] = useState<"new" | "good" | "issued" | "damaged">("good");

  const loadAll = useCallback(() => {
    api<{ items: StockRow[] }>("/v1/merchant/inventory/stock").then((r) => setItems(r.items ?? [])).catch(() => {});
    api<{ boxes: TjBox[]; splitters: TjSplitter[] }>("/v1/merchant/inventory/tj-boxes")
      .then((r) => { setTjBoxes(r.boxes ?? []); setSplitters(r.splitters ?? []); })
      .catch(() => {});
    api<{ items: DeviceRow[] }>("/v1/merchant/inventory/devices").then((r) => setDevices(r.items ?? [])).catch(() => {});
    api<{ items: LedgerRow[] }>("/v1/merchant/inventory/ledger").then((r) => setLedger(r.items ?? [])).catch(() => {});
  }, []);

  useEffect(() => {
    loadAll();
    api<{ items: { id: string; name?: string; fullName?: string }[] }>("/v1/merchant/employees")
      .then((r) => setEmps((r.items ?? []).map((x) => ({ id: x.id, name: x.name ?? x.fullName ?? x.id }))))
      .catch(() => {});
    api<{ items: typeof clients }>("/v1/merchant/clients?pageSize=200").then((r) => setClients(r.items ?? [])).catch(() => {});
  }, [loadAll]);

  async function addType(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setErr(null);
    const form = e.currentTarget;
    const f = new FormData(form);
    try {
      await api("/v1/merchant/inventory/types", {
        method: "POST",
        json: {
          name: f.get("name"),
          unit: f.get("unit"),
          parentId: f.get("parentId") || undefined,
          lowStockAt: Number(f.get("lowStockAt") || 0),
          categoryKind: catKind,
          ...(catKind === "tj_box" ? { tjPorts: tjSize } : {}),
          ...(catKind === "splitter" ? { splitterRatio: spRatio } : {}),
        },
      });
      form.reset();
      setMsg(t(lang, "savedMsg"));
      loadAll();
    } catch (ex) {
      setErr((ex as Error).message);
    }
  }

  async function submitMove(e: FormEvent) {
    e.preventDefault();
    if (!moveModal) return;
    setErr(null);
    try {
      const out = await api<{ balance: number; lowStock: boolean; expenseId?: string | null }>("/v1/merchant/inventory/move", {
        method: "POST",
        json: {
          itemTypeId: moveModal.row.id,
          qty: Number(moveQty),
          reason: moveModal.reason,
          ...(moveModal.reason === "purchase" ? { unitCostTaka: Number(moveCost || 0) } : {}),
          ...(moveLoc.trim() ? { locationLabel: moveLoc.trim() } : {}),
          ...(moveTechId ? { technicianId: moveTechId } : {}),
          ...(moveClientId ? { clientId: moveClientId } : {}),
          ...(moveNote.trim() ? { note: moveNote.trim() } : {}),
        },
      });
      setMoveModal(null);
      setMoveQty(""); setMoveCost("0"); setMoveLoc(""); setMoveTechId(""); setMoveClientId(""); setMoveNote("");
      setMsg(`${t(lang, "stockNowMsg")} ${formatNum(out.balance, lang)}${out.lowStock ? ` — ${t(lang, "lowStockBadge")}!` : ""}`);
      loadAll();
    } catch (ex) {
      setErr((ex as Error).message);
    }
  }

  const tops = items.filter((r) => !r.parent);
  const damagedOnus = devices.filter((d) => d.condition === "damaged" || d.condition === "scrapped");

  return (
    <Shell>
      <div className="toolbar" style={{ marginBottom: 12, alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "inventoryNav")}</h2>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginLeft: "auto" }}>
          <button type="button" className={`sc-btn ${tab === "stock" ? "primary" : ""}`} onClick={() => setTab("stock")}>{t(lang, "invStockTab")}</button>
          <button type="button" className={`sc-btn ${tab === "tj" ? "primary" : ""}`} onClick={() => setTab("tj")}>
            {t(lang, "invTjTab")} ({formatNum(tjBoxes.length, lang)})
          </button>
          <button type="button" className={`sc-btn ${tab === "devices" ? "primary" : ""}`} onClick={() => setTab("devices")}>
            {t(lang, "invDevicesTab")} ({formatNum(devices.length, lang)})
          </button>
          <button type="button" className={`sc-btn ${tab === "damaged" ? "primary" : ""}`} onClick={() => setTab("damaged")}>
            {t(lang, "invDamagedTab")} ({formatNum(damagedOnus.length, lang)})
          </button>
          <button type="button" className={`sc-btn ${tab === "ledger" ? "primary" : ""}`} onClick={() => setTab("ledger")}>{t(lang, "invLedgerTab")}</button>
        </div>
      </div>

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {tab === "stock" && (
        <>
          <form className="card form" onSubmit={addType} style={{ marginBottom: 16, maxWidth: "100%" }}>
            <h3>{t(lang, "newItemTypeTitle")}</h3>
            <div className="wiz-grid">
              <label>{t(lang, "nameCol")}<input name="name" required /></label>
              <label>{t(lang, "invCategoryKindLabel")}
                <select value={catKind} onChange={(e) => setCatKind(e.target.value as any)}>
                  <option value="fiber">Fiber</option>
                  <option value="tj_box">TJ Box</option>
                  <option value="splitter">Splitter</option>
                  <option value="onu">ONU</option>
                  <option value="router">Router</option>
                  <option value="general">General</option>
                </select>
              </label>
              <label>{t(lang, "unitLabel")}
                <select name="unit" defaultValue={catKind === "fiber" ? "meter" : "pcs"}>
                  <option value="pcs">pcs</option>
                  <option value="meter">meter</option>
                  <option value="packet">packet</option>
                  <option value="box">box</option>
                </select>
              </label>
            </div>
            <div className="wiz-grid">
              <label>{t(lang, "parentOptionalLabel")}
                <select name="parentId"><option value="">{t(lang, "noneTopLevel")}</option>{tops.map((tItem) => <option key={tItem.id} value={tItem.id}>{tItem.name}</option>)}</select>
              </label>
              <label>{t(lang, "lowStockLimitLabel")}<input name="lowStockAt" type="number" min={0} step="any" defaultValue="10" /></label>
              {catKind === "tj_box" && (
                <label>{t(lang, "invTjPortsLabel")}
                  <select value={tjSize} onChange={(e) => setTjSize(Number(e.target.value))}>
                    {[2, 4, 8, 10, 12].map((p) => <option key={p} value={p}>{formatNum(p, lang)}</option>)}
                  </select>
                </label>
              )}
              {catKind === "splitter" && (
                <label>{t(lang, "invSplitterRatioLabel")}
                  <select value={spRatio} onChange={(e) => setSpRatio(e.target.value as any)}>
                    {["1:2", "1:4", "1:8", "1:16"].map((r) => <option key={r} value={r}>{r}</option>)}
                  </select>
                </label>
              )}
            </div>
            <button className="sc-btn primary" type="submit">{t(lang, "addBtn")}</button>
          </form>

          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(lang, "typeCol")}</th><th>{t(lang, "subTypeCol")}</th><th>{t(lang, "invCategoryKindLabel")}</th><th>{t(lang, "stockCol")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "actionsCol")}</th></tr></thead>
              <tbody>
                {items.map((r) => (
                  <tr key={r.id}>
                    <td>{r.parent ?? r.name}</td>
                    <td>{r.parent ? r.name : "—"}</td>
                    <td>
                      <span className="pill gray">
                        {r.categoryKind}{r.tjPorts ? ` (${formatNum(r.tjPorts, lang)})` : ""}{r.splitterRatio ? ` (${r.splitterRatio})` : ""}
                      </span>
                    </td>
                    <td>{formatNum(r.balance, lang)} {r.unit}</td>
                    <td>{r.low ? <span className="pill red">{t(lang, "lowStockBadge")}</span> : <span className="pill green">{t(lang, "okBadge")}</span>}</td>
                    <td style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button type="button" className="sc-btn primary" onClick={() => { setMoveModal({ row: r, reason: "purchase" }); setMoveQty(""); setMoveCost("0"); }}>{t(lang, "purchaseBtn")}</button>
                      <button type="button" className="sc-btn" onClick={() => { setMoveModal({ row: r, reason: "issue" }); setMoveQty(""); }}>{t(lang, "issueBtn")}</button>
                      <button type="button" className="sc-btn" onClick={() => { setMoveModal({ row: r, reason: "return" }); setMoveQty(""); }}>{t(lang, "returnBtn")}</button>
                    </td>
                  </tr>
                ))}
                {items.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "tj" && (
        <div className="card">
          <form className="form" style={{ maxWidth: "100%", marginBottom: 16 }} onSubmit={async (e) => {
            e.preventDefault();
            await api("/v1/merchant/inventory/tj-boxes", {
              method: "POST",
              json: { boxCode, name: boxName, tjPorts: boxPorts, locationLabel: boxLoc || undefined, custodianUserId: boxCustId || null },
            });
            setBoxCode(""); setBoxName(""); setBoxLoc("");
            setMsg(t(lang, "savedMsg"));
            loadAll();
          }}>
            <h3>{t(lang, "invAddTjBoxBtn")}</h3>
            <div className="wiz-grid">
              <label>{t(lang, "invBoxCodeLabel")} *<input required value={boxCode} onChange={(e) => setBoxCode(e.target.value)} placeholder="TJ-01" /></label>
              <label>{t(lang, "nameCol")} *<input required value={boxName} onChange={(e) => setBoxName(e.target.value)} /></label>
              <label>{t(lang, "invTjPortsLabel")}
                <select value={boxPorts} onChange={(e) => setBoxPorts(Number(e.target.value))}>
                  {[2, 4, 8, 10, 12].map((p) => <option key={p} value={p}>{formatNum(p, lang)}</option>)}
                </select>
              </label>
            </div>
            <div className="wiz-grid">
              <label>{t(lang, "invIssueTargetLocation")}<input value={boxLoc} onChange={(e) => setBoxLoc(e.target.value)} /></label>
              <label>{t(lang, "invCustodianLabel")}
                <select value={boxCustId} onChange={(e) => setBoxCustId(e.target.value)}>
                  <option value="">—</option>
                  {emps.map((em) => <option key={em.id} value={em.id}>{em.name}</option>)}
                </select>
              </label>
            </div>
            <button type="submit" className="sc-btn primary">{t(lang, "invAddTjBoxBtn")}</button>
          </form>

          <div style={{ display: "grid", gap: 12 }}>
            {tjBoxes.map((b) => {
              const boxSplitters = splitters.filter((s) => s.tjBoxId === b.id);
              return (
                <div key={b.id} className="card" style={{ borderColor: "var(--line)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <strong><code>{b.boxCode}</code> · {b.name}</strong> · <span className="pill blue">{formatNum(b.tjPorts, lang)}</span>
                      <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                        {b.locationLabel ?? "—"} · {t(lang, "invCustodianLabel")}: {b.custodianName ?? "—"}
                      </div>
                    </div>
                    <button type="button" className="sc-btn" onClick={() => { setAddSpBoxId(b.id); setAddSpLabel(`SP-${boxSplitters.length + 1}`); setAddSpRatio("1:8"); setAddSpUsed("0"); }}>
                      {t(lang, "invAddSplitterBtn")}
                    </button>
                  </div>
                  {boxSplitters.length > 0 && (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
                      {boxSplitters.map((sp) => (
                        <span key={sp.id} className="pill green">
                          {sp.label}: {sp.splitterRatio} ({t(lang, "invUsedPortsLabel")}: {formatNum(sp.usedPorts, lang)})
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {tjBoxes.length === 0 && <div style={{ color: "var(--muted)" }}>{t(lang, "noData")}</div>}
          </div>
        </div>
      )}

      {(tab === "devices" || tab === "damaged") && (
        <div className="card">
          {tab === "devices" && (
            <form className="form" style={{ maxWidth: "100%", marginBottom: 16 }} onSubmit={async (e) => {
              e.preventDefault();
              await api("/v1/merchant/inventory/devices", {
                method: "POST",
                json: {
                  deviceKind: devKind,
                  serialNumber: devSerial || undefined,
                  macAddress: devMac || undefined,
                  vendorModel: devModel || undefined,
                  custodianUserId: devCustId || null,
                  locationLabel: devLoc || undefined,
                  condition: devCond,
                },
              });
              setDevSerial(""); setDevMac(""); setDevModel(""); setDevLoc("");
              setMsg(t(lang, "savedMsg"));
              loadAll();
            }}>
              <h3>{t(lang, "invRegisterDeviceBtn")}</h3>
              <div className="wiz-grid">
                <label>{t(lang, "invCategoryKindLabel")}
                  <select value={devKind} onChange={(e) => setDevKind(e.target.value as any)}>
                    <option value="onu">ONU</option>
                    <option value="router">Router</option>
                    <option value="fiber_drum">Fiber Drum</option>
                    <option value="splitter">Splitter</option>
                    <option value="tj_box">TJ Box</option>
                  </select>
                </label>
                <label>{t(lang, "invSerialLabel")}<input value={devSerial} onChange={(e) => setDevSerial(e.target.value)} /></label>
                <label>MAC<input value={devMac} onChange={(e) => setDevMac(e.target.value)} placeholder="AA:BB:CC:11:22:33" /></label>
              </div>
              <div className="wiz-grid">
                <label>{t(lang, "invVendorModelLabel")}<input value={devModel} onChange={(e) => setDevModel(e.target.value)} /></label>
                <label>{t(lang, "invCustodianLabel")}
                  <select value={devCustId} onChange={(e) => setDevCustId(e.target.value)}>
                    <option value="">—</option>
                    {emps.map((em) => <option key={em.id} value={em.id}>{em.name}</option>)}
                  </select>
                </label>
                <label>{t(lang, "invConditionLabel")}
                  <select value={devCond} onChange={(e) => setDevCond(e.target.value as any)}>
                    <option value="new">New</option>
                    <option value="good">Good</option>
                    <option value="issued">Issued</option>
                    <option value="damaged">Damaged</option>
                  </select>
                </label>
              </div>
              <button type="submit" className="sc-btn primary">{t(lang, "invRegisterDeviceBtn")}</button>
            </form>
          )}

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "invCategoryKindLabel")}</th>
                  <th>{t(lang, "invSerialLabel")} / MAC</th>
                  <th>{t(lang, "invVendorModelLabel")}</th>
                  <th>{t(lang, "invCustodianLabel")}</th>
                  <th>{t(lang, "invConditionLabel")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {(tab === "damaged" ? damagedOnus : devices).map((d) => (
                  <tr key={d.id}>
                    <td><code>{d.deviceKind}</code></td>
                    <td>
                      <div><code>{d.serialNumber ?? "—"}</code></div>
                      {d.macAddress && <div style={{ fontSize: 11.5, color: "var(--muted)" }}><code>{d.macAddress}</code></div>}
                    </td>
                    <td>{d.vendorModel ?? "—"}</td>
                    <td>{d.custodianName ?? d.clientName ?? d.locationLabel ?? "—"}</td>
                    <td>
                      <span className={`pill ${d.condition === "damaged" || d.condition === "scrapped" ? "red" : d.condition === "issued" ? "amber" : "green"}`}>
                        {formatStatusLabel(d.condition, lang)}
                      </span>
                      {d.damagedReason && <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{d.damagedReason}</div>}
                    </td>
                    <td>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {d.condition !== "damaged" && (
                          <button type="button" className="sc-btn danger" onClick={async () => {
                            const r = window.prompt(t(lang, "invDamagedReasonLabel"), "Optical loss / Burnt") ?? "";
                            await api(`/v1/merchant/inventory/devices/${d.id}`, { method: "PATCH", json: { condition: "damaged", damagedReason: r } });
                            loadAll();
                          }}>{t(lang, "invMarkDamagedBtn")}</button>
                        )}
                        {(d.condition === "damaged" || d.condition === "scrapped") && (
                          <button type="button" className="sc-btn" onClick={() => api(`/v1/merchant/inventory/devices/${d.id}`, { method: "PATCH", json: { condition: "good" } }).then(loadAll)}>
                            {t(lang, "invRestoreGoodBtn")}
                          </button>
                        )}
                        {d.condition === "damaged" && (
                          <button type="button" className="sc-btn danger" onClick={() => api(`/v1/merchant/inventory/devices/${d.id}`, { method: "PATCH", json: { condition: "scrapped" } }).then(loadAll)}>
                            {t(lang, "invScrapBtn")}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {(tab === "damaged" ? damagedOnus : devices).length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "ledger" && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t(lang, "dateCol")}</th>
                <th>{t(lang, "nameCol")}</th>
                <th>{t(lang, "qtyLabel")}</th>
                <th>{t(lang, "invIssueTargetLocation")} / {t(lang, "invCustodianLabel")}</th>
                <th>{t(lang, "noteLabel")}</th>
              </tr>
            </thead>
            <tbody>
              {ledger.map((l) => (
                <tr key={l.id}>
                  <td style={{ fontSize: 12 }}>{formatDateTime(l.createdAt, lang)}</td>
                  <td><strong>{l.itemName}</strong> ({l.reason})</td>
                  <td>{formatNum(l.qty, lang)} {l.unit}</td>
                  <td>{[l.clientName, l.technicianName, l.locationLabel].filter(Boolean).join(" · ") || "—"}</td>
                  <td>
                    {l.note ?? "—"}
                    {l.expenseId && <span className="pill blue" style={{ marginLeft: 6 }}>Accounts ✓</span>}
                  </td>
                </tr>
              ))}
              {ledger.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {moveModal && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{moveModal.row.name} — {t(lang, moveModal.reason === "purchase" ? "purchaseBtn" : moveModal.reason === "issue" ? "issueBtn" : "returnBtn")}</h3>
              <button type="button" className="sc-btn" onClick={() => setMoveModal(null)}>×</button>
            </div>
            {moveModal.reason === "purchase" && <p style={{ fontSize: 12.5, color: "var(--muted)" }}>{t(lang, "invPurchaseExpenseNote")}</p>}
            <form className="form" onSubmit={submitMove}>
              <label>{t(lang, "qtyLabel")} ({moveModal.row.unit}) *
                <input type="number" min="0.01" step="any" required value={moveQty} onChange={(e) => setMoveQty(e.target.value)} />
              </label>
              {moveModal.reason === "purchase" && (
                <label>{t(lang, "unitCostPrompt")}
                  <input type="number" min="0" step="any" value={moveCost} onChange={(e) => setMoveCost(e.target.value)} />
                </label>
              )}
              {moveModal.reason === "issue" && (
                <>
                  <label>{t(lang, "invIssueTargetLocation")}<input value={moveLoc} onChange={(e) => setMoveLoc(e.target.value)} /></label>
                  <label>{t(lang, "invIssueTargetTech")}
                    <select value={moveTechId} onChange={(e) => setMoveTechId(e.target.value)}>
                      <option value="">—</option>
                      {emps.map((em) => <option key={em.id} value={em.id}>{em.name}</option>)}
                    </select>
                  </label>
                  <label>{t(lang, "invIssueTargetClient")}
                    <select value={moveClientId} onChange={(e) => setMoveClientId(e.target.value)}>
                      <option value="">—</option>
                      {clients.map((cl) => <option key={cl.id} value={cl.id}>{cl.code} — {cl.name} ({cl.pppoeUsername})</option>)}
                    </select>
                  </label>
                </>
              )}
              <label>{t(lang, "noteLabel")}<input value={moveNote} onChange={(e) => setMoveNote(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setMoveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {addSpBoxId && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "invAddSplitterBtn")}</h3>
              <button type="button" className="sc-btn" onClick={() => setAddSpBoxId(null)}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              await api(`/v1/merchant/inventory/tj-boxes/${addSpBoxId}/splitters`, {
                method: "POST",
                json: { splitterRatio: addSpRatio, label: addSpLabel, usedPorts: Number(addSpUsed || 0) },
              });
              setAddSpBoxId(null);
              loadAll();
            }}>
              <label>{t(lang, "nameCol")} *<input required value={addSpLabel} onChange={(e) => setAddSpLabel(e.target.value)} /></label>
              <label>{t(lang, "invSplitterRatioLabel")}
                <select value={addSpRatio} onChange={(e) => setAddSpRatio(e.target.value as any)}>
                  {["1:2", "1:4", "1:8", "1:16"].map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </label>
              <label>{t(lang, "invUsedPortsLabel")}<input type="number" min={0} max={16} value={addSpUsed} onChange={(e) => setAddSpUsed(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setAddSpBoxId(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}

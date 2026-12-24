"use client";
import { readyName } from "../../lib/readyNames";
import { useState, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import { dhakaToday } from "../../components/StockParts";
import { TableBox } from "../../components/TableBox";
import { Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatNum } from "../../lib/format";
import { t, tf, type DictKey, type Lang } from "../../lib/i18n";
import type { AssetItem } from "./page";

export interface AssetCategory { id: string; name: string; usefulLifeYears: number; assetCount: number }
export const CONDITIONS = ["new", "good", "needs_repair", "under_repair", "damaged", "lost"] as const;
export const conditionText = (lang: Lang, k: string) => t(lang, `as_${k}` as DictKey);

export function AssetForm({ lang, asset, categories, staff, onClose, onDone }: {
  lang: Lang; asset: AssetItem | null; categories: AssetCategory[]; staff: { id: string; name?: string; fullName?: string }[]; onClose: () => void; onDone: () => void;
}) {
  const [day, setDay] = useState(asset?.purchaseDate ?? dhakaToday());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const g = (k: string) => String(f.get(k) ?? "").trim();
    const blank = asset ? null : undefined; // an emptied field is cleared on edit, and simply left out on add
    const cat = categories.find((c) => c.name === g("category"));
    setBusy(true);
    setErr(null);
    try {
      await api(asset ? `/v1/merchant/assets/${asset.id}` : "/v1/merchant/assets", {
        method: asset ? "PATCH" : "POST",
        json: {
          assetTag: g("tag"), name: g("name"), categoryName: g("category"), condition: g("condition"),
          brandModel: g("model") || blank, serialNumber: g("serial") || blank, locationLabel: g("place") || blank,
          purchaseDate: day || undefined, purchasePriceTaka: Number(g("price") || 0), custodianUserId: g("custodian") || null,
          ...(asset ? {} : { usefulLifeYears: cat?.usefulLifeYears ?? 5 }),
        },
      });
      onDone();
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={asset ? `${t(lang, "assetEditTitle")}: ${asset.assetTag}` : t(lang, "assetAddBtn")} wide lang={lang} onClose={onClose}>
      <form className="form" style={{ maxWidth: "none" }} onSubmit={submit}>
        <div className="row">
          <label>{t(lang, "assetCategoryCol")}
            <select name="category" required defaultValue={asset?.categoryName ?? ""}>
              <option value="">{t(lang, "iv_choose")}</option>
              {categories.map((c) => <option key={c.id} value={c.name}>{readyName(c.name, lang)}</option>)}
            </select>
          </label>
          <label>{t(lang, "assetConditionCol")}
            <select name="condition" defaultValue={asset?.condition ?? "new"}>{CONDITIONS.map((k) => <option key={k} value={k}>{conditionText(lang, k)}</option>)}</select>
          </label>
        </div>
        <div className="row">
          <label>{t(lang, "assetTagCol")}<input name="tag" required minLength={2} maxLength={40} defaultValue={asset?.assetTag} placeholder="AST-001" /></label>
          <label>{t(lang, "nameCol")}<input name="name" required maxLength={120} defaultValue={asset?.name} /></label>
        </div>
        <div className="row">
          <label>{t(lang, "assetBrandModelLabel")}<input name="model" maxLength={120} defaultValue={asset?.brandModel ?? ""} /></label>
          <label>{t(lang, "invSerialLabel")}<input name="serial" maxLength={80} defaultValue={asset?.serialNumber ?? ""} /></label>
        </div>
        <div className="row">
          <label>{t(lang, "assetPriceTakaLabel")}<input name="price" type="number" min={0} step="0.01" defaultValue={asset ? Number(asset.purchasePricePaisa ?? 0) / 100 : ""} /></label>
          <label>{t(lang, "dateLabel")}<DateInput value={day} onChange={setDay} /></label>
        </div>
        <div className="row">
          <label>{t(lang, "assetLocationCol")}<input name="place" maxLength={120} defaultValue={asset?.locationLabel ?? ""} /></label>
          <label>{t(lang, "invCustodianLabel")}
            <select name="custodian" defaultValue={asset?.custodianUserId ?? ""}>
              <option value="">—</option>
              {staff.map((s) => <option key={s.id} value={s.id}>{s.fullName ?? s.name}</option>)}
            </select>
          </label>
        </div>
        {err && <div className="error" role="alert">{err}</div>}
        <div className="modal-actions">
          <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_cancel")}</button>
          <button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, "a_save")}</button>
        </div>
      </form>
    </Modal>
  );
}

export function Categories({ lang, items, canManage, onClose, onChanged }: { lang: Lang; items: AssetCategory[]; canManage: boolean; onClose: () => void; onChanged: () => void }) {
  const [name, setName] = useState("");
  const [life, setLife] = useState("5");
  const [edit, setEdit] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (path: string, method: "POST" | "PATCH" | "DELETE", json?: object) => {
    setBusy(true);
    setErr(null);
    try {
      await api(`/v1/merchant/assets/categories${path}`, { method, ...(json ? { json } : {}) });
      setEdit(null);
      setName("");
      onChanged();
    } catch (e) {
      setErr(errText(lang, e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={t(lang, "as_categories")} wide lang={lang} onClose={onClose}>
      {canManage && (
        <form className="form" style={{ maxWidth: "none", marginBottom: 14 }} onSubmit={(e) => (e.preventDefault(), void run("", "POST", { name: name.trim(), usefulLifeYears: Number(life) }))}>
          <div className="row">
            <label>{t(lang, "as_catNew")}<input required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} /></label>
            <label>{t(lang, "as_catLife")}<input type="number" required min={1} max={50} value={life} onChange={(e) => setLife(e.target.value)} /></label>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, "addBtn")}</button>
            <button type="button" className="sc-btn" disabled={busy} onClick={() => void run("/common", "POST")}>{t(lang, "as_catCommon")}</button>
          </div>
        </form>
      )}
      {err && <div className="error" role="alert" style={{ marginBottom: 12 }}>{err}</div>}
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "nameCol")}</th><th>{t(lang, "as_catLife")}</th><th>{t(lang, "as_catCount")}</th><th data-nosort>{t(lang, "actionsCol")}</th></tr></thead>
          <tbody>
            {items.map((c) => (
              <tr key={c.id}>
                <td>
                  {edit?.id === c.id
                    ? <input autoFocus maxLength={60} value={edit.name} aria-label={t(lang, "nameCol")} onChange={(e) => setEdit({ id: c.id, name: e.target.value })} onKeyDown={(e) => e.key === "Enter" && edit.name.trim() && void run(`/${c.id}`, "PATCH", { name: edit.name.trim() })} />
                    : <strong>{readyName(c.name, lang)}</strong>}
                </td>
                <td>{formatNum(c.usefulLifeYears, lang)}</td>
                <td>{formatNum(c.assetCount, lang)}</td>
                <td>
                  {!canManage ? "—" : edit?.id === c.id ? (
                    <div style={{ display: "flex", gap: 6 }}>
                      <button type="button" className="sc-btn primary" disabled={busy || !edit.name.trim()} onClick={() => void run(`/${c.id}`, "PATCH", { name: edit.name.trim() })}>{t(lang, "a_save")}</button>
                      <button type="button" className="sc-btn" onClick={() => setEdit(null)}>{t(lang, "a_cancel")}</button>
                    </div>
                  ) : (
                    <div style={{ display: "flex", gap: 6 }}>
                      <button type="button" className="sc-btn" onClick={() => setEdit({ id: c.id, name: c.name })}>{t(lang, "editBtn")}</button>
                      <button type="button" className="sc-btn danger" disabled={busy} onClick={() => window.confirm(tf(lang, "as_deleteAsk", { n: c.name })) && void run(`/${c.id}`, "DELETE")}>{t(lang, "deleteBtn")}</button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
            {!items.length && <tr><td colSpan={4} style={{ color: "var(--muted)" }}>{t(lang, "as_catNone")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </Modal>
  );
}

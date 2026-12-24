"use client";
import { useState } from "react";
import { Icon } from "../../../components/Icon";
import { api } from "../../../lib/api";
import { errText } from "../../../lib/errors";
import { t, type DictKey, type Lang } from "../../../lib/i18n";
import { saveDataUrl, smallPhoto } from "../../../lib/image";

type DocType = "photo" | "nid_front" | "nid_back";

const asDataUrl = (file: File) => new Promise<string>((ok, fail) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result ?? ""));
  r.onerror = () => fail(r.error);
  r.readAsDataURL(file);
});

/** Picture and both sides of the NID: see, upload and download each one. */
export function ClientDocuments({ lang, client, has, canEdit, onSaved }: {
  lang: Lang;
  client: Record<string, any>;
  has: { photo: boolean; nid: boolean; tradeLicense: boolean };
  canEdit: boolean;
  onSaved: (label: string) => void;
}) {
  const [busy, setBusy] = useState<DocType | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const docs: { type: DocType; label: DictKey; has: boolean; data: string | null; accept: string }[] = [
    { type: "photo", label: "dc_photo", has: has.photo, data: client.photoDataUrl ?? null, accept: "image/*" },
    { type: "nid_front", label: "dc_nidFront", has: has.nid, data: client.nidDocDataUrl ?? null, accept: "image/*,.pdf" },
    // The back side is kept in the column that was made for the trade licence.
    { type: "nid_back", label: "dc_nidBack", has: has.tradeLicense, data: client.tradeLicenseDocBase64 ?? null, accept: "image/*,.pdf" },
  ];
  const upload = async (type: DocType, label: DictKey, file?: File) => {
    if (!file) return;
    setErr(null);
    setBusy(type);
    try {
      const dataUrl = file.type.startsWith("image/") ? await smallPhoto(file, type === "photo" ? 800 : 1600) : await asDataUrl(file);
      await api(`/v1/merchant/clients/${client.id}/documents`, { method: "POST", json: { docType: type, dataUrl } });
      onSaved(t(lang, label));
    } catch (e) {
      setErr(e instanceof DOMException ? t(lang, "em_badPhoto") : errText(lang, e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>{t(lang, "documentsChecklistTitle")}</h3>
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      <div className="docs">
        {docs.map((d) => {
          const image = d.data?.startsWith("data:image/");
          const mayAct = d.type === "photo" || client.mayOpenNid;
          const pick = canEdit && mayAct && (
            <>
              {busy === d.type ? t(lang, "saving") : t(lang, "uploadBtn")}
              <input type="file" accept={d.accept} disabled={busy !== null} className="doc-file" onChange={(e) => { void upload(d.type, d.label, e.target.files?.[0]); e.target.value = ""; }} />
            </>
          );
          return (
            <div key={d.type} className="doc">
              {d.has
                ? <div className="doc-pic">{image ? <img src={d.data!} alt={t(lang, d.label)} /> : <span>{d.data ? "PDF" : <Icon name="lock" />}</span>}</div>
                : pick ? <label className="doc-pic none"><Icon name="plus" size={16} />{pick}</label> : <div className="doc-pic none">—</div>}
              <div className="doc-foot">
                <strong>{t(lang, d.label)}</strong>
                <span className={`pill ${d.has ? "green" : "amber"}`}>{t(lang, d.has ? "uploadedBadge" : "notUploadedBadge")}</span>
              </div>
              {d.has && (
                <div className="doc-foot">
                  {d.data && (
                    <button type="button" className="sc-btn primary" onClick={() => saveDataUrl(`${client.code}-${d.type.replace("_", "-")}`, d.data!)}>{t(lang, "dc_download")}</button>
                  )}
                  {pick && <label className="sc-btn" style={{ cursor: "pointer" }}>{pick}</label>}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

"use client";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import { errText } from "../lib/errors";
import { t, type Lang } from "../lib/i18n";

/** A MAC address that says who made the device when it is clicked. */
export function MacAddress({ mac, lang }: { mac: string | null | undefined; lang: Lang }) {
  const [open, setOpen] = useState(false);
  if (!mac) return <>—</>;
  return (
    <>
      <button type="button" className="link-btn mono" title={t(lang, "mac_vendor")} onClick={(e) => { e.stopPropagation(); setOpen(true); }}>
        {mac}
      </button>
      {open && createPortal(<VendorWindow mac={mac} lang={lang} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

function VendorWindow({ mac, lang, onClose }: { mac: string; lang: Lang; onClose: () => void }) {
  const [vendor, setVendor] = useState<string | null | undefined>();
  const [err, setErr] = useState<unknown>(null);

  useEffect(() => {
    api<{ vendor: string | null }>(`/v1/merchant/mac-vendor/${encodeURIComponent(mac)}`).then((r) => setVendor(r.vendor)).catch(setErr);
  }, [mac]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    // React passes clicks up to the row the address sits in; they must stop here.
    <div className="modal-backdrop" onClick={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal-card" role="dialog" aria-modal="true" aria-label={t(lang, "mac_vendor")}>
        <dl className="fact-grid">
          <div><dt>{t(lang, "macCol")}</dt><dd className="mono">{mac.toUpperCase()}</dd></div>
          <div>
            <dt>{t(lang, "mac_vendor")}</dt>
            <dd>{err != null ? errText(lang, err) : vendor === undefined ? t(lang, "laser_loading") : (vendor ?? t(lang, "mac_unknown"))}</dd>
          </div>
        </dl>
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 16 }}>
          <button type="button" className="sc-btn" autoFocus onClick={onClose}>{t(lang, "closeBtn")}</button>
        </div>
      </div>
    </div>
  );
}

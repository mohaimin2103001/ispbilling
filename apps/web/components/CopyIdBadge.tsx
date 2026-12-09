"use client";
import { useState } from "react";
import { type Lang } from "../lib/i18n";

export function CopyIdField({
  idValue,
  lang,
  label,
}: {
  idValue: string;
  lang: Lang;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);

  const doCopy = () => {
    navigator.clipboard?.writeText(idValue).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }).catch(() => {});
  };

  return (
    <div style={{ display: "grid", gap: 4, marginBottom: 10 }}>
      <span style={{ fontSize: 12, fontWeight: 600, color: "var(--muted)" }}>
        {label ?? (lang === "bn" ? "ডাটাবেজ ID (CSV-এর জন্য কপি করুন)" : "Database ID (Copy for Bulk CSV)")}
      </span>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <input
          readOnly
          value={idValue}
          onClick={(e) => e.currentTarget.select()}
          style={{ fontFamily: "monospace", fontSize: 12, background: "var(--surface2)" }}
        />
        <button type="button" className="sc-btn" onClick={doCopy} style={{ whiteSpace: "nowrap" }}>
          {copied ? (lang === "bn" ? "কপি হয়েছে ✓" : "Copied ✓") : (lang === "bn" ? "কপি" : "Copy")}
        </button>
      </div>
    </div>
  );
}

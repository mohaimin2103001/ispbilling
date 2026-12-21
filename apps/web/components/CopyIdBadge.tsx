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
    <div style={{ display: "grid", gap: 5, width: "100%" }}>
      <span style={{ fontSize: 12, fontWeight: 600, color: "var(--muted)" }}>
        {label ?? (lang === "bn" ? "ডাটাবেজ ID (CSV-এর জন্য কপি করুন)" : "Database ID (Copy for Bulk CSV)")}
      </span>
      <div style={{ display: "flex", gap: 8, alignItems: "center", width: "100%" }}>
        <input
          readOnly
          value={idValue}
          onClick={(e) => e.currentTarget.select()}
          style={{
            flex: 1,
            minWidth: 0,
            fontFamily: "monospace",
            fontSize: 12.5,
            padding: "8px 12px",
            border: "1px solid var(--line)",
            borderRadius: 9,
            background: "var(--surface)",
            color: "var(--ink)",
          }}
        />
        <button type="button" className="sc-btn" onClick={doCopy} style={{ whiteSpace: "nowrap", flexShrink: 0, minHeight: 40 }}>
          {copied ? (lang === "bn" ? "কপি হয়েছে ✓" : "Copied ✓") : (lang === "bn" ? "কপি" : "Copy")}
        </button>
      </div>
    </div>
  );
}

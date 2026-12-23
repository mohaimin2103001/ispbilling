"use client";
import { useState } from "react";
import { LogTable } from "../../../components/AdminShell";
import { useAppShell } from "../../../components/Shell";
import { t } from "../../../lib/i18n";

export default function AdminActivity() {
  const { lang } = useAppShell();
  const [q, setQ] = useState("");
  return (
    <>
      <div className="page-head"><h1>{t(lang, "a_activity")}</h1></div>
      <div className="toolbar"><input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t(lang, "a_filterAction")} aria-label={t(lang, "a_filterAction")} /></div>
      <LogTable path="activity" lang={lang} showMerchant filter={`action=${encodeURIComponent(q.trim().toLowerCase())}`} />
    </>
  );
}

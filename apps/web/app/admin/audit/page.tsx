"use client";
import { LogTable } from "../../../components/AdminShell";
import { useAppShell } from "../../../components/Shell";
import { t } from "../../../lib/i18n";

export default function AdminAudit() {
  const { lang } = useAppShell();
  return (
    <>
      <div className="page-head"><h1>{t(lang, "a_audit")}</h1></div>
      <LogTable path="audit" lang={lang} showMerchant />
    </>
  );
}

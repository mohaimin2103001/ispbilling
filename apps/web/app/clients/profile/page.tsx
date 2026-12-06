"use client";
import { formatBDT } from "@isp/domain";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Shell, useAppShell } from "../../../components/Shell";
import { api } from "../../../lib/api";
import { formatDisplayDate, formatStatusLabel } from "../../../lib/format";
import { t } from "../../../lib/i18n";

interface ProfileResponse {
  client: Record<string, any>;
  completeness: { missingFields: string[]; completenessPercent: number };
  googleMapsUrl: string | null;
  sessionState: { state: string; terminateCause?: string | null; probableReasonKey?: string };
}

export default function ClientProfilePage() {
  const { lang } = useAppShell();
  const [data, setData] = useState<ProfileResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [routerWarn, setRouterWarn] = useState(false);

  useEffect(() => {
    const params = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
    const id = params?.get("id") ?? null;
    if (params?.get("routerWarn") === "1") setRouterWarn(true);
    if (!id) {
      setErr(t(lang, "missingClientIdErr"));
      return;
    }
    api<ProfileResponse>(`/v1/merchant/clients/${id}/profile`)
      .then(setData)
      .catch((e: Error) => setErr(e.message));
  }, []);

  return (
    <Shell>
      <div className="dash-bar">
        <Link className="sc-btn" href="/clients/">{t(lang, "backToClients")}</Link>
      </div>
      {routerWarn && <div className="notice" style={{ marginBottom: 12 }}>{t(lang, "routerWarnMsg")}</div>}
      {err && <div className="error">{err}</div>}
      {data && (
        <>
          <div className="banner" style={{ marginBottom: 16 }}>
            <div>
              <strong>{t(lang, "completenessLabel")}: {data.completeness.completenessPercent}%</strong>
              {data.completeness.missingFields.length > 0 && (
                <span style={{ color: "var(--muted)", marginLeft: 10 }}>
                  {t(lang, "missingLabel")}: {data.completeness.missingFields.join(", ")}
                </span>
              )}
            </div>
            <span className="pill green">{formatStatusLabel(data.client.status, lang)}</span>
          </div>

          <div className="card">
            <h3>{data.client.name} ({data.client.code})</h3>
            <p>PPPoE: <code>{data.client.pppoeUsername}</code> · {t(lang, "phone")}: {data.client.phone}</p>
            <p>{t(lang, "packageLabel")}: <strong>{data.client.packageName}</strong> · {t(lang, "expireDate")}: <strong>{formatDisplayDate(data.client.expiresOn, lang)}</strong> · {t(lang, "dueCard")}: {formatBDT(Number(data.client.duePaisa ?? 0))}</p>
            <p>{t(lang, "sessionLabel")}: <strong>{formatStatusLabel(data.sessionState.state, lang)}</strong> {data.googleMapsUrl && <a href={data.googleMapsUrl} target="_blank" rel="noreferrer">{t(lang, "googleMapsLabel")}</a>}</p>
          </div>
        </>
      )}
    </Shell>
  );
}

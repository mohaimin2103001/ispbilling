"use client";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { errText } from "../lib/errors";
import { formatDateTime, formatNum, formatStatusLabel } from "../lib/format";
import { t, type Lang } from "../lib/i18n";
import { offlineReasonText, rxGradeInfo, type OnuUser } from "../lib/onu";
import { MacAddress } from "./MacAddress";

interface OnuInfo {
  id: string;
  clientId: string | null;
  clientName: string | null;
  clientCode: string | null;
  pppoeUsername: string | null;
  users: OnuUser[];
  ipAddress: string | null;
  oltName: string;
  ponType: string;
  ponPort: string;
  onuIndex: number;
  macAddress: string | null;
  serialNumber: string | null;
  vendor: string | null;
  routerMac: string | null;
  routerVendor: string | null;
  vlan: number | null;
  runState: "online" | "offline" | "unknown";
  rxPowerDbm: number | null;
  txPowerDbm: number | null;
  voltageV: number | null;
  temperatureC: number | null;
  distanceMeters: number | null;
  offlineReason: string | null;
  downCause: string | null;
  createdAt: string | null;
  lastSyncedAt: string | null;
  canReboot: boolean;
}

/** Everything the OLT knows about one customer's ONU, with a restart for staff who may do that. */
export function OnuInfoModal({ onuId, lang, mayControl, askReboot = false, onClose }: {
  onuId: string;
  lang: Lang;
  mayControl: boolean;
  askReboot?: boolean;
  onClose: () => void;
}) {
  const [info, setInfo] = useState<OnuInfo | null>(null);
  const [asking, setAsking] = useState(askReboot);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    api<OnuInfo>(`/v1/merchant/olts/onus/${onuId}`).then(setInfo).catch(setErr);
  }, [onuId]);

  const reboot = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api(`/v1/merchant/olts/onus/${onuId}/control`, { method: "POST", json: { action: "reboot" } });
      setDone(true);
      setAsking(false);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };

  const num = (n: number | null, unit: string) => (n === null ? "—" : `${formatNum(Number(n), lang)} ${unit}`);
  const grade = info ? rxGradeInfo(info.rxPowerDbm, lang) : null;
  const facts: [string, ReactNode][] = info
    ? [
        [t(lang, "laser_client"), info.clientId ? <Link href={`/clients/profile/?id=${info.clientId}`}>{info.clientName}</Link> : t(lang, info.pppoeUsername ? "laser_notAdded" : "unmatchedLabel")],
        [t(lang, "pppoeCol"), info.pppoeUsername ?? "—"],
        [t(lang, "clientIdCol"), info.clientCode ?? "—"],
        [t(lang, "ipCol"), info.ipAddress ?? "—"],
        [t(lang, "laser_olt"), info.oltName],
        [t(lang, "laser_port"), `${info.ponType === "gpon" ? "gpon" : "epon"}${info.ponPort}:${info.onuIndex}`],
        [t(lang, "onuMacLabel"), info.macAddress ? <MacAddress mac={info.macAddress} lang={lang} /> : (info.serialNumber ?? "—")],
        [t(lang, "onuIdCol"), formatNum(info.onuIndex, lang)],
        [t(lang, "onuVendorLabel"), info.vendor ?? "—"],
        [t(lang, "routerMacCol"), <MacAddress key="router" mac={info.routerMac} lang={lang} />],
        [t(lang, "homeRouterVendorLabel"), info.routerVendor ?? "—"],
        [t(lang, "laser_rx"), grade ? <>{num(info.rxPowerDbm, "dBm")} <span className={`pill ${grade.cls}`}>{grade.label}</span></> : num(info.rxPowerDbm, "dBm")],
        ["VLAN", info.vlan ?? "—"],
        [t(lang, "laser_tx"), num(info.txPowerDbm, "dBm")],
        [t(lang, "voltageCol"), num(info.voltageV, "V")],
        [t(lang, "laser_temp"), num(info.temperatureC, "°C")],
        [t(lang, "laser_distance"), num(info.distanceMeters, "m")],
        [t(lang, "laser_dereg"), info.runState === "online" ? "—" : offlineReasonText(info.offlineReason, info.downCause, lang)],
        [t(lang, "laser_created"), info.createdAt ? formatDateTime(info.createdAt, lang) : "—"],
        [t(lang, "laser_updated"), info.lastSyncedAt ? formatDateTime(info.lastSyncedAt, lang) : "—"],
      ]
    : [];

  return (
    <div className="modal-backdrop">
      <div className="modal-card wide" role="dialog" aria-modal="true" aria-label={t(lang, "laser_title")}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, marginBottom: 14 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <h3 style={{ margin: 0 }}>{t(lang, "laser_title")}{info?.clientName ? ` — ${info.clientName}` : ""}</h3>
            {info && (
              <span className={`pill ${info.runState === "online" ? "green" : info.runState === "unknown" ? "amber" : "red"}`}>
                {formatStatusLabel(info.runState, lang)}
              </span>
            )}
          </div>
          <button type="button" className="sc-btn" onClick={onClose} aria-label={t(lang, "closeBtn")}>×</button>
        </div>

        {err != null && <div className="error" style={{ marginBottom: 12 }}>{errText(lang, err)}</div>}
        {done && <div className="notice" style={{ marginBottom: 12 }}>{t(lang, "laser_rebootSent")}</div>}
        {!info && err == null && <p style={{ color: "var(--muted)" }}>{t(lang, "laser_loading")}</p>}

        {info && (
          <dl className="fact-grid">
            {facts.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        )}

        {info && info.users.length > 1 && (
          <div style={{ marginTop: 16 }}>
            <strong>{t(lang, "laser_users")} ({formatNum(info.users.length, lang)})</strong>
            <div style={{ overflowX: "auto", marginTop: 8 }}>
              <table>
                <thead><tr><th>{t(lang, "pppoeCol")}</th><th>{t(lang, "laser_client")}</th><th>{t(lang, "ipCol")}</th><th>{t(lang, "routerMacCol")}</th></tr></thead>
                <tbody>
                  {info.users.map((u) => (
                    <tr key={u.pppoeUsername ?? u.clientId}>
                      <td>{u.pppoeUsername ?? "—"}</td>
                      <td>{u.clientId ? <><Link href={`/clients/profile/?id=${u.clientId}`}>{u.clientName}</Link> · {u.clientCode}</> : t(lang, "laser_notAdded")}</td>
                      <td>{u.ipAddress ?? "—"}</td>
                      <td><MacAddress mac={u.routerMac} lang={lang} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {info && mayControl && !done && (
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", alignItems: "center", flexWrap: "wrap", marginTop: 16 }}>
            {!info.canReboot ? (
              <span style={{ color: "var(--muted)", fontSize: 13 }}>{t(lang, "e_onu_reboot_unsupported")}</span>
            ) : asking ? (
              <>
                <span style={{ flex: "1 1 260px", fontSize: 13.5 }}>{t(lang, "laser_rebootAsk")}</span>
                <button type="button" className="sc-btn" disabled={busy} onClick={() => setAsking(false)}>{t(lang, "cancel")}</button>
                <button type="button" className="sc-btn primary" disabled={busy} onClick={reboot}>{t(lang, busy ? "laser_rebooting" : "laser_rebootYes")}</button>
              </>
            ) : (
              <button type="button" className="sc-btn" disabled={info.runState !== "online"} onClick={() => { setErr(null); setAsking(true); }}>
                {t(lang, "laser_reboot")}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

"use client";
import { formatBDT } from "@isp/domain";
import { useEffect, useState } from "react";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { t } from "../../lib/i18n";

interface ReportPayload {
  from: string;
  to: string;
  summary: {
    grandTotalPaisa: number;
    grandCount: number;
    cash: { totalPaisa: number; count: number };
    gateway: { totalPaisa: number; count: number };
    paySystem: { totalPaisa: number; count: number };
  };
  cashByEmployee: { collectorId: string | null; collectorName: string; totalPaisa: number; count: number }[];
  gatewayByProvider: { provider: string; totalPaisa: number; count: number }[];
  paySystemByProvider: { provider: string; totalPaisa: number; count: number }[];
  paySystemByNumber: { receivingNumber: string; label: string; totalPaisa: number; matchedCount: number }[];
  transactions: {
    id: string;
    receivedAt: string;
    clientName: string;
    pppoeUsername: string;
    amountPaisa: number;
    source: string;
    method: string;
    receivingNumber: string | null;
    trxId: string | null;
    collectorName: string | null;
    receivedBy?: { name: string; role: string; panel: string } | null;
  }[];
}

export default function ReportsPage() {
  const { lang } = useAppShell();
  const [data, setData] = useState<ReportPayload | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [source, setSource] = useState<"" | "cash" | "gateway" | "pay_system">("");
  const [provider, setProvider] = useState("");
  const [receivingNumber, setReceivingNumber] = useState("");

  const load = (f = from, tDate = to, s = source, p = provider, rn = receivingNumber) => {
    const params = new URLSearchParams();
    if (f) params.set("from", f);
    if (tDate) params.set("to", tDate);
    if (s) params.set("source", s);
    if (p) params.set("provider", p);
    if (rn) params.set("receivingNumber", rn);
    api<ReportPayload>(`/v1/merchant/reports/total-collection?${params}`)
      .then((r) => {
        setData(r);
        if (!from) setFrom(r.from);
        if (!to) setTo(r.to);
      })
      .catch(() => {});
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (from && to) load(from, to, source, provider, receivingNumber);
  }, [from, to, source, provider, receivingNumber]);

  const exportCsvUrl = () => {
    const base = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8787";
    const params = new URLSearchParams({ export: "csv" });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (source) params.set("source", source);
    if (provider) params.set("provider", provider);
    if (receivingNumber) params.set("receivingNumber", receivingNumber);
    return `${base}/v1/merchant/reports/total-collection?${params}`;
  };

  return (
    <Shell>
      <div className="toolbar" style={{ alignItems: "center" }}>
        <div style={{ width: 150 }}><DateInput value={from} onChange={setFrom} /></div>
        <div style={{ width: 150 }}><DateInput value={to} onChange={setTo} /></div>
        <select value={source} onChange={(e) => { setSource(e.target.value as "" | "cash" | "gateway" | "pay_system"); setProvider(""); setReceivingNumber(""); }}>
          <option value="">{t(lang, "allSourcesOption")}</option>
          <option value="cash">{t(lang, "cashOption")}</option>
          <option value="gateway">{t(lang, "gatewayOption")}</option>
          <option value="pay_system">{t(lang, "paySystemOption")}</option>
        </select>
        {source === "gateway" && (
          <select value={provider} onChange={(e) => setProvider(e.target.value)}>
            <option value="">{t(lang, "allGatewaysOption")}</option>
            <option value="bkash">bKash</option>
            <option value="sslcommerz">SSLCommerz</option>
            <option value="shurjopay">ShurjoPay</option>
          </select>
        )}
        <a className="sc-btn" href={exportCsvUrl()} target="_blank" rel="noreferrer">{t(lang, "exportCsvBtn")}</a>
        <a className="sc-btn" href={`${process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8787"}/v1/merchant/reports/btrc-export`} target="_blank" rel="noreferrer">{t(lang, "btrcExportBtn")}</a>
      </div>

      {data && (
        <>
          <div className="stats">
            <div className="stat clickable" onClick={() => { setSource(""); setProvider(""); setReceivingNumber(""); }}>
              <div className="label">{t(lang, "grandTotalLabel")} ({data.summary.grandCount})</div>
              <div className="num">{formatBDT(data.summary.grandTotalPaisa)}</div>
            </div>
            <div className="stat clickable" onClick={() => setSource("cash")}>
              <div className="label">{t(lang, "cashTotalLabel")} ({data.summary.cash.count})</div>
              <div className="num">{formatBDT(data.summary.cash.totalPaisa)}</div>
            </div>
            <div className="stat clickable" onClick={() => setSource("gateway")}>
              <div className="label">{t(lang, "gatewayTotalLabel")} ({data.summary.gateway.count})</div>
              <div className="num">{formatBDT(data.summary.gateway.totalPaisa)}</div>
            </div>
            <div className="stat clickable" onClick={() => setSource("pay_system")}>
              <div className="label">{t(lang, "paySystemTotalLabel")} ({data.summary.paySystem.count})</div>
              <div className="num">{formatBDT(data.summary.paySystem.totalPaisa)}</div>
            </div>
          </div>

          {source === "cash" && (
            <div className="card" style={{ marginBottom: 16 }}>
              <h3>{t(lang, "cashPerEmpTitle")}</h3>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>{t(lang, "employeeCol")}</th><th>{t(lang, "countCol")}</th><th>{t(lang, "totalLabel")}</th></tr></thead>
                  <tbody>
                    {data.cashByEmployee.map((e, i) => (
                      <tr key={i}><td>{e.collectorName}</td><td>{e.count}</td><td>{formatBDT(e.totalPaisa)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {source === "gateway" && (
            <div className="card" style={{ marginBottom: 16 }}>
              <h3>{t(lang, "gatewayBreakdownTitle")}</h3>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>{t(lang, "providerCol")}</th><th>{t(lang, "countCol")}</th><th>{t(lang, "totalLabel")}</th></tr></thead>
                  <tbody>
                    {data.gatewayByProvider.map((g) => (
                      <tr key={g.provider}><td>{g.provider}</td><td>{g.count}</td><td>{formatBDT(g.totalPaisa)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {source === "pay_system" && (
            <div className="card" style={{ marginBottom: 16 }}>
              <h3>{t(lang, "paySystemBreakdownTitle")}</h3>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>{t(lang, "receivingNumberCol")}</th><th>{t(lang, "labelCol")}</th><th>{t(lang, "countCol")}</th><th>{t(lang, "totalLabel")}</th></tr></thead>
                  <tbody>
                    {data.paySystemByNumber.map((n) => (
                      <tr key={n.receivingNumber} style={{ cursor: "pointer" }} onClick={() => setReceivingNumber(n.receivingNumber)}>
                        <td>{n.receivingNumber}</td><td>{n.label || "—"}</td><td>{n.matchedCount}</td><td>{formatBDT(n.totalPaisa)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="card">
            <h3>{t(lang, "transactionsTitle")}</h3>
            <div className="table-wrap">
              <table>
                <thead><tr><th>{t(lang, "dateCol")}</th><th>{t(lang, "clientNameCol")}</th><th>PPPoE</th><th>{t(lang, "methodCol")}</th><th>{t(lang, "receivedByCol")}</th><th>{t(lang, "trxIdLabel")}</th><th>{t(lang, "amountTakaLabel")}</th></tr></thead>
                <tbody>
                  {data.transactions.map((tr) => (
                    <tr key={tr.id}>
                      <td>{new Date(tr.receivedAt).toLocaleString(lang === "bn" ? "bn-BD" : "en-GB")}</td>
                      <td>{tr.clientName}</td>
                      <td>{tr.pppoeUsername}</td>
                      <td>{tr.method}</td>
                      <td>
                        {tr.receivedBy
                          ? `${tr.receivedBy.name} (${tr.receivedBy.role} · ${tr.receivedBy.panel})`
                          : (tr.receivingNumber ?? tr.collectorName ?? "—")}
                      </td>
                      <td>{tr.trxId ?? "—"}</td>
                      <td>{formatBDT(tr.amountPaisa)}</td>
                    </tr>
                  ))}
                  {data.transactions.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </Shell>
  );
}

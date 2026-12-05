"use client";
import { formatBDT } from "@isp/domain";
import { useEffect, useState } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";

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
  transactions: { id: string; receivedAt: string; clientName: string; pppoeUsername: string; amountPaisa: number; source: string; method: string; receivingNumber: string | null; trxId: string | null; collectorName: string | null }[];
}

export default function ReportsPage() {
  const [data, setData] = useState<ReportPayload | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [source, setSource] = useState<"" | "cash" | "gateway" | "pay_system">("");
  const [provider, setProvider] = useState("");
  const [receivingNumber, setReceivingNumber] = useState("");

  const load = (f = from, t = to, s = source, p = provider, rn = receivingNumber) => {
    const params = new URLSearchParams();
    if (f) params.set("from", f);
    if (t) params.set("to", t);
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
      <div className="toolbar">
        <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        <select value={source} onChange={(e) => { setSource(e.target.value as "" | "cash" | "gateway" | "pay_system"); setProvider(""); setReceivingNumber(""); }}>
          <option value="">All Sources</option>
          <option value="cash">Cash</option>
          <option value="gateway">Payment Gateway</option>
          <option value="pay_system">Pay System</option>
        </select>
        {source === "gateway" && (
          <select value={provider} onChange={(e) => setProvider(e.target.value)}>
            <option value="">All Gateways</option>
            <option value="bkash">bKash</option>
            <option value="sslcommerz">SSLCommerz</option>
            <option value="shurjopay">ShurjoPay</option>
          </select>
        )}
        <a className="sc-btn" href={exportCsvUrl()} target="_blank" rel="noreferrer">Export Excel (CSV)</a>
      </div>

      {data && (
        <>
          <div className="stats">
            <div className="stat clickable" onClick={() => { setSource(""); setProvider(""); setReceivingNumber(""); }}>
              <div className="label">Total Collection ({data.summary.grandCount})</div>
              <div className="num">{formatBDT(data.summary.grandTotalPaisa)}</div>
            </div>
            <div className="stat clickable" onClick={() => setSource("cash")}>
              <div className="label">Cash ({data.summary.cash.count})</div>
              <div className="num">{formatBDT(data.summary.cash.totalPaisa)}</div>
            </div>
            <div className="stat clickable" onClick={() => setSource("gateway")}>
              <div className="label">Gateway ({data.summary.gateway.count})</div>
              <div className="num">{formatBDT(data.summary.gateway.totalPaisa)}</div>
            </div>
            <div className="stat clickable" onClick={() => setSource("pay_system")}>
              <div className="label">Pay System ({data.summary.paySystem.count})</div>
              <div className="num">{formatBDT(data.summary.paySystem.totalPaisa)}</div>
            </div>
          </div>

          {source === "cash" && (
            <div className="card" style={{ marginBottom: 16 }}>
              <h3>Cash — Per-Employee Report</h3>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Employee</th><th>Count</th><th>Total</th></tr></thead>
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
              <h3>Gateway — Per-Provider Report</h3>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Provider</th><th>Count</th><th>Total</th></tr></thead>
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
              <h3>Pay System — Per Receiving Number</h3>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Number</th><th>Label</th><th>Matched Count</th><th>Total</th></tr></thead>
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
            <h3>Transactions</h3>
            <div className="table-wrap">
              <table>
                <thead><tr><th>Date</th><th>Client</th><th>PPPoE</th><th>Source</th><th>Method</th><th>Number / Collector</th><th>TrxID</th><th>Amount</th></tr></thead>
                <tbody>
                  {data.transactions.map((t) => (
                    <tr key={t.id}>
                      <td>{new Date(t.receivedAt).toLocaleString()}</td>
                      <td>{t.clientName}</td>
                      <td>{t.pppoeUsername}</td>
                      <td>{t.source}</td>
                      <td>{t.method}</td>
                      <td>{t.receivingNumber ?? t.collectorName ?? "—"}</td>
                      <td>{t.trxId ?? "—"}</td>
                      <td>{formatBDT(t.amountPaisa)}</td>
                    </tr>
                  ))}
                  {data.transactions.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>No transactions found.</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </Shell>
  );
}

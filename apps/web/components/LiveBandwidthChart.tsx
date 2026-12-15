"use client";
import { useEffect, useState } from "react";
import { formatBytes, formatNum, formatRateBps } from "../lib/format";
import { t, type Lang } from "../lib/i18n";

interface LiveSample {
  ts: string;
  rxBps: number;
  txBps: number;
}

interface StreamPayload {
  ts: string;
  hasLiveData: boolean;
  sessionCount: number;
  rxBps: number | null;
  txBps: number | null;
  totalUploadBytes: number;
  totalDownloadBytes: number;
}

const API_BASE =
  process.env.NEXT_PUBLIC_API_URL ??
  (typeof window !== "undefined"
    ? `${window.location.protocol}//${window.location.hostname}:8787`
    : "http://localhost:8787");

export function LiveBandwidthChart({ clientId, lang }: { clientId?: string | null; lang: Lang }) {
  const [latest, setLatest] = useState<StreamPayload | null>(null);
  const [samples, setSamples] = useState<LiveSample[]>([]);

  useEffect(() => {
    setLatest(null);
    setSamples([]);
    const qs = clientId ? `?clientId=${encodeURIComponent(clientId)}` : "";
    const es = new EventSource(`${API_BASE}/v1/merchant/bandwidth/live-stream${qs}`, { withCredentials: true });
    const handle = (ev: MessageEvent) => {
      try {
        const d = JSON.parse(ev.data) as StreamPayload;
        setLatest(d);
        if (d.hasLiveData) {
          setSamples((prev) => [...prev.slice(-29), { ts: d.ts, rxBps: d.rxBps ?? 0, txBps: d.txBps ?? 0 }]);
        }
      } catch { /* ignore malformed frame */ }
    };
    es.addEventListener("bandwidth", handle as EventListener);
    return () => {
      es.close();
    };
  }, [clientId]);

  if (!latest || !latest.hasLiveData) {
    return (
      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <h3 style={{ margin: 0 }}>{t(lang, "liveSseTitle")}</h3>
          <span className="pill gray">{t(lang, "bwNoLiveData")}</span>
        </div>
        <p style={{ color: "var(--muted)", marginTop: 8, marginBottom: 0 }}>{t(lang, "bwNoLiveData")}</p>
      </div>
    );
  }

  const maxBps = Math.max(1000, ...samples.map((s) => Math.max(s.rxBps, s.txBps)));
  const w = 520;
  const h = 110;
  const toPoints = (key: "rxBps" | "txBps") =>
    samples
      .map((s, idx) => {
        const x = samples.length <= 1 ? w : (idx / (samples.length - 1)) * w;
        const y = h - 6 - ((s[key] / maxBps) * (h - 14));
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

  return (
    <div className="card" style={{ marginBottom: 16, borderColor: "var(--green-600)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <h3 style={{ margin: 0 }}>{t(lang, "liveSseTitle")}</h3>
          <span className="pill green">{t(lang, "liveStreamActiveBadge")} ({formatNum(latest.sessionCount, lang)})</span>
        </div>
        <div style={{ display: "flex", gap: 14, fontSize: 12.5, flexWrap: "wrap" }}>
          <span style={{ color: "var(--green-600)", fontWeight: 700 }}>
            ↓ {t(lang, "downloadLabel")}: {formatRateBps(latest.rxBps, lang)}
          </span>
          <span style={{ color: "#3b82f6", fontWeight: 700 }}>
            ↑ {t(lang, "uploadLabel")}: {formatRateBps(latest.txBps, lang)}
          </span>
          <span style={{ color: "var(--muted)" }}>
            {t(lang, "liveCounterTotalsLabel")}: ↓ {formatBytes(latest.totalDownloadBytes, lang)} · ↑ {formatBytes(latest.totalUploadBytes, lang)}
          </span>
        </div>
      </div>

      {samples.length > 0 && (
        <svg viewBox={`0 0 ${w} ${h}`} style={{ width: "100%", height: 120, marginTop: 10, background: "var(--surface2)", borderRadius: 8 }}>
          <polyline fill="none" stroke="#16a34a" strokeWidth="2.5" points={toPoints("rxBps")} />
          <polyline fill="none" stroke="#3b82f6" strokeWidth="2" points={toPoints("txBps")} />
        </svg>
      )}
    </div>
  );
}

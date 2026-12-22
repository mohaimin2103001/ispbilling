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

function SingleSpeedChart({
  title,
  rateText,
  samples,
  valueKey,
  stroke,
  fillId,
  lang,
}: {
  title: string;
  rateText: string;
  samples: LiveSample[];
  valueKey: "rxBps" | "txBps";
  stroke: string;
  fillId: string;
  lang: Lang;
}) {
  const maxBps = Math.max(1000, ...samples.map((s) => s[valueKey]));
  const maxKbps = Math.ceil(maxBps / 1000);
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((r) => Math.round(maxKbps * r));
  const w = 640;
  const h = 150;
  const padL = 44;
  const padR = 14;
  const padT = 14;
  const padB = 24;
  const innerW = w - padL - padR;
  const innerH = h - padT - padB;

  const coords = samples.map((s, idx) => {
    const x = samples.length <= 1 ? padL + innerW : padL + (idx / (samples.length - 1)) * innerW;
    const y = padT + innerH - (s[valueKey] / maxBps) * innerH;
    return { x, y, ts: s.ts };
  });

  const linePoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
  const areaPath =
    coords.length > 0
      ? `M ${coords[0]!.x.toFixed(1)},${(padT + innerH).toFixed(1)} L ${coords
          .map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`)
          .join(" L ")} L ${coords[coords.length - 1]!.x.toFixed(1)},${(padT + innerH).toFixed(1)} Z`
      : "";

  const fmtTime = (iso: string) => {
    try {
      return new Date(iso).toLocaleTimeString(lang === "bn" ? "bn-BD" : "en-US", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      return "";
    }
  };

  const labelStep = Math.max(1, Math.ceil(coords.length / 5));

  return (
    <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: "10px 12px", background: "var(--surface)", marginTop: 10 }}>
      <div style={{ textAlign: "center", fontWeight: 700, fontSize: 13, marginBottom: 4 }}>
        {title} (<span style={{ color: stroke }}>{rateText}</span>)
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: "100%", height: 155, display: "block" }}>
        <defs>
          <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity="0.28" />
            <stop offset="100%" stopColor={stroke} stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {yTicks.map((val, i) => {
          const y = padT + innerH - (i / (yTicks.length - 1)) * innerH;
          return (
            <g key={i}>
              <line x1={padL} y1={y} x2={w - padR} y2={y} stroke="var(--line)" strokeWidth="1" />
              <text x={padL - 6} y={y + 3.5} textAnchor="end" fontSize="9.5" fill="var(--muted)">
                {formatNum(val, lang)}
              </text>
            </g>
          );
        })}

        <text
          x={12}
          y={padT + innerH / 2}
          textAnchor="middle"
          fontSize="9.5"
          fill="var(--muted)"
          transform={`rotate(-90 12 ${padT + innerH / 2})`}
        >
          Kbps
        </text>

        {coords.length > 0 && (
          <>
            <path d={areaPath} fill={`url(#${fillId})`} />
            <polyline fill="none" stroke={stroke} strokeWidth="2.2" strokeLinejoin="round" points={linePoints} />
            {coords.map((c, idx) => (
              <g key={idx}>
                <circle cx={c.x} cy={c.y} r="3" fill={stroke} />
                {(idx % labelStep === 0 || idx === coords.length - 1) && (
                  <text x={c.x} y={h - 6} textAnchor="middle" fontSize="9" fill="var(--muted)">
                    {fmtTime(c.ts)}
                  </text>
                )}
              </g>
            ))}
          </>
        )}
      </svg>
    </div>
  );
}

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

  return (
    <div className="card" style={{ marginBottom: 16, borderColor: "var(--green-600)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <h3 style={{ margin: 0 }}>{t(lang, "liveSseTitle")}</h3>
          <span className="pill green">{t(lang, "liveStreamActiveBadge")} ({formatNum(latest.sessionCount, lang)})</span>
        </div>
        <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
          {t(lang, "liveCounterTotalsLabel")}: ↓ {formatBytes(latest.totalDownloadBytes, lang)} · ↑ {formatBytes(latest.totalUploadBytes, lang)}
        </div>
      </div>

      <SingleSpeedChart
        title={lang === "bn" ? "ডাউনলোড স্পিড" : "Download Speed"}
        rateText={formatRateBps(latest.rxBps, lang)}
        samples={samples}
        valueKey="rxBps"
        stroke="#14b8a6"
        fillId={`dl-grad-${clientId ?? "all"}`}
        lang={lang}
      />

      <SingleSpeedChart
        title={lang === "bn" ? "আপলোড স্পিড" : "Upload Speed"}
        rateText={formatRateBps(latest.txBps, lang)}
        samples={samples}
        valueKey="txBps"
        stroke="#f43f5e"
        fillId={`ul-grad-${clientId ?? "all"}`}
        lang={lang}
      />
    </div>
  );
}

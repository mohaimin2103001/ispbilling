"use client";
import { useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { errText } from "../lib/errors";
import { t, type Lang } from "../lib/i18n";
import { Icon } from "./Icon";

export function AiAssistantWidget({
  lang,
  allowed,
}: {
  lang: Lang;
  allowed: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<{ role: "user" | "bot"; text: string }[]>([]);

  if (!allowed) return null;

  async function ask(e: FormEvent) {
    e.preventDefault();
    const q = question.trim();
    if (!q || busy) return;
    setMessages((prev) => [...prev, { role: "user", text: q }]);
    setQuestion("");
    setBusy(true);
    try {
      const res = await api<{ answer: string; isDemoScripted?: boolean }>("/v1/merchant/ai-assistant/ask", {
        method: "POST",
        json: { question: q },
      });
      setMessages((prev) => [...prev, { role: "bot", text: res.answer }]);
    } catch (ex) {
      setMessages((prev) => [
        ...prev,
        { role: "bot", text: errText(lang, ex) },
      ]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ position: "fixed", bottom: 18, right: 18, zIndex: 85 }}>
      {open && (
        <div
          className="card"
          style={{
            width: "min(360px, 92vw)",
            height: 430,
            display: "flex",
            flexDirection: "column",
            padding: 12,
            marginBottom: 10,
            boxShadow: "0 12px 32px rgba(0,0,0,0.22)",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingBottom: 8, borderBottom: "1px solid var(--line)" }}>
            <div>
              <strong style={{ fontSize: 14 }}>{t(lang, "aiAssistantTitle")}</strong>
              <div style={{ fontSize: 11, color: "var(--muted)" }}>{t(lang, "aiDemoBadge")}</div>
            </div>
            <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setOpen(false)} aria-label={t(lang, "cancel")}>×</button>
          </div>

          <div style={{ flex: 1, overflowY: "auto", padding: "10px 0", display: "grid", gap: 8, alignContent: "start" }}>
            {messages.length === 0 && (
              <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                {lang === "bn"
                  ? "বিলিং, MikroTik, OLT, Telegram বা ভাউচার সম্পর্কে প্রশ্ন করুন।"
                  : "Ask about AutoNovaQ billing, MikroTik, OLT, Telegram alerts, or offer vouchers."}
              </div>
            )}
            {messages.map((m, idx) => (
              <div
                key={idx}
                style={{
                  alignSelf: m.role === "user" ? "end" : "start",
                  background: m.role === "user" ? "var(--btn)" : "var(--surface2)",
                  color: m.role === "user" ? "var(--btn-ink)" : "inherit",
                  borderRadius: 10,
                  padding: "8px 10px",
                  fontSize: 12.5,
                  whiteSpace: "pre-wrap",
                }}
              >
                {m.text}
              </div>
            ))}
          </div>

          <form onSubmit={ask} style={{ display: "flex", gap: 6, paddingTop: 8, borderTop: "1px solid var(--line)" }}>
            <input
              style={{ flex: 1 }}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder={t(lang, "aiAskPlaceholder")}
            />
            <button type="submit" className="sc-btn primary" disabled={busy || !question.trim()}>
              {busy ? "…" : t(lang, "sendBtn")}
            </button>
          </form>
        </div>
      )}

      <button
        type="button"
        className="sc-btn primary"
        style={{
          borderRadius: 999,
          width: 48,
          height: 48,
          padding: 0,
          fontSize: 20,
          boxShadow: "0 6px 18px rgba(0,0,0,0.2)",
        }}
        title={t(lang, "aiAssistantTitle")}
        aria-label={t(lang, "aiAssistantTitle")}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="help" size={22} />
      </button>
    </div>
  );
}

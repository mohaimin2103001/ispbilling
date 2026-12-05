"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { BrandMark, BrandWordmark } from "../../components/BrandMark";
import { api } from "../../lib/api";

export default function LoginPage() {
  const router = useRouter();
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setErr(null);
    try {
      await api("/v1/auth/login", { method: "POST", json: { email: f.get("email"), password: f.get("password") } });
      router.replace("/");
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <div className="login-brand">
        <BrandMark size={64} />
        <BrandWordmark large />
      </div>
      <form className="login-card" onSubmit={onSubmit}>
        <h2>লগইন</h2>
        <p style={{ color: "var(--muted)", margin: 0 }}>ISP Billing প্যানেলে প্রবেশ করুন</p>
        <label htmlFor="email">ইমেইল</label>
        <input id="email" name="email" type="email" autoComplete="username" required />
        <label htmlFor="password">পাসওয়ার্ড</label>
        <input id="password" name="password" type="password" autoComplete="current-password" required />
        {err && <div className="error" style={{ marginTop: 14 }}>{err}</div>}
        <button type="submit" disabled={busy}>{busy ? "…" : "প্রবেশ করুন"}</button>
      </form>
    </div>
  );
}

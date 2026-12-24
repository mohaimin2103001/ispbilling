"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, ApiError } from "../lib/api";
import { errText } from "../lib/errors";
import { formatDateTime, formatNum } from "../lib/format";
import { t, type DictKey, type Lang } from "../lib/i18n";
import { SAAS } from "../lib/i18n-saas";
import { Wordmark } from "./BrandMark";
import { Icon, type IconName } from "./Icon";
import { useAppShell } from "./Shell";
import { LangTheme } from "./SiteShell";
import { PasswordField } from "./ui";
import { TableBox } from "./TableBox";

export interface Admin {
  id: string;
  email: string;
  name: string;
  role: string;
  abilities: string[];
  mustChangePassword: boolean;
}

const Ctx = createContext<Admin | null>(null);
export const useAdmin = () => useContext(Ctx)!;

const NAV: [href: string, icon: IconName, key: DictKey, ability?: string][] = [
  ["/admin/", "dashboard", "a_overview"],
  ["/admin/merchants/", "store", "a_merchants"],
  ["/admin/payments/", "billing", "a_payments"],
  ["/admin/support/", "help", "a_support"],
  ["/admin/search/", "search", "a_search"],
  ["/admin/activity/", "activity", "a_activity"],
  ["/admin/announcements/", "megaphone", "a_announcements"],
  ["/admin/plans/", "plan", "a_plans"],
  ["/admin/messaging/", "sms", "am_nav"],
  ["/admin/team/", "team", "a_team", "team"],
  ["/admin/system/", "system", "a_system"],
  ["/admin/audit/", "schedule", "a_audit"],
];

export function AdminRoot({ children }: { children: ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const { lang } = useAppShell();
  const [admin, setAdmin] = useState<Admin | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const isLogin = path.startsWith("/admin/login");

  const load = () =>
    api<Admin>("/v1/platform/me")
      .then((a) => (setAdmin(a), setErr(null)))
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) router.replace("/admin/login/");
        else setErr(errText(lang, e));
      });
  // Asked again on every screen, so a finished session goes to sign-in instead of showing broken pages.
  useEffect(() => {
    if (!isLogin) void load();
    setOpen(false);
  }, [path]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (isLogin) return children;
  if (!admin) return <div className="empty" role="status">{err ?? t(lang, "a_loading")}{err && <p><button type="button" className="sc-btn" onClick={() => void load()}>{t(lang, "s_retry")}</button></p>}</div>;
  if (admin.mustChangePassword) return <FirstPassword lang={lang} onDone={load} />;

  const signOut = async () => {
    await api("/v1/platform/logout", { method: "POST" }).catch(() => {});
    setAdmin(null);
    router.replace("/admin/login/");
  };
  return (
    <Ctx.Provider value={admin}>
      <div className="app">
        <button type="button" className={`nav-scrim${open ? " open" : ""}`} aria-label={t(lang, "a_close")} tabIndex={open ? 0 : -1} onClick={() => setOpen(false)} />
        <aside className={`sidebar${open ? " mobile-open" : ""}`}>
          <nav className="nav">
            <div className="nav-title">{t(lang, "a_console")}</div>
            {NAV.filter(([, , , need]) => !need || admin.abilities.includes(need)).map(([href, icon, key]) => (
              <Link key={href} href={href} className={`nav-item${path === href || (href === "/admin/merchants/" && path === "/admin/merchant/") ? " active" : ""}`}>
                <Icon name={icon} /><span className="nav-label">{t(lang, key)}</span>
              </Link>
            ))}
          </nav>
        </aside>
        <div className="main">
          <header className="topbar">
            <button type="button" className="icon-btn admin-menu" onClick={() => setOpen(!open)} aria-label={t(lang, "s_menu")} aria-expanded={open}><Icon name="menu" /></button>
            <Link href="/admin/" className="wordmark"><Wordmark size={26} /></Link>
            <div className="topbar-right">
              <LangTheme />
              <span className="hide-sm" style={{ lineHeight: 1.2, textAlign: "right" }}>
                <strong style={{ display: "block", fontWeight: 600 }}>{admin.name}</strong>
                <span className="hint">{t(lang, `a_role_${admin.role}` as DictKey)}</span>
              </span>
              <button type="button" className="sc-btn" onClick={() => void signOut()}>{t(lang, "a_signOut")}</button>
            </div>
          </header>
          <main className="content">{children}</main>
        </div>
      </div>
    </Ctx.Provider>
  );
}

function FirstPassword({ lang, onDone }: { lang: Lang; onDone: () => Promise<void> }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [err, setErr] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    try {
      await api("/v1/platform/password", { method: "POST", json: { current, next } });
      await onDone();
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  }
  return (
    <main className="auth-form" style={{ padding: "12vh 20px" }}>
      <h2>{t(lang, "a_changePw")}</h2>
      <p>{t(lang, "a_changePwSub")}</p>
      <form className="form" onSubmit={submit}>
        <label htmlFor="cur">{t(lang, "a_currentPw")}<PasswordField id="cur" value={current} onChange={setCurrent} lang={lang} autoComplete="current-password" /></label>
        <label htmlFor="nxt">{t(lang, "a_newPw")}<PasswordField id="nxt" value={next} onChange={setNext} lang={lang} autoComplete="new-password" minLength={12} /></label>
        {err && <div className="error" role="alert">{err}</div>}
        <button type="submit" className="sc-btn primary big">{t(lang, "s_resetSave")}</button>
      </form>
    </main>
  );
}

const STATE_COLOR: Record<string, string> = { free: "gray", trial: "blue", trial_ended: "amber", active: "green", grace: "amber", expired: "red", suspended: "red" };
export function StatePill({ state, lang }: { state: string; lang: Lang }) {
  return <span className={`pill ${STATE_COLOR[state] ?? "gray"}`}>{`p_state_${state}` in SAAS ? t(lang, `p_state_${state}` as DictKey) : state}</span>;
}
export const PAY_COLOR: Record<string, string> = { pending: "amber", paid: "green", rejected: "red" };
export const payLabel = (lang: Lang, s: string) => (`a_${s}` in SAAS ? t(lang, `a_${s}` as DictKey) : s);
export const methodLabel = (lang: Lang, m: string | null) => (m === "bank" ? t(lang, "p_bank") : m === "bkash" ? "bKash" : m === "nagad" ? "Nagad" : (m ?? "—"));

/** "payment.approved" → "payment approved": log names stay in English, as in the merchant's own log. */
export const actionName = (a: string) => a.replace(/[._]/g, " ");

/** The short facts of a log entry; nested parts are left to the full record. */
export function Detail({ value, lang }: { value: unknown; lang: Lang }) {
  if (!value || typeof value !== "object") return <>—</>;
  const parts = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== "")
    .slice(0, 5)
    .map(([k, v]) => {
      const label = k.replace(/([A-Z])/g, " $1").toLowerCase();
      if (/paisa$/i.test(k) && Number.isFinite(Number(v))) return `${label.replace(/\s?paisa$/, "")}: ৳${formatNum((Number(v) / 100).toLocaleString("en-IN"), lang)}`;
      return `${label}: ${typeof v === "object" ? JSON.stringify(v).slice(0, 80) : String(v).slice(0, 80)}`;
    });
  return <span className="hint">{parts.join(" · ") || "—"}</span>;
}

export interface LogRow {
  id: number;
  action: string;
  createdAt: string;
  tenantId: string | null;
  tenantName: string | null;
  who: string | null;
  detail: unknown;
}

/** Newest first, 50 at a time. Used for merchant activity and for our own audit log. */
export function LogTable({ path, lang, showMerchant, filter = "" }: { path: "activity" | "audit"; lang: Lang; showMerchant: boolean; filter?: string }) {
  const [rows, setRows] = useState<LogRow[] | null>(null);
  const [more, setMore] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const load = async (before?: number) => {
    try {
      const r = await api<{ items: Record<string, unknown>[] }>(`/v1/platform/${path}?${filter}${before ? `&before=${before}` : ""}`);
      const items = r.items.map((x) => ({
        id: x.id as number, action: x.action as string, createdAt: x.createdAt as string, tenantId: (x.tenantId as string) ?? null, tenantName: (x.tenantName as string) ?? null,
        who: ((x.actorName ?? x.adminName) as string) ?? null, detail: x.diff ?? x.detail,
      }));
      setRows((prev) => (before && prev ? [...prev, ...items] : items));
      setMore(items.length === 50);
      setErr(null);
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  useEffect(() => {
    const id = setTimeout(() => void load(), 200);
    return () => clearTimeout(id);
  }, [path, filter]);
  if (err) return <div className="error">{err}</div>;
  if (!rows) return <div className="empty">{t(lang, "a_loading")}</div>;
  if (!rows.length) return <div className="card empty">{t(lang, "a_nothing")}</div>;
  return (
    <>
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "a_colTime")}</th>{showMerchant && <th>{t(lang, "a_colMerchant")}</th>}<th>{t(lang, "a_colWho")}</th><th>{t(lang, "a_colAction")}</th><th>{t(lang, "a_colDetail")}</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td style={{ whiteSpace: "nowrap" }}>{formatDateTime(r.createdAt, lang)}</td>
                {showMerchant && <td>{r.tenantId ? <Link href={`/admin/merchant/?id=${r.tenantId}`}>{r.tenantName}</Link> : "—"}</td>}
                <td>{r.who ?? t(lang, "a_system_actor")}</td>
                <td>{actionName(r.action)}</td>
                <td><Detail value={r.detail} lang={lang} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableBox>
      {more && <div className="pager"><button type="button" className="sc-btn" onClick={() => void load(rows.at(-1)!.id)}>{t(lang, "a_more")}</button></div>}
    </>
  );
}

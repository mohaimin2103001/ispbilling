"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useAppShell } from "../../../components/Shell";
import { formatNum } from "../../../lib/format";
import { t } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";

interface Hits {
  merchants: { id: string; name: string; slug: string }[];
  users: { id: string; name: string; email: string; role: string; tenantId: string; tenantName: string }[];
  clients: { id: string; name: string; code: string; pppoeUsername: string; phone: string | null; tenantId: string; tenantName: string }[];
}

export default function AdminSearch() {
  const { lang } = useAppShell();
  const [q, setQ] = useState("");
  const [asked, setAsked] = useState("");
  useEffect(() => {
    const id = setTimeout(() => setAsked(q.trim()), 250);
    return () => clearTimeout(id);
  }, [q]);
  const { data, error } = useApi<Hits>(asked.length >= 2 ? `/v1/platform/search?q=${encodeURIComponent(asked)}` : null);
  const none = data && !data.merchants.length && !data.users.length && !data.clients.length;
  return (
    <>
      <div className="page-head"><div><h1>{t(lang, "a_search")}</h1><p>{t(lang, "a_searchHint")}</p></div></div>
      <div className="toolbar"><input type="search" autoFocus value={q} onChange={(e) => setQ(e.target.value)} aria-label={t(lang, "a_searchHint")} style={{ maxWidth: 620, minHeight: 46, fontSize: 16 }} /></div>
      {error && <div className="error">{error}</div>}
      {asked.length >= 2 && none && <div className="card empty">{t(lang, "a_nothing")}</div>}
      {asked.length >= 2 && data && !none && (
        <div className="grid-2">
          {data.merchants.length > 0 && <section className="card"><h3>{t(lang, "a_merchants")}</h3>{data.merchants.map((m) => <div key={m.id} className="line"><Link href={`/admin/merchant/?id=${m.id}`}>{m.name}</Link><code>{m.slug}</code></div>)}</section>}
          {data.users.length > 0 && <section className="card"><h3>{t(lang, "a_people")}</h3>{data.users.map((u) => <div key={u.id} className="line"><span>{u.name}<span className="hint" style={{ display: "block" }}>{u.email} · {u.role.replace(/_/g, " ")}</span></span><Link href={`/admin/merchant/?id=${u.tenantId}&tab=users`}>{u.tenantName}</Link></div>)}</section>}
          {data.clients.length > 0 && <section className="card"><h3>{t(lang, "a_tabClients")}</h3>{data.clients.map((c) => <div key={c.id} className="line"><span>{c.name}<span className="hint" style={{ display: "block" }}>{c.code} · {c.pppoeUsername}{c.phone ? ` · ${formatNum(c.phone, lang)}` : ""}</span></span><Link href={`/admin/merchant/?id=${c.tenantId}&tab=clients`}>{c.tenantName}</Link></div>)}</section>}
        </div>
      )}
    </>
  );
}

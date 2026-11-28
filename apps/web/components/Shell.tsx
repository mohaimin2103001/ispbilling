"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { api, ApiError, type Me } from "../lib/api";

interface NavEntry {
  label: string;
  href?: string; // undefined = not built yet
}

// Grouped like the approved demo; every module from the spec's §6.1 appears.
const GROUPS: { title: string; items: NavEntry[] }[] = [
  { title: "Overview", items: [{ label: "ড্যাশবোর্ড", href: "/" }, { label: "ক্লায়েন্ট", href: "/clients/" }, { label: "প্যাকেজ" }] },
  { title: "Network", items: [{ label: "MikroTik ও Sync" }, { label: "OLT / ONU" }, { label: "IP Log" }, { label: "ব্যান্ডউইথ" }] },
  { title: "Billing", items: [{ label: "বিলিং ও কালেকশন" }, { label: "Reports" }, { label: "Accounts" }] },
  { title: "Support & Comms", items: [{ label: "টিকেট" }, { label: "SMS" }] },
  { title: "Manage", items: [{ label: "রিসেলার" }, { label: "কর্মচারী" }, { label: "Inventory" }, { label: "HRM" }, { label: "Activity Log" }, { label: "Backup" }, { label: "সেটিংস" }] },
];

const TITLES: Record<string, string> = { "/": "ড্যাশবোর্ড", "/clients/": "ক্লায়েন্ট" };

export function Shell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);

  useEffect(() => {
    api<Me>("/v1/auth/me")
      .then(setMe)
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) router.replace("/login/");
      });
  }, [router]);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="logo-mark">I</div>
          <div>
            <h1>ISP Billing</h1>
            <p>{me ? me.name : "…"}</p>
          </div>
        </div>
        <nav className="nav">
          {GROUPS.map((g) => (
            <div key={g.title}>
              <div className="nav-group">{g.title}</div>
              {g.items.map((it) =>
                it.href ? (
                  <Link key={it.label} href={it.href} className={`nav-item${pathname === it.href ? " active" : ""}`}>
                    {it.label}
                  </Link>
                ) : (
                  <span key={it.label} className="nav-item soon" aria-disabled="true">
                    {it.label}
                    <span className="tag">শীঘ্রই</span>
                  </span>
                ),
              )}
            </div>
          ))}
        </nav>
      </aside>
      <div className="main">
        <header className="topbar">
          <h2>{TITLES[pathname] ?? "ISP Billing"}</h2>
          {/* Quick shortcuts from the spec; only wired actions are enabled. */}
          <div className="shortcuts">
            <Link className="sc-btn primary" href="/clients/">ক্লায়েন্ট যোগ</Link>
            <span className="sc-btn" aria-disabled="true">নতুন টিকেট</span>
            <span className="sc-btn" aria-disabled="true">বিল কালেকশন</span>
            <span className="sc-btn" aria-disabled="true">SMS পাঠান</span>
            <span className="sc-btn sync" aria-disabled="true">MikroTik Sync</span>
          </div>
        </header>
        <main className="content">{children}</main>
      </div>
    </div>
  );
}

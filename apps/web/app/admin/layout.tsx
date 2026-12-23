import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AdminRoot } from "../../components/AdminShell";

export const metadata: Metadata = { title: "Console", robots: { index: false, follow: false } };

export default function AdminLayout({ children }: { children: ReactNode }) {
  return <AdminRoot>{children}</AdminRoot>;
}

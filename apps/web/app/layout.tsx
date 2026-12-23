import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { AppShellRoot } from "../components/Shell";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "AutoNovaQ ISP | Billing and network management for ISPs in Bangladesh", template: "%s | AutoNovaQ ISP" },
  description: "Billing, bKash and Nagad payments, MikroTik, OLT, resellers and support in one place, in Bangla and English.",
};
export const viewport: Viewport = { themeColor: [{ media: "(prefers-color-scheme: light)", color: "#f6f6f6" }, { media: "(prefers-color-scheme: dark)", color: "#000000" }] };

/** Runs before the first paint, so a dark-theme or Bangla user never sees a flash of the other one. */
const EARLY = `try{var d=document.documentElement,h=localStorage.getItem("isp_theme"),l=localStorage.getItem("isp_lang");d.dataset.theme=h==="dark"?"dark":"light";if(l==="bn")d.lang="bn"}catch(e){}`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
        <link rel="alternate icon" type="image/png" href="/favicon.png" />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@400;500&family=Instrument+Serif&family=Noto+Sans+Bengali:wght@400;500;600;700&family=Noto+Serif+Bengali:wght@400;500&display=swap"
          rel="stylesheet"
        />
        <script dangerouslySetInnerHTML={{ __html: EARLY }} />
      </head>
      <body>
        <AppShellRoot>{children}</AppShellRoot>
      </body>
    </html>
  );
}

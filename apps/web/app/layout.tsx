import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AppShellRoot } from "../components/Shell";
import "./globals.css";

export const metadata: Metadata = { title: "AutoNovaQ ISP Billing", description: "AutoNovaQ ISP billing and network management" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
        <link rel="alternate icon" type="image/png" href="/favicon.png" />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Noto+Sans+Bengali:wght@400;500;600;700;800&family=Plus+Jakarta+Sans:wght@500;600;700;800&display=swap"
          rel="stylesheet"
        />
      </head>
      <body>
        <AppShellRoot>{children}</AppShellRoot>
      </body>
    </html>
  );
}

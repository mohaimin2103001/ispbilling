"use client";
import QRCode from "qrcode";
import { useEffect, useState } from "react";

export function QrCodeSvg({ value, size = 84 }: { value: string; size?: number }) {
  const [svg, setSvg] = useState<string>("");

  useEffect(() => {
    let active = true;
    QRCode.toString(value, {
      type: "svg",
      margin: 1,
      width: size,
      color: { dark: "#111827", light: "#ffffff" },
    })
      .then((out) => {
        if (active) setSvg(out);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [value, size]);

  if (!svg) return <div style={{ width: size, height: size, border: "1px dashed var(--line)" }} />;
  return (
    <div
      style={{ width: size, height: size, background: "#fff", borderRadius: 6, overflow: "hidden", flexShrink: 0 }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

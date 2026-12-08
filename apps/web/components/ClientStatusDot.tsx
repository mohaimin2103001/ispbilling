"use client";

export function ClientStatusDot({
  online,
  lang = "en",
}: {
  online?: boolean | null;
  lang?: "bn" | "en";
}) {
  if (online === undefined || online === null) return null;
  const label = online
    ? (lang === "bn" ? "অনলাইন" : "Online")
    : (lang === "bn" ? "অফলাইন" : "Offline");
  return (
    <span
      className={`status-dot ${online ? "online" : "offline"}`}
      title={label}
      aria-label={label}
    />
  );
}

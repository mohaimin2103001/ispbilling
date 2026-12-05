export function BrandMark({ size = 30 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className="brand-mark-svg"
    >
      <rect className="brand-badge" x="2" y="2" width="36" height="36" rx="10" />
      {/* Bold "A" monogram */}
      <path
        className="brand-letter"
        d="M11.5 30L18.2 10H21.8L28.5 30H24.3L22.9 25.4H17.1L15.7 30H11.5ZM18.1 22H21.9L20 15.6L18.1 22Z"
      />
      {/* Signal arc rising from the crossbar */}
      <path
        className="brand-arc"
        d="M15.8 18.4C18.2 16.2 21.8 16.2 24.2 18.4"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function BrandWordmark({ large = false }: { large?: boolean }) {
  return (
    <span className={large ? "brand-wordmark large" : "brand-wordmark"}>
      <span className="brand-line1">AutoNovaQ</span>
      <span className="brand-line2">ISP Billing</span>
    </span>
  );
}

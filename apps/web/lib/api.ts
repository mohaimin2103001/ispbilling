const BASE =
  process.env.NEXT_PUBLIC_API_URL ??
  (typeof window !== "undefined"
    ? `${window.location.protocol}//${window.location.hostname}:8787`
    : "http://localhost:8787");

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Browser session = HttpOnly cookie set by the API; we never touch the token in JS. */
export async function api<T>(path: string, init: RequestInit & { json?: unknown; idempotencyKey?: string } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  if (init.idempotencyKey) headers.set("idempotency-key", init.idempotencyKey);
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers,
    credentials: "include",
    body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
  });
  if (!res.ok) {
    const problem = (await res.json().catch(() => null)) as { title?: string } | null;
    throw new ApiError(res.status, problem?.title ?? res.statusText);
  }
  return (await res.json()) as T;
}

export async function apiText(path: string): Promise<string> {
  const res = await fetch(`${BASE}${path}`, { credentials: "include" });
  if (!res.ok) {
    const problem = (await res.json().catch(() => null)) as { title?: string } | null;
    throw new ApiError(res.status, problem?.title ?? res.statusText);
  }
  return res.text();
}

export interface Me {
  id: string;
  tenantId: string;
  branchId?: string | null;
  name: string;
  role: string;
  lang: "bn" | "en";
  theme: "dark" | "light";
  impersonatingFrom?: { id: string; name: string } | null;
  permissions: string[];
}

export const API_BASE =
  process.env.NEXT_PUBLIC_API_URL ??
  (typeof window !== "undefined"
    ? `${window.location.protocol}//${window.location.hostname}:8787`
    : "http://localhost:8787");
const BASE = API_BASE;

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string, public info?: { resource?: string; limit?: number; feature?: string; item?: string; unit?: string; have?: number; need?: number }) {
    super(message);
  }
}

interface ProblemPayload {
  code?: string;
  resource?: string;
  limit?: number;
  feature?: string;
  item?: string;
  unit?: string;
  have?: number;
  need?: number;
  title?: string;
  message?: string;
  error?: { message?: string; issues?: { path?: (string | number)[]; message?: string }[] };
}

function extractApiError(problem: ProblemPayload | null, fallback: string): string {
  if (problem?.title && problem.title !== "undefined") return problem.title;
  if (problem?.message && problem.message !== "undefined") return problem.message;
  const issues = problem?.error?.issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return issues
      .map((i) => {
        const field = Array.isArray(i.path) && i.path.length > 0 ? i.path.join(".") : "field";
        return `${field}: ${i.message || "invalid value"}`;
      })
      .join("; ");
  }
  if (problem?.error?.message && problem.error.message !== "undefined") return problem.error.message;
  return fallback && fallback !== "undefined" ? fallback : "Request failed";
}

/** Browser session = HttpOnly cookie set by the API; we never touch the token in JS. */
export async function api<T>(path: string, init: RequestInit & { json?: unknown; idempotencyKey?: string } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  if (init.idempotencyKey) headers.set("idempotency-key", init.idempotencyKey);
  const res = await (async () => {
    const method = (init.method ?? "GET").toUpperCase();
    const opts: RequestInit = {
      ...init,
      cache: "no-store",
      headers,
      credentials: "include",
      body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
    };
    try {
      return await fetch(`${BASE}${path}`, opts);
    } catch (err) {
      if (method === "GET") {
        await new Promise((r) => setTimeout(r, 300));
        try {
          return await fetch(`${BASE}${path}`, opts);
        } catch {
          throw new ApiError(0, "Network connection to API interrupted — please check server and retry.");
        }
      }
      throw new ApiError(0, err instanceof Error && err.message !== "Failed to fetch" ? err.message : "Network connection to API interrupted.");
    }
  })();
  if (!res.ok) {
    const problem = (await res.json().catch(() => null)) as ProblemPayload | null;
    // Any screen that runs into a plan limit gets the same explanation (Shell listens).
    if (problem?.code === "plan_limit" && typeof window !== "undefined") window.dispatchEvent(new CustomEvent("plan-limit", { detail: problem }));
    throw new ApiError(res.status, extractApiError(problem, res.statusText), problem?.code, problem ?? undefined);
  }
  return (await res.json()) as T;
}

export async function apiText(path: string): Promise<string> {
  const res = await fetch(`${BASE}${path}`, { credentials: "include" });
  if (!res.ok) {
    const problem = (await res.json().catch(() => null)) as ProblemPayload | null;
    throw new ApiError(res.status, extractApiError(problem, res.statusText));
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

export interface TunnelProxyRequest {
  reqId: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  bodyBase64: string | null;
}

export interface TunnelProxyReply {
  status: number;
  headers: Record<string, string>;
  bodyBase64: string;
}

interface AgentHandle {
  send: (req: TunnelProxyRequest) => void;
  close: () => void;
  connectedAt: number;
}

interface PendingReq {
  sessionId: string;
  resolve: (reply: TunnelProxyReply) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const agents = new Map<string, AgentHandle>();
const pending = new Map<string, PendingReq>();

export function registerTunnelAgent(
  sessionId: string,
  send: (req: TunnelProxyRequest) => void,
  close: () => void,
): () => void {
  const prev = agents.get(sessionId);
  if (prev) {
    try { prev.close(); } catch { /* ignore */ }
  }
  const handle: AgentHandle = { send, close, connectedAt: Date.now() };
  agents.set(sessionId, handle);
  return () => {
    if (agents.get(sessionId) === handle) {
      agents.delete(sessionId);
    }
  };
}

export function hasTunnelAgent(sessionId: string): boolean {
  return agents.has(sessionId);
}

export function forwardTunnelRequest(
  sessionId: string,
  req: Omit<TunnelProxyRequest, "reqId">,
  timeoutMs = 15_000,
): Promise<TunnelProxyReply> {
  const agent = agents.get(sessionId);
  if (!agent) {
    return Promise.reject(new Error("Tunnel agent is not connected"));
  }
  const reqId = crypto.randomUUID();
  return new Promise<TunnelProxyReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error("Tunnel request timed out"));
    }, timeoutMs);
    pending.set(reqId, { sessionId, resolve, reject, timer });
    try {
      agent.send({ reqId, ...req });
    } catch (ex) {
      clearTimeout(timer);
      pending.delete(reqId);
      reject(ex instanceof Error ? ex : new Error("Failed to send to tunnel agent"));
    }
  });
}

export function resolveTunnelReply(sessionId: string, reqId: string, reply: TunnelProxyReply): boolean {
  const entry = pending.get(reqId);
  if (!entry || entry.sessionId !== sessionId) return false;
  clearTimeout(entry.timer);
  pending.delete(reqId);
  entry.resolve(reply);
  return true;
}

export function closeTunnelSession(sessionId: string): void {
  const agent = agents.get(sessionId);
  if (agent) {
    agents.delete(sessionId);
    try { agent.close(); } catch { /* ignore */ }
  }
  for (const [reqId, entry] of pending.entries()) {
    if (entry.sessionId === sessionId) {
      clearTimeout(entry.timer);
      pending.delete(reqId);
      entry.reject(new Error("Tunnel session closed"));
    }
  }
}

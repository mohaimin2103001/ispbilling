import net from "node:net";
import { normalizeRouterEndpoint, withRouterOs, type RouterConnectOpts } from "./routeros-api.js";

/** The MikroTik an OLT sits behind, with its login. */
export interface OltRouter {
  name: string;
  opts: RouterConnectOpts;
}

export interface OltBehindRouter {
  /** the router itself can ping the OLT */
  alive: boolean;
  /** public addresses the router already forwards to the OLT's SNMP port */
  forwards: { host: string; port: number }[];
}

/** An address that exists only inside the ISP's own network, so our server cannot reach it directly. */
export function isPrivateIpv4(host: string): boolean {
  if (net.isIP(host) !== 4) return false;
  const [a, b] = host.split(".").map(Number) as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Ask the router how the OLT can be reached. This only reads and pings; nothing on the router changes. */
export async function lookUpOltBehindRouter(router: OltRouter, oltHost: string): Promise<OltBehindRouter> {
  return withRouterOs({ ...router.opts, timeoutMs: 5000, idleTimeoutMs: 10_000 }, async (api) => {
    const rules = await api.command(["/ip/firewall/nat/print", `?to-addresses=${oltHost}`]);
    const routerHost = normalizeRouterEndpoint(router.opts.host, router.opts.port).host;
    const forwards = rules
      .filter((r) => r["chain"] === "dstnat" && r["protocol"] === "udp" && r["disabled"] !== "true")
      .filter((r) => (r["to-ports"] ?? r["dst-port"]) === "161" && /^\d+$/.test(r["dst-port"] ?? ""))
      .map((r) => {
        const to = (r["dst-address"] ?? "").replace(/\/32$/, "");
        return { host: net.isIP(to) ? to : routerHost, port: Number(r["dst-port"]) };
      });
    // Some router logins may not ping; then we simply do not know.
    const pings = await api.command(["/ping", `=address=${oltHost}`, "=count=2"]).catch(() => []);
    return { alive: pings.some((p) => Number(p["received"] ?? 0) > 0), forwards };
  });
}

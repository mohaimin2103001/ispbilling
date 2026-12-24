import dns from "node:dns";
import net from "node:net";

/**
 * Merchants type in the addresses of their own routers, OLTs and PBX. On a shared server those must never
 * lead back into the server itself (its database, its cloud metadata service). Private networks stay allowed,
 * because merchants reach their devices through VPNs.
 */
const blocked = new net.BlockList();
for (const [a, p] of [["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) blocked.addSubnet(a, p, "ipv4");
for (const [a, p] of [["::", 128], ["::1", 128], ["fe80::", 10], ["ff00::", 8], ["fd00:ec2::", 32]] as const) blocked.addSubnet(a, p, "ipv6");

let guard = false;

/** Switched on by the production server and worker; tests and local development use devices on this computer. */
export function blockLocalDeviceHosts(on: boolean): void {
  guard = on;
}

export class DeviceHostError extends Error {
  readonly code = "EHOSTUNREACH";
  constructor(host: string) {
    super(`${host} is not a device address`);
    this.name = "DeviceHostError";
  }
}

export function isBlockedAddress(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 0) return false;
  if (v === 4) return blocked.check(ip, "ipv4");
  // ::ffff:127.0.0.1 and ::ffff:7f00:1 are the same machine as 127.0.0.1; BlockList compares them as IPv4.
  return blocked.check(ip, "ipv6");
}

/** Pass as the `lookup` option of a socket: the address that is checked is the address that gets connected to. */
export const deviceLookup: net.LookupFunction = (host, options, cb) => {
  dns.lookup(host, options, (err, address, family) => {
    if (!err && guard) {
      const list = Array.isArray(address) ? address.map((a) => a.address) : [address as unknown as string];
      if (list.some(isBlockedAddress)) return cb(new DeviceHostError(host), "", 4);
    }
    cb(err, address as never, family);
  });
};

/** Sockets skip the lookup for plain IP addresses, so those are checked here. */
export function checkDeviceHost(host: string): void {
  if (guard && isBlockedAddress(host.replace(/^\[|\]$/g, ""))) throw new DeviceHostError(host);
}

/* ───────── Addresses of outside companies (SMS, voice): these are on the internet, never on a private network ───────── */
const privateNets = new net.BlockList();
for (const [a, p] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10], ["192.0.0.0", 24], ["198.18.0.0", 15]] as const) privateNets.addSubnet(a, p, "ipv4");
for (const [a, p] of [["fc00::", 7], ["64:ff9b::", 96]] as const) privateNets.addSubnet(a, p, "ipv6");

export function isPrivateAddress(ip: string): boolean {
  const v = net.isIP(ip);
  return v !== 0 && (isBlockedAddress(ip) || privateNets.check(ip, v === 4 ? "ipv4" : "ipv6"));
}

export const publicLookup: net.LookupFunction = (host, options, cb) => {
  dns.lookup(host, options, (err, address, family) => {
    if (!err && guard) {
      const list = Array.isArray(address) ? address.map((a) => a.address) : [address as unknown as string];
      if (list.some(isPrivateAddress)) return cb(new DeviceHostError(host), "", 4);
    }
    cb(err, address as never, family);
  });
};

export function checkPublicHost(host: string): void {
  if (guard && isPrivateAddress(host.replace(/^\[|\]$/g, ""))) throw new DeviceHostError(host);
}
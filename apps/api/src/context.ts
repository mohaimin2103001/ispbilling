import type { Permission } from "@isp/authz";
import type { Sql } from "@isp/db";

export interface Deps {
  sql: Sql;
  kek: Buffer;
  webOrigin: string;
  cookieDomain?: string | undefined;
  secureCookies: boolean;
  /** "cloudflare": believe CF-Connecting-IP. "proxy": believe the last X-Forwarded-For hop. Otherwise use the socket. */
  trustProxy?: "cloudflare" | "proxy" | undefined;
  /** Separate host for the router tunnel. Without it router pages are sandboxed. */
  tunnelOrigin?: string | undefined;
  /** Connection of the restricted `isp_platform` role. Sign-up and the super admin console need it. */
  platformSql?: Sql | undefined;
  mailer?: Mailer | undefined;
  /** Signs payments from the Pay System server. */
  paySystemSecret?: string | undefined;
  /** When set, only these addresses can open the super admin console. */
  adminIpAllow?: string[] | undefined;
}

export interface Mailer {
  send(m: { to: string; subject: string; text: string }): Promise<void>;
}

export type PlatformRole = "owner" | "admin" | "billing" | "support";

export interface PlatformAdmin {
  adminId: string;
  sessionId: string;
  email: string;
  name: string;
  role: PlatformRole;
}

export interface Entitlements {
  planCode: string;
  planName: string;
  features: ReadonlySet<string>;
}

export interface AuthUser {
  userId: string;
  tenantId: string;
  branchId: string | null;
  parentUserId: string | null;
  name: string;
  role: string;
  permissions: ReadonlySet<Permission>;
  entitlements: Entitlements;
  /** Set when an AutoNovaQ admin is signed in for support. */
  support?: { adminId: string; readOnly: boolean } | undefined;
}

export type AppEnv = {
  Variables: { deps: Deps; user: AuthUser; admin: PlatformAdmin };
};

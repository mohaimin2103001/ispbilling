import type { Permission } from "@isp/authz";
import type { Sql } from "@isp/db";

export interface Deps {
  sql: Sql;
  kek: Buffer;
  webOrigin: string;
  cookieDomain?: string | undefined;
  secureCookies: boolean;
}

export interface AuthUser {
  userId: string;
  tenantId: string;
  branchId: string | null;
  parentUserId: string | null;
  name: string;
  role: string;
  permissions: ReadonlySet<Permission>;
}

export type AppEnv = {
  Variables: { deps: Deps; user: AuthUser };
};

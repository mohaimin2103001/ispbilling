import { serve } from "@hono/node-server";
import { keyFromBase64 } from "@isp/crypto";
import { blockLocalDeviceHosts, createSql } from "@isp/db";
import { createApp } from "./app.js";
import { loadEnv } from "./env.js";
import { createTunnelGateway } from "./lib/tunnel-gateway.js";
import { createHttpMailer } from "./lib/mailer.js";

const env = loadEnv();
const production = env.NODE_ENV === "production";
blockLocalDeviceHosts(production);

const sql = createSql(env.DATABASE_URL);
const platformSql = env.DATABASE_PLATFORM_URL ? createSql(env.DATABASE_PLATFORM_URL, { max: 5 }) : undefined;
const app = createApp({
  sql,
  platformSql,
  kek: keyFromBase64(env.MASTER_KEY_B64),
  webOrigin: env.WEB_ORIGIN,
  cookieDomain: env.COOKIE_DOMAIN,
  secureCookies: production,
  trustProxy: env.TRUST_PROXY,
  tunnelOrigin: env.TUNNEL_ORIGIN,
  adminIpAllow: env.ADMIN_IP_ALLOW?.split(",").map((s) => s.trim()).filter(Boolean),
  mailer:
    env.MAIL_API_URL && env.MAIL_API_KEY && env.MAIL_FROM
      ? createHttpMailer({ url: env.MAIL_API_URL, apiKey: env.MAIL_API_KEY, from: env.MAIL_FROM })
      : undefined,
});
if (!platformSql) console.warn("DATABASE_PLATFORM_URL is not set: sign-up and the super admin console are off");

const server = serve({ fetch: app.fetch, port: env.API_PORT, hostname: env.API_HOST }, (i) => console.log(`api listening on :${i.port}`));
// Same process on purpose: the phone's tunnel connection lives in this process's memory.
const gateway = serve({ fetch: createTunnelGateway({ sql }).fetch, port: env.TUNNEL_PORT, hostname: env.API_HOST }, (i) => console.log(`router tunnel gateway on :${i.port}`));

/** Finish the requests in progress before a deploy or restart stops the process. */
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 10_000).unref();
    gateway.close();
    server.close(() => {
      void Promise.all([sql.end({ timeout: 5 }), platformSql?.end({ timeout: 5 })]).then(() => process.exit(0));
    });
  });
}

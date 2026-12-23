import { serve } from "@hono/node-server";
import { keyFromBase64 } from "@isp/crypto";
import { createSql } from "@isp/db";
import { createApp } from "./app.js";
import { loadEnv } from "./env.js";
import { createTunnelGateway } from "./lib/tunnel-gateway.js";

const env = loadEnv();
const sql = createSql(env.DATABASE_URL);
const app = createApp({
  sql,
  kek: keyFromBase64(env.MASTER_KEY_B64),
  webOrigin: env.WEB_ORIGIN,
  cookieDomain: env.COOKIE_DOMAIN,
  secureCookies: env.NODE_ENV === "production",
});

serve({ fetch: app.fetch, port: env.API_PORT }, (i) => console.log(`api listening on :${i.port}`));
// Same process on purpose: the phone's tunnel connection lives in this process's memory.
serve({ fetch: createTunnelGateway({ sql }).fetch, port: env.TUNNEL_PORT }, (i) => console.log(`router tunnel gateway on :${i.port}`));

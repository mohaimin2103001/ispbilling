import { serve } from "@hono/node-server";
import { keyFromBase64 } from "@isp/crypto";
import { createSql } from "@isp/db";
import { createApp } from "./app.js";
import { loadEnv } from "./env.js";

const env = loadEnv();
const app = createApp({
  sql: createSql(env.DATABASE_URL),
  kek: keyFromBase64(env.MASTER_KEY_B64),
  webOrigin: env.WEB_ORIGIN,
  cookieDomain: env.COOKIE_DOMAIN,
  secureCookies: env.NODE_ENV === "production",
});

serve({ fetch: app.fetch, port: env.API_PORT }, (i) => console.log(`api listening on :${i.port}`));

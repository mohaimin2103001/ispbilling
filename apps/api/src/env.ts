import { z } from "zod";

const optional = z.string().trim().optional().transform((s) => s || undefined);

const Env = z.object({
  DATABASE_URL: z.string().min(1),
  /** The restricted isp_platform role. Without it sign-up and the super admin console are off. */
  DATABASE_PLATFORM_URL: optional,
  MASTER_KEY_B64: z.string().min(1),
  /** Address to listen on. Empty: every address of the server. */
  API_HOST: optional,
  API_PORT: z.coerce.number().default(8787),
  WEB_ORIGIN: z.string().default("http://localhost:3000"),
  COOKIE_DOMAIN: optional,
  NODE_ENV: z.string().default("development"),
  /** What stands in front of the API: "cloudflare", "proxy" (nginx, Caddy) or nothing. */
  TRUST_PROXY: optional.pipe(z.enum(["cloudflare", "proxy"]).optional()),
  /** Separate host for router pages, for example https://tunnel.example.com */
  TUNNEL_ORIGIN: optional.pipe(z.url().optional()),
  /** Comma-separated addresses that may open the super admin console. Empty: any address. */
  ADMIN_IP_ALLOW: optional,
  /** Shared with the Pay System server, which signs every payment with it. Empty: the hook is off. */
  PAY_SYSTEM_SECRET: optional.pipe(z.string().min(32).optional()),
  MAIL_API_URL: optional.pipe(z.url().optional()),
  MAIL_API_KEY: optional,
  MAIL_FROM: optional,
});

export type Env = z.infer<typeof Env>;
export const loadEnv = (src: NodeJS.ProcessEnv = process.env): Env => Env.parse(src);

import { z } from "zod";

const Env = z.object({
  DATABASE_URL: z.string().min(1),
  MASTER_KEY_B64: z.string().min(1),
  API_PORT: z.coerce.number().default(8787),
  /** Office side of the Remote Router tunnel. Needs its own hostname: see TUNNEL_PUBLIC_URL in .env.example. */
  TUNNEL_PORT: z.coerce.number().default(8788),
  WEB_ORIGIN: z.string().default("http://localhost:3000"),
  COOKIE_DOMAIN: z.string().optional(),
  NODE_ENV: z.string().default("development"),
});

export type Env = z.infer<typeof Env>;
export const loadEnv = (src: NodeJS.ProcessEnv = process.env): Env => Env.parse(src);

import { z } from "zod";

const bool = (fallback: boolean) =>
  z
    .enum(["true", "false", "1", "0", "yes", "no"])
    .optional()
    .transform((v) => (v === undefined ? fallback : ["true", "1", "yes"].includes(v)));

const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  REDIS_URL: z
    .string({ error: "REDIS_URL is required (e.g. redis://localhost:6379)" })
    .regex(/^rediss?:\/\//, "REDIS_URL must start with redis:// or rediss://"),
  SESSION_SECRET: z
    .string({ error: "SESSION_SECRET is required (generate one with `openssl rand -hex 32`)" })
    .min(32, "SESSION_SECRET must be at least 32 characters"),
  COOKIE_SECURE: z.enum(["true", "false", "auto"]).default("auto"),
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(1),
  SEED_DEMO_DATA: bool(true),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  BRAND_NAME: z.string().trim().min(1).max(40).default("Syncbay"),
  BRAND_LOGO_URL: z
    .union([z.literal(""), z.url({ protocol: /^https?$/ })])
    .optional()
    .transform((v) => v || undefined),
  BRAND_PRIMARY: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "BRAND_PRIMARY must be a hex colour like #06b6d4")
    .default("#06b6d4"),
});

export type Config = z.infer<typeof schema>;

/** Reads the configuration from the environment; throws one readable error listing every problem. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "env"}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join("\n")}`);
  }
  return parsed.data;
}

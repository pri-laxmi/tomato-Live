import { z } from "zod";
const env = z
  .object({
    DATABASE_URL: z
      .string()
      .default("postgres://tomato:tomato@127.0.0.1:55432/tomato"),
    REDIS_URL: z.string().default("redis://127.0.0.1:56379"),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(40),
    DB_CONNECT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .max(60000)
      .default(5000),
    JWT_SECRET: z.string().min(32),
    PAYMENT_WEBHOOK_SECRET: z.string().min(16),
    ENABLE_EVAL_ENDPOINTS: z.enum(["true", "false"]).default("false"),
    PORT: z.coerce.number().int().default(3000),
    GEMINI_API_KEY: z.string().trim().optional(),
    GEMINI_MODEL: z
      .string()
      .regex(/^[a-zA-Z0-9._-]+$/)
      .default("gemini-3.5-flash-lite"),
    RUN_WORKER: z.enum(["true", "false"]).default("true"),
    RATE_LIMIT_MULTIPLIER: z.coerce.number().positive().default(1),
    LOG_LEVEL: z.string().default("info"),
  })
  .parse(process.env);
export const config = {
  ...env,
  evalEnabled: env.ENABLE_EVAL_ENDPOINTS === "true",
};

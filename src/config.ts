import { z } from "zod";
const env = z
  .object({
    DATABASE_URL: z
      .string()
      .default("postgres://tomato:tomato@127.0.0.1:55432/tomato"),
    REDIS_URL: z.string().default("redis://127.0.0.1:56379"),
    JWT_SECRET: z.string().min(32),
    PAYMENT_WEBHOOK_SECRET: z.string().min(16),
    ENABLE_EVAL_ENDPOINTS: z.enum(["true", "false"]).default("false"),
    PORT: z.coerce.number().int().default(3000),
    OPENAI_API_KEY: z.string().optional(),
    OPENAI_MODEL: z.string().default("gpt-4.1-mini"),
    RUN_WORKER: z.enum(["true", "false"]).default("true"),
    RATE_LIMIT_MULTIPLIER: z.coerce.number().positive().default(1),
    LOG_LEVEL: z.string().default("info"),
  })
  .parse(process.env);
export const config = {
  ...env,
  evalEnabled: env.ENABLE_EVAL_ENDPOINTS === "true",
};

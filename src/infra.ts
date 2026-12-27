import pg from "pg";
import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { readFile } from "node:fs/promises";
import { config } from "./config.js";
export const db = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: config.DB_POOL_MAX,
  connectionTimeoutMillis: config.DB_CONNECT_TIMEOUT_MS,
});
export const redis = new Redis(config.REDIS_URL, {
  maxRetriesPerRequest: 2,
  connectTimeout: 5000,
});
export const queueConnection = new Redis(config.REDIS_URL, {
  maxRetriesPerRequest: null,
});
export const queue = new Queue("dispatch", { connection: redis });
export async function migrate() {
  await tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(741092)");
    await c.query(
      await readFile(new URL("./schema.sql", import.meta.url), "utf8"),
    );
  });
}
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL lock_timeout = '5s'");
      const value = await fn(c);
      await c.query("COMMIT");
      return value;
    } catch (error: any) {
      await c.query("ROLLBACK");
      if (["40P01", "40001"].includes(error.code) && attempt < 3) continue;
      throw error;
    } finally {
      c.release();
    }
  }
}
export class ApiError extends Error {
  constructor(
    public code: string,
    public statusCode = 409,
    message = code,
  ) {
    super(message);
  }
}
export function fail(code: string, status = 409, message?: string): never {
  throw new ApiError(code, status, message);
}
export async function event(
  c: pg.PoolClient,
  orderId: string,
  kind = "tracking",
) {
  await c.query("INSERT INTO outbox(order_id,kind) VALUES($1,$2)", [
    orderId,
    kind,
  ]);
}
export async function closeInfra() {
  await queue.close();
  await queueConnection.quit();
  await redis.quit();
  await db.end();
}

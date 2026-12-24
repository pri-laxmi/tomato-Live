import {
  randomUUID,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import { db, fail } from "./infra.js";
import { pointSchema } from "./orders.js";
const scrypt = promisify(scryptCallback);
export const registerSchema = z.object({
  email: z.email().max(254),
  password: z.string().min(10).max(128),
  role: z.enum(["customer", "restaurant", "rider"]),
  location: pointSchema.default({ lat: 12.9716, lng: 77.5946 }),
});
export async function register(input: unknown) {
  const b = registerSchema.parse(input);
  const salt = randomBytes(16).toString("hex");
  const hash = (await scrypt(b.password, salt, 64)) as Buffer;
  const a = (
    await db.query(
      "INSERT INTO actors(id,role,lat,lng,email,password_hash) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id,role,capacity",
      [
        randomUUID(),
        b.role,
        b.location.lat,
        b.location.lng,
        b.email.toLowerCase(),
        `${salt}:${hash.toString("hex")}`,
      ],
    )
  ).rows[0];
  if (!a) fail("ACCOUNT_EXISTS");
  return a;
}
export async function login(input: unknown) {
  const b = z
    .object({ email: z.email(), password: z.string().min(1).max(128) })
    .parse(input);
  const a = (
    await db.query("SELECT * FROM actors WHERE lower(email)=$1", [
      b.email.toLowerCase(),
    ])
  ).rows[0];
  const [salt, expected] = (
    a?.password_hash || "00000000000000000000000000000000:" + "00".repeat(64)
  ).split(":");
  const actual = (await scrypt(b.password, salt, 64)) as Buffer;
  if (!timingSafeEqual(actual, Buffer.from(expected, "hex")) || !a)
    fail("INVALID_CREDENTIALS", 401);
  return { id: a.id, role: a.role, capacity: a.capacity };
}

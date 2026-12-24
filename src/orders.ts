import {
  randomUUID,
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import { db, tx, fail, event } from "./infra.js";
import { config } from "./config.js";
export interface Principal {
  sub: string;
  role: "customer" | "restaurant" | "rider" | "admin";
}
export const pointSchema = z.object({
  lat: z.number().min(-85).max(85),
  lng: z.number().min(-180).max(180),
});
export const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  total: z.number().int().min(1).max(100000000),
  delivery_address: pointSchema,
});
export function requireRole(user: Principal, roles: string[]) {
  if (!roles.includes(user.role)) fail("FORBIDDEN", 403);
}
export async function getOrder(user: Principal, id: string) {
  const o = (await db.query("SELECT * FROM orders WHERE id=$1", [id])).rows[0];
  if (!o) fail("NOT_FOUND", 404);
  if (
    user.role !== "admin" &&
    ![o.customer_id, o.restaurant_id, o.rider_id].includes(user.sub)
  )
    fail("FORBIDDEN", 403);
  return o;
}
export async function createOrder(
  user: Principal,
  input: unknown,
  key: unknown,
) {
  requireRole(user, ["customer"]);
  const b = createOrderSchema.parse(input);
  const idem = z.string().min(1).max(200).parse(key);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(b))
    .digest("hex");
  return tx(async (c) => {
    const restaurant = (
      await c.query("SELECT id FROM actors WHERE id=$1 AND role='restaurant'", [
        b.restaurant_id,
      ])
    ).rows[0];
    if (!restaurant) fail("RESTAURANT_NOT_FOUND", 404);
    const inserted = await c.query(
      "INSERT INTO orders(id,customer_id,restaurant_id,total,lat,lng,idem,fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(customer_id,idem) DO NOTHING RETURNING id",
      [
        randomUUID(),
        user.sub,
        b.restaurant_id,
        b.total,
        b.delivery_address.lat,
        b.delivery_address.lng,
        idem,
        fingerprint,
      ],
    );
    const o = (
      await c.query("SELECT * FROM orders WHERE customer_id=$1 AND idem=$2", [
        user.sub,
        idem,
      ])
    ).rows[0];
    if (o.fingerprint !== fingerprint) fail("IDEMPOTENCY_CONFLICT");
    if (inserted.rowCount)
      await c.query(
        "INSERT INTO history(order_id,status,actor_id) VALUES($1,$2,$3)",
        [o.id, "PLACED", user.sub],
      );
    return o;
  });
}
export async function changeStatus(
  user: Principal,
  id: string,
  status: string,
) {
  await getOrder(user, id);
  z.enum(["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]).parse(
    status,
  );
  return tx(async (c) => {
    const o = (
      await c.query("SELECT * FROM orders WHERE id=$1 FOR UPDATE", [id])
    ).rows[0];
    // Recheck ownership after obtaining the lock.
    if (
      user.role !== "admin" &&
      ![o.customer_id, o.restaurant_id, o.rider_id].includes(user.sub)
    )
      fail("FORBIDDEN", 403);
    const expected: Record<string, string> = {
      ACCEPTED: "PLACED",
      READY: "ACCEPTED",
      PICKED_UP: "READY",
      DELIVERED: "PICKED_UP",
    };
    if (status === "CANCELLED") {
      if (!["PLACED", "ACCEPTED", "READY"].includes(o.status))
        fail("INVALID_STATE_TRANSITION");
      if (
        user.role === "rider" ||
        (user.role === "customer" && o.status !== "PLACED") ||
        (o.status === "READY" && user.role !== "admin")
      )
        fail("FORBIDDEN", 403);
    } else {
      requireRole(
        user,
        ["ACCEPTED", "READY"].includes(status)
          ? ["restaurant", "admin"]
          : ["rider", "admin"],
      );
      if (o.status !== expected[status] || !o.paid)
        fail("INVALID_STATE_TRANSITION");
      if (
        ["PICKED_UP", "DELIVERED"].includes(status) &&
        (!o.rider_id || (user.role === "rider" && o.rider_id !== user.sub))
      )
        fail("FORBIDDEN", 403);
    }
    if (status === "PICKED_UP")
      await c.query("SELECT id FROM actors WHERE id=$1 FOR UPDATE", [
        o.rider_id,
      ]);
    if (status === "CANCELLED" || status === "DELIVERED") {
      const pending =
        status === "CANCELLED"
          ? (
              await c.query(
                "SELECT * FROM offers WHERE order_id=$1 AND status='PENDING'",
                [id],
              )
            ).rows
          : [];
      const ids = [
        ...new Set([
          ...pending.map((f) => f.rider_id),
          ...(o.rider_id ? [o.rider_id] : []),
        ]),
      ].sort();
      for (const riderId of ids)
        await c.query("SELECT id FROM actors WHERE id=$1 FOR UPDATE", [
          riderId,
        ]);
      for (const f of pending) {
        await c.query("UPDATE offers SET status='CANCELLED' WHERE id=$1", [
          f.id,
        ]);
        await c.query("UPDATE actors SET reserved=reserved-1 WHERE id=$1", [
          f.rider_id,
        ]);
      }
      if (o.rider_id)
        await c.query("UPDATE actors SET active=active-1 WHERE id=$1", [
          o.rider_id,
        ]);
    }
    const column: Record<string, string> = {
      ACCEPTED: "accepted_at",
      READY: "ready_at",
      PICKED_UP: "picked_up_at",
      DELIVERED: "delivered_at",
    };
    const updated = (
      await c.query(
        `UPDATE orders SET status=$2,updated_at=now()${column[status] ? `,${column[status]}=now()` : ""},refund_status=CASE WHEN $2='CANCELLED' AND paid THEN 'REFUND_PENDING' ELSE refund_status END WHERE id=$1 RETURNING *`,
        [id, status],
      )
    ).rows[0];
    await c.query(
      "INSERT INTO history(order_id,status,actor_id) VALUES($1,$2,$3)",
      [id, status, user.sub],
    );
    await event(c, id, status === "READY" ? "dispatch" : "tracking");
    return updated;
  });
}
export async function paymentWebhook(
  signature: string,
  raw: string,
  input: unknown,
) {
  const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(signature);
  if (!match || Math.abs(Date.now() / 1000 - Number(match[1])) > 300)
    fail("INVALID_SIGNATURE", 401);
  const expected = createHmac("sha256", config.PAYMENT_WEBHOOK_SECRET)
    .update(`${match[1]}.${raw}`)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(match[2], "hex")))
    fail("INVALID_SIGNATURE", 401);
  const b = z
    .object({
      id: z.string().min(1).max(200),
      type: z.literal("payment.succeeded"),
      data: z.object({ order_id: z.string(), amount: z.number().int().min(1) }),
    })
    .parse(input);
  await tx(async (c) => {
    const o = (
      await c.query("SELECT * FROM orders WHERE id=$1 FOR UPDATE", [
        b.data.order_id,
      ])
    ).rows[0];
    if (!o) fail("ORDER_NOT_FOUND", 404);
    if (o.total !== b.data.amount) fail("PAYMENT_AMOUNT_MISMATCH");
    if (
      (await c.query("SELECT id FROM payments WHERE id=$1", [b.id])).rowCount ||
      o.paid
    )
      fail("PAYMENT_REPLAY");
    if (o.status === "CANCELLED") fail("ORDER_CANCELLED");
    const inserted = await c.query(
      "INSERT INTO payments(id,order_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id",
      [b.id, o.id],
    );
    if (!inserted.rowCount) fail("PAYMENT_REPLAY");
    await c.query("UPDATE orders SET paid=true,updated_at=now() WHERE id=$1", [
      o.id,
    ]);
    await event(c, o.id);
  });
  return { ok: true };
}

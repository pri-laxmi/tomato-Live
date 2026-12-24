import { randomUUID } from "node:crypto";
import { Worker } from "bullmq";
import type pg from "pg";
import { db, redis, queue, queueConnection, tx, event, fail } from "./infra.js";
import {
  nearby,
  location,
  distance,
  cleanupLocations,
  type Point,
} from "./geo.js";
import { batchCompatible, type RouteOrder } from "./routing.js";

export async function riderOrders(
  c: Pick<pg.PoolClient, "query">,
  riderId: string,
  exclude = "",
  includePending = true,
): Promise<RouteOrder[]> {
  return (
    await c.query(
      `SELECT DISTINCT o.*,a.lat AS pickup_lat,a.lng AS pickup_lng FROM orders o
    JOIN actors a ON a.id=o.restaurant_id
    WHERE o.id<>$2 AND (o.rider_id=$1 AND o.status IN ('READY','PICKED_UP') OR
      $3 AND o.id IN (SELECT order_id FROM offers WHERE rider_id=$1 AND status='PENDING'))`,
      [riderId, exclude, includePending],
    )
  ).rows;
}
export async function surgeAt(point: Point) {
  const ids = await nearby(point, 3);
  const positions = ids.length
    ? await redis.mget(...ids.map((id) => `loc:${id}`))
    : [];
  const live = ids.filter(
    (_id, i) =>
      positions[i] && Date.now() - JSON.parse(positions[i]!).at < 60000,
  );
  const actors = live.length
    ? (
        await db.query(
          "SELECT capacity,active,reserved FROM actors WHERE id=ANY($1::text[]) AND role='rider'",
          [live],
        )
      ).rows
    : [];
  const slots = actors.reduce(
    (n, a) => n + Math.max(0, Math.min(2, a.capacity) - a.active - a.reserved),
    0,
  );
  const waiting = (
    await db.query(
      `SELECT a.lat,a.lng FROM orders o JOIN actors a ON a.id=o.restaurant_id
    WHERE o.status='READY' AND o.rider_id IS NULL AND abs(a.lat-$1)<0.04 AND abs(a.lng-$2)<0.05`,
      [point.lat, point.lng],
    )
  ).rows.filter((p) => distance(point, p) <= 3).length;
  const ratio = slots ? waiting / slots : waiting ? null : 0;
  const level =
    waiting && (!slots || waiting / slots >= 3)
      ? "CRITICAL"
      : waiting > slots
        ? "HIGH"
        : "NORMAL";
  return {
    waiting_orders: waiting,
    available_slots: slots,
    demand_ratio: ratio,
    level,
  };
}
async function expireForOrder(c: pg.PoolClient, orderId: string) {
  const old = (
    await c.query(
      "SELECT * FROM offers WHERE order_id=$1 AND status='PENDING' AND expires_at<=clock_timestamp()",
      [orderId],
    )
  ).rows;
  for (const f of old) {
    await c.query("SELECT id FROM actors WHERE id=$1 FOR UPDATE", [f.rider_id]);
    const changed = await c.query(
      "UPDATE offers SET status='EXPIRED' WHERE id=$1 AND status='PENDING' RETURNING id",
      [f.id],
    );
    if (changed.rowCount) {
      await c.query("UPDATE actors SET reserved=reserved-1 WHERE id=$1", [
        f.rider_id,
      ]);
      await event(c, orderId);
    }
  }
}
export async function dispatchOrder(orderId: string) {
  const initial = (
    await db.query(
      "SELECT a.lat,a.lng FROM orders o JOIN actors a ON a.id=o.restaurant_id WHERE o.id=$1",
      [orderId],
    )
  ).rows[0];
  if (!initial) return;
  const surge = await surgeAt(initial);
  const result = await tx(async (c) => {
    const o = (
      await c.query("SELECT * FROM orders WHERE id=$1 FOR UPDATE", [orderId])
    ).rows[0];
    if (!o || o.status !== "READY" || o.rider_id || !o.paid) return;
    await expireForOrder(c, o.id);
    const pending = (
      await c.query(
        "SELECT * FROM offers WHERE order_id=$1 AND status='PENDING'",
        [o.id],
      )
    ).rows[0];
    if (pending) return pending;
    const age =
      (Date.now() - new Date(o.ready_at || o.updated_at).getTime()) / 1000;
    const radius =
      surge.level === "CRITICAL" || age >= 60
        ? 10
        : surge.level === "HIGH" || age >= 20
          ? 5
          : 2;
    const candidate: RouteOrder = {
      ...o,
      pickup_lat: initial.lat,
      pickup_lng: initial.lng,
    };
    for (const id of await nearby(initial, radius)) {
      const loc = await location(id);
      if (!loc) continue;
      if (
        (
          await c.query(
            "SELECT id FROM offers WHERE order_id=$1 AND rider_id=$2 AND (status IN ('PENDING','ACCEPTED') OR created_at>now()-interval '60 seconds')",
            [o.id, id],
          )
        ).rowCount
      )
        continue;
      const rider = (
        await c.query(
          "SELECT * FROM actors WHERE id=$1 AND role='rider' AND active+reserved<LEAST(capacity,2) FOR UPDATE SKIP LOCKED",
          [id],
        )
      ).rows[0];
      if (!rider || !(await location(id))) continue;
      if (!batchCompatible(loc, await riderOrders(c, id, o.id), candidate))
        continue;
      await c.query("UPDATE actors SET reserved=reserved+1 WHERE id=$1", [id]);
      const offer = (
        await c.query(
          "INSERT INTO offers(id,order_id,rider_id,surge) VALUES($1,$2,$3,$4) RETURNING *",
          [randomUUID(), o.id, id, surge],
        )
      ).rows[0];
      await event(c, o.id);
      return offer;
    }
  });
  if (result)
    await queue.add(
      "expire",
      { id: orderId },
      {
        jobId: `expiry-${result.id}`,
        delay: Math.max(0, new Date(result.expires_at).getTime() - Date.now()),
        removeOnComplete: true,
        attempts: 5,
        backoff: { type: "exponential", delay: 1000 },
      },
    );
  return result;
}
export async function acceptOffer(riderId: string, offerId: string) {
  const found = (
    await db.query("SELECT * FROM offers WHERE id=$1 AND rider_id=$2", [
      offerId,
      riderId,
    ])
  ).rows[0];
  if (!found) fail("NOT_FOUND", 404);
  return tx(async (c) => {
    const o = (
      await c.query("SELECT * FROM orders WHERE id=$1 FOR UPDATE", [
        found.order_id,
      ])
    ).rows[0];
    await c.query("SELECT id FROM actors WHERE id=$1 FOR UPDATE", [riderId]);
    const f = (
      await c.query(
        "SELECT *,expires_at>clock_timestamp() AS valid FROM offers WHERE id=$1 FOR UPDATE",
        [offerId],
      )
    ).rows[0];
    if (
      f.status === "ACCEPTED" &&
      o.rider_id === riderId &&
      ["READY", "PICKED_UP"].includes(o.status)
    )
      return o;
    if (f.status !== "PENDING" || !f.valid) fail("OFFER_EXPIRED");
    const loc = await location(riderId);
    if (o.status !== "READY" || o.rider_id || !loc) fail("RIDER_INELIGIBLE");
    const pickup = (
      await c.query("SELECT lat,lng FROM actors WHERE id=$1", [o.restaurant_id])
    ).rows[0];
    if (
      !batchCompatible(loc, await riderOrders(c, riderId, o.id), {
        ...o,
        pickup_lat: pickup.lat,
        pickup_lng: pickup.lng,
      })
    )
      fail("BATCH_ROUTE_CHANGED");
    const changed = await c.query(
      "UPDATE offers SET status='ACCEPTED' WHERE id=$1 AND expires_at>clock_timestamp() RETURNING id",
      [offerId],
    );
    if (!changed.rowCount) fail("OFFER_EXPIRED");
    await c.query(
      "UPDATE actors SET active=active+1,reserved=reserved-1 WHERE id=$1",
      [riderId],
    );
    const updated = (
      await c.query(
        "UPDATE orders SET rider_id=$2,assigned_at=now(),updated_at=now() WHERE id=$1 RETURNING *",
        [o.id, riderId],
      )
    ).rows[0];
    await event(c, o.id);
    return updated;
  });
}
export async function rejectOffer(riderId: string, offerId: string) {
  const f = (
    await db.query("SELECT * FROM offers WHERE id=$1 AND rider_id=$2", [
      offerId,
      riderId,
    ])
  ).rows[0];
  if (!f) fail("NOT_FOUND", 404);
  await tx(async (c) => {
    await c.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [f.order_id]);
    await c.query("SELECT id FROM actors WHERE id=$1 FOR UPDATE", [riderId]);
    const changed = await c.query(
      "UPDATE offers SET status='REJECTED' WHERE id=$1 AND status='PENDING' RETURNING id",
      [offerId],
    );
    if (!changed.rowCount) fail("OFFER_NOT_PENDING");
    await c.query("UPDATE actors SET reserved=reserved-1 WHERE id=$1", [
      riderId,
    ]);
    await event(c, f.order_id, "dispatch");
  });
}
export async function publishOutbox() {
  await tx(async (c) => {
    const events = (
      await c.query(
        "SELECT * FROM outbox WHERE NOT published ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED",
      )
    ).rows;
    for (const e of events) {
      if (e.kind === "dispatch")
        await queue.add(
          "search",
          { id: e.order_id },
          {
            jobId: `outbox-${e.id}`,
            removeOnComplete: true,
            attempts: 5,
            backoff: { type: "exponential", delay: 500 },
          },
        );
      await redis.publish(
        "order-events",
        JSON.stringify({ order_id: e.order_id }),
      );
      await c.query("UPDATE outbox SET published=true WHERE id=$1", [e.id]);
    }
  });
}
export function startWorkers(onError: (error: unknown) => void) {
  const worker = new Worker("dispatch", (job) => dispatchOrder(job.data.id), {
    connection: queueConnection,
    concurrency: 20,
  });
  worker.on("error", onError);
  worker.on("failed", (_job, error) => onError(error));
  let working = false;
  const timer = setInterval(async () => {
    if (working) return;
    working = true;
    try {
      await publishOutbox();
      await cleanupLocations();
      // Reconciliation survives lost Redis jobs and also releases expired reservations.
      const rows = (
        await db.query(
          "SELECT id FROM orders WHERE status='READY' AND rider_id IS NULL ORDER BY ready_at ASC NULLS FIRST LIMIT 1000",
        )
      ).rows;
      for (const o of rows)
        await queue.add(
          "search",
          { id: o.id },
          {
            jobId: `reconcile-${o.id}`,
            removeOnComplete: true,
            removeOnFail: true,
            attempts: 3,
            backoff: { type: "exponential", delay: 500 },
          },
        );
    } catch (e) {
      onError(e);
    } finally {
      working = false;
    }
  }, 1000);
  return async () => {
    clearInterval(timer);
    while (working) await new Promise((r) => setTimeout(r, 20));
    await worker.close();
  };
}

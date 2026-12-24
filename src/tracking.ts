import type { ServerResponse } from "node:http";
import { db, redis } from "./infra.js";
import { location } from "./geo.js";
import { riderOrders } from "./dispatch.js";
import { planRoute } from "./routing.js";

export function classifyDelay(o: any, loc: unknown, now = Date.now()) {
  const since = (value: any) =>
    value ? (now - new Date(value).getTime()) / 60000 : 0;
  if (["DELIVERED", "CANCELLED"].includes(o.status)) return "NONE";
  if (!o.paid) return "PAYMENT_PENDING";
  if (o.rider_id && !loc) return "RIDER_OFFLINE";
  if (o.status === "ACCEPTED" && since(o.accepted_at) > o.expected_prep_minutes)
    return "RESTAURANT_DELAY";
  if (o.status === "READY" && !o.rider_id) return "RIDER_UNAVAILABLE";
  if (o.status === "READY" && since(o.assigned_at) > 15) return "PICKUP_DELAY";
  if (o.status === "PICKED_UP" && since(o.picked_up_at) > 45)
    return "DELIVERY_DELAY";
  return "NONE";
}
export async function snapshot(o: any) {
  const terminal = ["DELIVERED", "CANCELLED"].includes(o.status);
  const loc = !terminal && o.rider_id ? await location(o.rider_id) : null;
  let eta: number | null = o.status === "DELIVERED" ? 0 : null;
  if (loc) {
    const orders = await riderOrders(db, o.rider_id, "", false);
    if (orders.length <= 2 && orders.some((x) => x.id === o.id)) {
      const route = planRoute(loc, orders);
      const deliveryIndex = route.stops.findIndex(
        (s) => s.order_id === o.id && s.type === "delivery",
      );
      const pickups = route.stops
        .slice(0, deliveryIndex)
        .filter((s) => s.type === "pickup").length;
      eta = Math.max(
        1,
        Math.ceil(((route.arrival_km[o.id] * 1.25) / 25) * 60 + pickups * 3),
      );
    }
  }
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    rider_id: o.rider_id,
    location: loc,
    eta_minutes: eta,
    eta_method: "distance_estimate",
    delay_reason: classifyDelay(o, loc),
    dispatch_status: terminal
      ? "COMPLETED"
      : o.rider_id
        ? "ASSIGNED"
        : o.status === "READY"
          ? "SEARCHING"
          : "NOT_REQUESTED",
    as_of: new Date().toISOString(),
  };
}
interface Client {
  raw: ServerResponse;
  busy: boolean;
  dirty: boolean;
  closed: boolean;
  sequence: number;
}
export class TrackingHub {
  private subscriber = redis.duplicate();
  private clients = new Map<string, Set<Client>>();
  private watching = new Map<string, string>();
  private heartbeat?: NodeJS.Timeout;
  async start(onError: (e: unknown) => void) {
    this.subscriber.on("error", onError);
    this.subscriber.on("message", (channel, payload) => {
      void this.handle(channel, payload).catch(onError);
    });
    await this.subscriber.subscribe("order-events", "rider-events");
    this.heartbeat = setInterval(() => {
      for (const [id, clients] of this.clients) {
        for (const c of clients)
          if (!c.closed && !c.raw.writableNeedDrain)
            c.raw.write(": heartbeat\n\n");
        // A periodic refresh repairs dropped Pub/Sub events and reveals stale GPS.
        void this.send(id).catch(onError);
      }
    }, 15000);
  }
  private async handle(channel: string, payload: string) {
    const data = JSON.parse(payload);
    if (channel === "order-events") return this.send(data.order_id);
    await Promise.all(
      [...this.watching]
        .filter(
          ([id, rider]) => rider === data.rider_id && this.clients.has(id),
        )
        .map(([id]) => this.send(id)),
    );
  }
  attach(id: string, raw: ServerResponse) {
    const c: Client = {
      raw,
      busy: false,
      dirty: false,
      closed: false,
      sequence: 0,
    };
    if (!this.clients.has(id)) this.clients.set(id, new Set());
    this.clients.get(id)!.add(c);
    raw.on("close", () => {
      c.closed = true;
      this.clients.get(id)?.delete(c);
      if (!this.clients.get(id)?.size) {
        this.clients.delete(id);
        this.watching.delete(id);
      }
    });
    void this.send(id).catch(() => raw.end());
  }
  async send(id: string) {
    const clients = this.clients.get(id);
    if (!clients?.size) return;
    const available = [...clients].filter((c) => !c.closed && !c.busy);
    for (const c of clients) if (c.busy) c.dirty = true;
    if (!available.length) return;
    available.forEach((c) => {
      c.busy = true;
    });
    try {
      const o = (await db.query("SELECT * FROM orders WHERE id=$1", [id]))
        .rows[0];
      if (!o) return;
      if (o.rider_id) this.watching.set(id, o.rider_id);
      const data = JSON.stringify(await snapshot(o));
      for (const c of available) {
        if (c.closed) continue;
        if (c.raw.writableLength > 65536) {
          c.raw.end();
          continue;
        }
        c.raw.write(
          `id: ${Date.now()}-${++c.sequence}\nevent: update\ndata: ${data}\n\n`,
        );
      }
    } finally {
      const dirty = available.some((c) => c.dirty);
      available.forEach((c) => {
        c.busy = false;
        c.dirty = false;
      });
      if (dirty) void this.send(id).catch(() => {});
    }
  }
  async close() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const clients of this.clients.values())
      for (const c of clients) c.raw.end();
    await this.subscriber.quit();
  }
}

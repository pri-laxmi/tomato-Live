import { createHmac, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { writeFile } from "node:fs/promises";
import { distance, type Point } from "./distance.js";
const { values } = parseArgs({
  options: {
    riders: { type: "string", default: "100" },
    orders: { type: "string", default: "200" },
    duration: { type: "string", default: "120" },
    speedup: { type: "string", default: "30" },
    report: { type: "string", default: "simulation-report.json" },
  },
});
const count = Number(values.orders),
  riders = Number(values.riders),
  duration = Number(values.duration),
  speedup = Number(values.speedup);
if (
  ![count, riders, duration, speedup].every((n) => Number.isFinite(n) && n > 0)
)
  throw new Error("Positive numeric simulation options required");
const base = process.env.BASE_URL || "http://127.0.0.1:3000";
class HttpError extends Error {
  constructor(
    public status: number,
    body: string,
  ) {
    super(body);
  }
}
async function request(
  path: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const r = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new HttpError(r.status, await r.text());
  return r.json() as Promise<any>;
}
async function concurrent<T>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>,
) {
  let index = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (index < items.length) {
        const next = index++;
        await fn(items[next], next);
      }
    }),
  );
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const near = { lat: 12.9716, lng: 77.5946 };
const actors = await request("/api/eval/actors", undefined, {
  riders,
  restaurants: 10,
  customers: count,
  near,
  rider_capacity: 2,
});
const positions = new Map<string, Point>(
  actors.riders.map((r: any) => [r.id, { ...near }]),
);
const orders: any[] = [];
const assignments = new Map<string, string>();
const latency: number[] = [];
let doubleAssignments = 0;
let locationWrites = 0,
  failures = 0,
  batches = 0,
  stop = false;
const started = Date.now();
// This task runs independently of order creation and refreshes each rider every five seconds.
const moving = (async () => {
  while (!stop) {
    const tick = Date.now();
    await concurrent(actors.riders, 20, async (r: any) => {
      try {
        const state = await request(`/api/riders/${r.id}/assignments`, r.token);
        if (state.orders.length > r.capacity)
          throw new Error("CAPACITY_VIOLATION");
        let pos = positions.get(r.id)!;
        const target = state.route?.stops[0];
        if (target) {
          const km = distance(pos, target);
          const step = (25 / 3600) * 5 * speedup;
          const fraction = km === 0 ? 1 : Math.min(1, step / km);
          pos = {
            lat: pos.lat + (target.lat - pos.lat) * fraction,
            lng: pos.lng + (target.lng - pos.lng) * fraction,
          };
          positions.set(r.id, pos);
        }
        await request(`/api/riders/${r.id}/location`, r.token, pos);
        locationWrites++;
        if (target && distance(pos, target) < 0.03) {
          await request(`/api/orders/${target.order_id}/status`, r.token, {
            status: target.type === "pickup" ? "PICKED_UP" : "DELIVERED",
          });
        }
      } catch (e) {
        failures++;
        console.error("movement", String(e));
      }
    });
    await sleep(Math.max(0, 5000 - (Date.now() - tick)));
  }
})();
try {
  await concurrent(actors.customers, 15, async (c: any, i: number) => {
    const restaurant = actors.restaurants[i % 10];
    const o = await request(
      "/api/orders",
      c.token,
      {
        restaurant_id: restaurant.id,
        total: 500,
        delivery_address: {
          lat: near.lat + 0.003 + Math.random() * 0.006,
          lng: near.lng + Math.random() * 0.003,
        },
      },
      { "Idempotency-Key": randomUUID() },
    );
    const body = {
      id: randomUUID(),
      type: "payment.succeeded",
      data: { order_id: o.id, amount: 500 },
    };
    const t = Math.floor(Date.now() / 1000);
    const sig = createHmac(
      "sha256",
      process.env.PAYMENT_WEBHOOK_SECRET || "whsec_aiopen_r2_test",
    )
      .update(`${t}.${JSON.stringify(body)}`)
      .digest("hex");
    await request("/api/payments/webhook", undefined, body, {
      "X-Signature": `t=${t},v1=${sig}`,
    });
    for (const status of ["ACCEPTED", "READY"])
      await request(`/api/orders/${o.id}/status`, restaurant.token, { status });
    orders.push({ ...o, token: c.token, ready: Date.now() });
  });
  console.log(
    `Created ${orders.length} paid READY orders. Riders move at ${speedup}x simulated speed.`,
  );
  while (Date.now() - started < duration * 1000) {
    const tick = Date.now();
    await concurrent(actors.riders, 20, async (r: any) => {
      const { offers } = await request(`/api/riders/${r.id}/offers`, r.token);
      for (const f of offers) {
        try {
          const result = await request(
            `/api/riders/${r.id}/offers/${f.offer_id}/accept`,
            r.token,
            {},
          );
          if (
            assignments.has(result.id) &&
            assignments.get(result.id) !== r.id
          ) {
            doubleAssignments++;
            throw new Error("DOUBLE_ASSIGNMENT");
          }
          if (!assignments.has(result.id)) {
            latency.push(
              (Date.now() - orders.find((o) => o.id === result.id).ready) /
                1000,
            );
            assignments.set(result.id, r.id);
          }
        } catch (e) {
          if (!(e instanceof HttpError && e.status === 409)) throw e;
        }
      }
      if (offers.length > 1) batches++;
    });
    const snapshots = await Promise.all(
      orders.map((o) => request(`/api/orders/${o.id}`, o.token)),
    );
    const done = snapshots.filter((o) => o.status === "DELIVERED").length;
    console.log(
      `${done}/${count} delivered, ${assignments.size} assigned, ${locationWrites} GPS writes`,
    );
    if (done === count) break;
    await sleep(Math.max(0, 1000 - (Date.now() - tick)));
  }
} finally {
  stop = true;
  await moving;
  const final = await Promise.all(
    orders.map((o) => request(`/api/orders/${o.id}`, o.token)),
  );
  latency.sort((a, b) => a - b);
  const percentile = (p: number) =>
    latency.length
      ? latency[Math.min(latency.length - 1, Math.floor(latency.length * p))]
      : null;
  const report = {
    orders: orders.length,
    riders,
    assigned: assignments.size,
    delivered: final.filter((o) => o.status === "DELIVERED").length,
    pending: final.filter((o) => o.status !== "DELIVERED").length,
    location_writes: locationWrites,
    movement_errors: failures,
    batch_observations: batches,
    assignment_latency_seconds: { p50: percentile(0.5), p95: percentile(0.95) },
    elapsed_seconds: (Date.now() - started) / 1000,
    speedup,
    observed_double_assignments: doubleAssignments,
    started_at: new Date(started).toISOString(),
  };
  await writeFile(values.report!, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (report.delivered !== count || failures) process.exitCode = 1;
}

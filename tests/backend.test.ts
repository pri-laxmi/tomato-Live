import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHmac } from "node:crypto";
import pg from "pg";
import SwaggerParser from "@apidevtools/swagger-parser";

process.env.JWT_SECRET = randomBytes(40).toString("hex");
process.env.PAYMENT_WEBHOOK_SECRET = "whsec_aiopen_r2_test";
process.env.ENABLE_EVAL_ENDPOINTS = "true";
process.env.LOG_LEVEL = "silent";
process.env.RUN_WORKER = "false";
process.env.RATE_LIMIT_MULTIPLIER = "1";
// Tests never consume a real provider key inherited from the environment.
process.env.GEMINI_API_KEY = "";
process.env.GEMINI_MODEL = "gemini-3.5-flash-lite";
const schema = `test_${randomUUID().replaceAll("-", "")}`;
const base =
  process.env.TEST_DATABASE_URL ||
  "postgres://tomato:tomato@127.0.0.1:55432/tomato";
const url = new URL(base);
url.searchParams.set("options", `-csearch_path=${schema}`);
process.env.DATABASE_URL = url.toString();
// Only a dedicated Redis logical database is cleared. Never use the deployment DB.
process.env.REDIS_URL =
  process.env.TEST_REDIS_URL || "redis://127.0.0.1:56379/15";
if (!process.env.REDIS_URL.endsWith("/15"))
  throw new Error("Tests require isolated Redis database 15");
const admin = new pg.Pool({ connectionString: base });
const { db, redis, queue, closeInfra, migrate } =
  await import("../src/infra.js");
const { buildApp } = await import("../src/app.js");
const { dispatchOrder, acceptOffer, startWorkers, publishOutbox, surgeAt } =
  await import("../src/dispatch.js");
const { ping, cleanupLocations, location } = await import("../src/geo.js");
const { askSupport } = await import("../src/support.js");
const { GeminiError } = await import("../src/gemini.js");
const { batchCompatible, planRoute } = await import("../src/routing.js");
let app: Awaited<ReturnType<typeof buildApp>>;
const near = { lat: 12.9716, lng: 77.5946 };
let modelCalls: any[] = [];
before(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate();
  app = await buildApp({
    workers: false,
    model: async (body) => {
      modelCalls.push(body);
      if (modelCalls.length % 2 === 0)
        return {
          candidates: [
            {
              finishReason: "STOP",
              content: {
                role: "model",
                parts: [{ text: "Invented DELIVERED in 1 minute" }],
              },
            },
          ],
        };
      const orderId = JSON.parse(JSON.stringify(body.tools))[0]
        .functionDeclarations[0].parametersJsonSchema.properties.order_id
        .enum[0];
      return {
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "get_order_status",
                    args: { order_id: orderId },
                    id: "call1",
                  },
                  thoughtSignature: "opaque-test-signature",
                },
              ],
            },
          },
        ],
      };
    },
  });
  await app.ready();
});
after(async () => {
  if (app) await app.close();
  await queue.obliterate({ force: true });
  await closeInfra();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});
beforeEach(async () => {
  await db.query(
    "TRUNCATE outbox,history,payments,offers,orders,actors RESTART IDENTITY CASCADE",
  );
  await redis.flushdb();
  modelCalls = [];
});
async function call(
  method: "GET" | "POST",
  path: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method,
    url: path,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body !== undefined ? { payload: body as any } : {}),
  });
}
async function actors(riders = 1, capacity = 2) {
  const r = await call("POST", "/api/eval/actors", undefined, {
    riders,
    restaurants: 1,
    customers: 2,
    near,
    rider_capacity: capacity,
  });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
}
async function place(a: any, index = 0, key = randomUUID()) {
  const r = await call(
    "POST",
    "/api/orders",
    a.customers[index].token,
    {
      restaurant_id: a.restaurants[0].id,
      total: 500,
      delivery_address: { lat: near.lat + 0.005, lng: near.lng },
    },
    { "idempotency-key": key },
  );
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
function signed(o: any, override: any = {}) {
  const b = {
    id: randomUUID(),
    type: "payment.succeeded",
    data: { order_id: o.id, amount: o.total },
    ...override,
  };
  const raw = JSON.stringify(b);
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", process.env.PAYMENT_WEBHOOK_SECRET!)
    .update(`${t}.${raw}`)
    .digest("hex");
  return { body: b, header: `t=${t},v1=${sig}` };
}
async function pay(o: any) {
  const s = signed(o);
  const r = await call("POST", "/api/payments/webhook", undefined, s.body, {
    "x-signature": s.header,
  });
  assert.equal(r.statusCode, 200, r.body);
}
async function ready(a: any, o: any) {
  await pay(o);
  for (const status of ["ACCEPTED", "READY"]) {
    const r = await call(
      "POST",
      `/api/orders/${o.id}/status`,
      a.restaurants[0].token,
      { status },
    );
    assert.equal(r.statusCode, 200, r.body);
  }
}
async function invariants() {
  const bad = (
    await db.query(`SELECT a.id FROM actors a WHERE a.role='rider' AND (
    a.active+a.reserved>a.capacity OR a.active<0 OR a.reserved<0 OR
    a.active<>(SELECT count(*) FROM orders o WHERE o.rider_id=a.id AND o.status IN ('READY','PICKED_UP')) OR
    a.reserved<>(SELECT count(*) FROM offers f WHERE f.rider_id=a.id AND f.status='PENDING'))`)
  ).rows;
  assert.deepEqual(bad, []);
  assert.equal(
    (
      await db.query(
        "SELECT order_id FROM offers WHERE status='ACCEPTED' GROUP BY order_id HAVING count(*)>1",
      )
    ).rowCount,
    0,
  );
}
test("OpenAPI is valid and documents required endpoints and request fields", async () => {
  const spec: any = app.swagger();
  await SwaggerParser.validate(JSON.parse(JSON.stringify(spec)));
  assert.equal(Object.keys(spec.paths).length >= 15, true);
  assert.ok(spec.paths["/api/orders"].post.requestBody);
  assert.ok(
    spec.paths["/api/orders/{id}/track"].get.responses["200"].content[
      "text/event-stream"
    ],
  );
});
test("JWT authentication, validation and ownership share one error format", async () => {
  let r = await call("GET", "/api/orders/missing");
  assert.equal(r.statusCode, 401);
  assert.ok(r.json().error.code);
  const a = await actors();
  const o = await place(a);
  r = await call("GET", `/api/orders/${o.id}`, a.customers[1].token);
  assert.equal(r.statusCode, 403);
  r = await call(
    "POST",
    `/api/riders/${a.riders[0].id}/location`,
    a.riders[0].token,
    { lat: 100, lng: 0 },
  );
  assert.equal(r.statusCode, 400);
  r = await call("POST", `/api/orders/${o.id}/status`, a.customers[0].token, {
    status: "READY",
  });
  assert.equal(r.statusCode, 403);
});
test("frontend assets and feature flags are public without exposing provider secrets", async () => {
  for (const path of [
    "/",
    "/assets/app.js",
    "/assets/client.js",
    "/assets/map.js",
    "/assets/leaflet.js",
    "/assets/leaflet.css",
    "/assets/styles.css",
    "/favicon.svg",
  ]) {
    const r = await call("GET", path);
    assert.equal(r.statusCode, 200, r.body.slice(0, 100));
    assert.ok(!r.body.includes("whsec_aiopen_r2_test"));
  }
  const home = await call("GET", "/");
  assert.ok(
    home.headers["content-security-policy"]?.includes("script-src 'self'"),
  );
  const config = await call("GET", "/api/ui/config");
  assert.deepEqual(config.json(), { demo_enabled: true, currency: "INR" });
  const blocked = await call("GET", "/assets/../../.env");
  assert.notEqual(blocked.statusCode, 200);
});
test("order lists are scoped to customer, restaurant and assigned rider roles", async () => {
  const a = await actors();
  const own = await place(a);
  await place(a, 1);
  const customer = await call("GET", "/api/orders", a.customers[0].token);
  assert.equal(customer.json().orders.length, 1);
  assert.equal(customer.json().orders[0].id, own.id);
  const restaurant = await call("GET", "/api/orders", a.restaurants[0].token);
  assert.equal(restaurant.json().orders.length, 2);
  const rider = await call("GET", "/api/orders", a.riders[0].token);
  assert.deepEqual(rider.json().orders, []);
  const profile = await call("GET", "/api/auth/me", a.restaurants[0].token);
  assert.equal(profile.json().role, "restaurant");
  assert.equal(typeof profile.json().lat, "number");
  assert.ok(!profile.json().password_hash);
});
test("demo payment helper signs server-side and checks ownership, role and feature flag", async () => {
  const a = await actors();
  const o = await place(a);
  assert.equal(
    (
      await call(
        "POST",
        `/api/eval/orders/${o.id}/pay`,
        a.customers[1].token,
        {},
      )
    ).statusCode,
    403,
  );
  assert.equal(
    (await call("POST", `/api/eval/orders/${o.id}/pay`, a.riders[0].token, {}))
      .statusCode,
    403,
  );
  const config = (await import("../src/config.js")).config;
  config.evalEnabled = false;
  try {
    assert.equal(
      (
        await call(
          "POST",
          `/api/eval/orders/${o.id}/pay`,
          a.customers[0].token,
          {},
        )
      ).statusCode,
      404,
    );
  } finally {
    config.evalEnabled = true;
  }
  const r = await call(
    "POST",
    `/api/eval/orders/${o.id}/pay`,
    a.customers[0].token,
    {},
  );
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(
    (await db.query("SELECT paid FROM orders WHERE id=$1", [o.id])).rows[0]
      .paid,
    true,
  );
  assert.equal(
    (
      await call(
        "POST",
        `/api/eval/orders/${o.id}/pay`,
        a.customers[0].token,
        {},
      )
    ).json().already_paid,
    true,
  );
});
test("registration hashes passwords, rejects admin self-registration and logs in", async () => {
  const b = {
    email: "test@example.com",
    password: "some-long-password",
    role: "customer",
  };
  let r = await call("POST", "/api/auth/register", undefined, b);
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.json().token);
  assert.notEqual(
    (await db.query("SELECT password_hash FROM actors")).rows[0].password_hash,
    b.password,
  );
  r = await call("POST", "/api/auth/login", undefined, {
    email: b.email,
    password: b.password,
  });
  assert.equal(r.statusCode, 200);
  r = await call("POST", "/api/auth/register", undefined, {
    ...b,
    email: "admin@example.com",
    role: "admin",
  });
  assert.equal(r.statusCode, 400);
});
test("fifty concurrent identical creations produce one order; changed payload conflicts", async () => {
  const a = await actors();
  const key = randomUUID();
  const orders = await Promise.all(
    Array.from({ length: 50 }, () => place(a, 0, key)),
  );
  assert.equal(new Set(orders.map((o) => o.id)).size, 1);
  const r = await call(
    "POST",
    "/api/orders",
    a.customers[0].token,
    {
      restaurant_id: a.restaurants[0].id,
      total: 700,
      delivery_address: { lat: near.lat + 0.005, lng: near.lng },
    },
    { "idempotency-key": key },
  );
  assert.equal(r.statusCode, 409);
});
test("only paid orders can be accepted and state skips are rejected", async () => {
  const a = await actors();
  const o = await place(a);
  let r = await call(
    "POST",
    `/api/orders/${o.id}/status`,
    a.restaurants[0].token,
    { status: "ACCEPTED" },
  );
  assert.equal(r.statusCode, 409);
  await pay(o);
  r = await call("POST", `/api/orders/${o.id}/status`, a.restaurants[0].token, {
    status: "READY",
  });
  assert.equal(r.statusCode, 409);
});
test("payment signature, amount, timestamp, raw-body tampering and replays are checked", async () => {
  const a = await actors();
  const o = await place(a);
  const s = signed(o);
  let r = await call("POST", "/api/payments/webhook", undefined, s.body, {
    "x-signature": `t=${Math.floor(Date.now() / 1000)},v1=${"00".repeat(32)}`,
  });
  assert.equal(r.statusCode, 401);
  r = await call(
    "POST",
    "/api/payments/webhook",
    undefined,
    { ...s.body, id: "tampered" },
    { "x-signature": s.header },
  );
  assert.equal(r.statusCode, 401);
  r = await call("POST", "/api/payments/webhook", undefined, s.body, {
    "x-signature": s.header.replace(/t=\d+/, "t=1"),
  });
  assert.equal(r.statusCode, 401);
  const wrong = signed(o, { data: { order_id: o.id, amount: 1 } });
  r = await call("POST", "/api/payments/webhook", undefined, wrong.body, {
    "x-signature": wrong.header,
  });
  assert.equal(r.statusCode, 409);
  const replies = await Promise.all(
    Array.from({ length: 15 }, () =>
      call("POST", "/api/payments/webhook", undefined, s.body, {
        "x-signature": s.header,
      }),
    ),
  );
  assert.equal(replies.filter((x) => x.statusCode === 200).length, 1);
  assert.equal((await db.query("SELECT * FROM payments")).rowCount, 1);
});
test("parallel dispatch produces one offer and parallel accepts one assignment", async () => {
  const a = await actors(10);
  const o = await place(a);
  await ready(a, o);
  await Promise.all(Array.from({ length: 40 }, () => dispatchOrder(o.id)));
  const offers = (await db.query("SELECT * FROM offers WHERE status='PENDING'"))
    .rows;
  assert.equal(offers.length, 1);
  await Promise.all(
    Array.from({ length: 30 }, () =>
      acceptOffer(offers[0].rider_id, offers[0].id),
    ),
  );
  assert.equal(
    (await db.query("SELECT rider_id FROM orders")).rows[0].rider_id,
    offers[0].rider_id,
  );
  await invariants();
});
test("twenty orders racing for one rider reserve no more than capacity two", async () => {
  const a = await actors();
  const orders = await Promise.all(Array.from({ length: 20 }, () => place(a)));
  await Promise.all(orders.map((o) => ready(a, o)));
  await Promise.all(orders.map((o) => dispatchOrder(o.id)));
  assert.ok(
    (await db.query("SELECT * FROM offers WHERE status='PENDING'")).rowCount! <=
      2,
  );
  await invariants();
  // Contended rider rows are skipped and retried by reconciliation.
  for (const o of orders) await dispatchOrder(o.id);
  assert.equal(
    (await db.query("SELECT * FROM offers WHERE status='PENDING'")).rowCount,
    2,
  );
  await invariants();
});
test("nearest eligible rider is offered and stale riders are excluded and cleaned", async () => {
  const a = await actors(2);
  const o = await place(a);
  await ready(a, o);
  await db.query("UPDATE actors SET lat=$2,lng=$3 WHERE id=$1", [
    a.restaurants[0].id,
    near.lat,
    near.lng,
  ]);
  await ping(a.riders[0].id, near);
  await ping(a.riders[1].id, { lat: near.lat + 0.01, lng: near.lng });
  await redis.set(
    `loc:${a.riders[0].id}`,
    JSON.stringify({ ...near, at: Date.now() - 61000 }),
  );
  await redis.zadd("riders:last_seen", Date.now() - 61000, a.riders[0].id);
  assert.equal(await location(a.riders[0].id), null);
  await dispatchOrder(o.id);
  assert.equal(
    (await db.query("SELECT rider_id FROM offers")).rows[0].rider_id,
    a.riders[1].id,
  );
  await cleanupLocations();
  assert.equal(await redis.zscore("riders:geo", a.riders[0].id), null);
});
test("late acceptance fails even before expiry job; redispatch selects another rider", async () => {
  const a = await actors(2);
  const o = await place(a);
  await ready(a, o);
  await dispatchOrder(o.id);
  const f = (await db.query("SELECT * FROM offers")).rows[0];
  await db.query(
    "UPDATE offers SET expires_at=now()-interval '1 second' WHERE id=$1",
    [f.id],
  );
  await assert.rejects(acceptOffer(f.rider_id, f.id), /OFFER_EXPIRED/);
  await dispatchOrder(o.id);
  const next = (await db.query("SELECT * FROM offers WHERE status='PENDING'"))
    .rows[0];
  assert.notEqual(next.rider_id, f.rider_id);
  await invariants();
});
test("acceptance racing cancellation preserves counters and prevents reassignment", async () => {
  const a = await actors();
  const o = await place(a);
  await ready(a, o);
  await dispatchOrder(o.id);
  const f = (await db.query("SELECT * FROM offers")).rows[0];
  const token = app.jwt.sign({ sub: "ops", role: "admin" });
  await Promise.allSettled([
    acceptOffer(f.rider_id, f.id),
    call("POST", `/api/orders/${o.id}/status`, token, { status: "CANCELLED" }),
  ]);
  assert.equal(
    (await db.query("SELECT status FROM orders")).rows[0].status,
    "CANCELLED",
  );
  await invariants();
});
test("batching rejects conflicting routes and plans pickup before delivery", async () => {
  const one = {
    id: "a",
    status: "READY",
    lat: near.lat + 0.01,
    lng: near.lng,
    pickup_lat: near.lat,
    pickup_lng: near.lng,
  };
  const two = { ...one, id: "b", lat: near.lat + 0.015 };
  assert.equal(batchCompatible(near, [one], two), true);
  assert.equal(
    batchCompatible(near, [one], { ...two, lat: near.lat - 0.1 }),
    false,
  );
  const route = planRoute(near, [one, two]);
  for (const id of ["a", "b"])
    assert.ok(
      route.stops.findIndex((s) => s.order_id === id && s.type === "pickup") <
        route.stops.findIndex(
          (s) => s.order_id === id && s.type === "delivery",
        ),
    );
});
test("dispatch refuses a second geographically conflicting order", async () => {
  const a = await actors();
  const o1 = await place(a);
  await db.query("UPDATE orders SET lat=$2 WHERE id=$1", [
    o1.id,
    near.lat + 0.03,
  ]);
  await ready(a, o1);
  await dispatchOrder(o1.id);
  const f = (await db.query("SELECT * FROM offers")).rows[0];
  await acceptOffer(f.rider_id, f.id);
  const o2 = await place(a);
  await db.query("UPDATE orders SET lat=$2 WHERE id=$1", [
    o2.id,
    near.lat - 0.1,
  ]);
  await ready(a, o2);
  await dispatchOrder(o2.id);
  assert.equal(
    (await db.query("SELECT * FROM offers WHERE order_id=$1", [o2.id]))
      .rowCount,
    0,
  );
  await invariants();
});
test("surge expands radius immediately when local demand exceeds supply", async () => {
  const a = await actors();
  await ping(a.riders[0].id, { lat: near.lat + 0.05, lng: near.lng });
  const o = await place(a);
  await ready(a, o);
  assert.equal((await surgeAt(near)).level, "CRITICAL");
  await dispatchOrder(o.id);
  assert.equal((await db.query("SELECT * FROM offers")).rowCount, 1);
});
test("rider location rate limiting has a consistent 429 response", async () => {
  const a = await actors();
  let last: any;
  for (let i = 0; i < 61; i++)
    last = await call(
      "POST",
      `/api/riders/${a.riders[0].id}/location`,
      a.riders[0].token,
      near,
    );
  assert.equal(last.statusCode, 429);
  assert.equal(last.json().error.code, "RATE_LIMIT_EXCEEDED");
  assert.ok(last.headers["retry-after"]);
});
test("two batched orders complete without leaking capacity; delivered orders cannot be cancelled", async () => {
  const a = await actors();
  const orders = [await place(a), await place(a)];
  for (const o of orders) {
    await ready(a, o);
    await dispatchOrder(o.id);
    const f = (await db.query("SELECT * FROM offers WHERE order_id=$1", [o.id]))
      .rows[0];
    assert.ok(f);
    await acceptOffer(f.rider_id, f.id);
  }
  assert.equal(
    (await db.query("SELECT active FROM actors WHERE id=$1", [a.riders[0].id]))
      .rows[0].active,
    2,
  );
  for (const o of orders)
    for (const status of ["PICKED_UP", "DELIVERED"]) {
      const r = await call(
        "POST",
        `/api/orders/${o.id}/status`,
        a.riders[0].token,
        { status },
      );
      assert.equal(r.statusCode, 200, r.body);
    }
  await invariants();
  const adminToken = app.jwt.sign({ sub: "ops", role: "admin" });
  assert.equal(
    (
      await call("POST", `/api/orders/${orders[0].id}/status`, adminToken, {
        status: "CANCELLED",
      })
    ).statusCode,
    409,
  );
});
test("offline rider acceptance is rejected and expiry racing acceptance preserves capacity", async () => {
  const a = await actors();
  const o = await place(a);
  await ready(a, o);
  await dispatchOrder(o.id);
  const f = (await db.query("SELECT * FROM offers")).rows[0];
  await redis.del(`loc:${f.rider_id}`);
  await assert.rejects(acceptOffer(f.rider_id, f.id), /RIDER_INELIGIBLE/);
  await ping(f.rider_id, near);
  await db.query(
    "UPDATE offers SET expires_at=clock_timestamp()-interval '1 millisecond' WHERE id=$1",
    [f.id],
  );
  await Promise.allSettled([
    acceptOffer(f.rider_id, f.id),
    dispatchOrder(o.id),
  ]);
  await invariants();
});
test("ops delay classification uses timestamps and role authorization", async () => {
  const a = await actors();
  const o = await place(a);
  await pay(o);
  await call("POST", `/api/orders/${o.id}/status`, a.restaurants[0].token, {
    status: "ACCEPTED",
  });
  await db.query(
    "UPDATE orders SET accepted_at=now()-interval '40 minutes' WHERE id=$1",
    [o.id],
  );
  assert.equal(
    (await call("GET", "/api/admin/delays", a.customers[0].token)).statusCode,
    403,
  );
  const token = app.jwt.sign({ sub: "ops", role: "admin" });
  const r = await call("GET", "/api/admin/delays", token);
  assert.equal(r.json().orders[0].delay_reason, "RESTAURANT_DELAY");
});
test("acceptance revalidates batching after another order is picked up", async () => {
  const a = await actors();
  const first = await place(a);
  await ready(a, first);
  await dispatchOrder(first.id);
  const f = (
    await db.query("SELECT * FROM offers WHERE order_id=$1", [first.id])
  ).rows[0];
  await acceptOffer(f.rider_id, f.id);
  const second = await place(a);
  await ready(a, second);
  await dispatchOrder(second.id);
  const pending = (
    await db.query("SELECT * FROM offers WHERE order_id=$1", [second.id])
  ).rows[0];
  assert.ok(pending);
  const picked = await call(
    "POST",
    `/api/orders/${first.id}/status`,
    a.riders[0].token,
    { status: "PICKED_UP" },
  );
  assert.equal(picked.statusCode, 200);
  await assert.rejects(
    acceptOffer(pending.rider_id, pending.id),
    /BATCH_ROUTE_CHANGED/,
  );
  await invariants();
});
test("AI executes authorized tools, returns their outputs to provider and ignores invented prose", async () => {
  const a = await actors();
  const o = await place(a);
  const r = await call("POST", "/api/support/ask", a.customers[0].token, {
    order_id: o.id,
    question: "Where is my order?",
  });
  assert.equal(r.statusCode, 200, r.body);
  const b = r.json();
  assert.equal(b.mode, "ai_tools");
  assert.equal(b.status, "PLACED");
  assert.ok(!b.answer.includes("DELIVERED"));
  assert.equal(modelCalls.length, 2);
  assert.ok(
    modelCalls[1].contents.some((i: any) =>
      i.parts.some(
        (p: any) =>
          p.functionResponse?.name === "get_order_status" &&
          p.functionResponse.response.result.status === "PLACED",
      ),
    ),
  );
  assert.equal(
    modelCalls[1].contents[1].parts[0].thoughtSignature,
    "opaque-test-signature",
  );
  assert.equal(b.provider, "gemini");
  assert.equal(b.model, "gemini-3.5-flash-lite");
});
test("AI cannot call tools on another customer order and falls back to real facts", async () => {
  const a = await actors();
  const o = await place(a);
  const other = await place(a, 1);
  const response = await askSupport(
    { sub: a.customers[0].id, role: "customer" },
    { order_id: o.id, question: "why late?" },
    async () => ({
      candidates: [
        {
          finishReason: "STOP",
          content: {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: "get_order_status",
                  args: { order_id: other.id },
                },
              },
            ],
          },
        },
      ],
    }),
  );
  assert.equal(response.mode, "tool_fallback");
  assert.equal(response.status, "PLACED");
});
test("missing Gemini key produces an explicitly labeled grounded fallback", async () => {
  const a = await actors();
  const o = await place(a);
  const response = await askSupport(
    { sub: a.customers[0].id, role: "customer" },
    { order_id: o.id, question: "Where is my order?" },
  );
  assert.equal(response.mode, "tool_fallback");
  assert.equal(response.fallback_reason, "AI_NOT_CONFIGURED");
  assert.equal(response.status, "PLACED");
  assert.equal(response.provider, "gemini");
  assert.ok(response.tools_used.includes("get_order_status"));
});
test("Gemini quota failures preserve real order facts with a safe fallback reason", async () => {
  const a = await actors();
  const o = await place(a);
  const response = await askSupport(
    { sub: a.customers[0].id, role: "customer" },
    { order_id: o.id, question: "Why is it late?" },
    async () => {
      throw new GeminiError("AI_RATE_LIMITED");
    },
  );
  assert.equal(response.mode, "tool_fallback");
  assert.equal(response.fallback_reason, "AI_RATE_LIMITED");
  assert.equal(response.status, "PLACED");
  assert.equal(response.delay_reason, "PAYMENT_PENDING");
  assert.ok(response.tools_used.includes("get_delay_reason"));
});
test("background worker consumes durable READY events and assigns without HTTP dispatch", async () => {
  const a = await actors();
  const o = await place(a);
  await ready(a, o);
  assert.equal((await db.query("SELECT * FROM offers")).rowCount, 0);
  const stop = startWorkers(console.error);
  try {
    await publishOutbox();
    for (let i = 0; i < 50; i++) {
      if (
        (await db.query("SELECT * FROM offers WHERE order_id=$1", [o.id]))
          .rowCount
      )
        break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(
      (await db.query("SELECT * FROM offers WHERE order_id=$1", [o.id]))
        .rowCount,
      1,
    );
  } finally {
    await stop();
  }
});
test("SSE sends initial snapshot, live location, updated ETA and rejects unrelated customers", async () => {
  const a = await actors();
  const o = await place(a);
  await ready(a, o);
  await dispatchOrder(o.id);
  const f = (await db.query("SELECT * FROM offers")).rows[0];
  await acceptOffer(f.rider_id, f.id);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as any;
  const controller = new AbortController();
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/orders/${o.id}/track`,
      {
        headers: { authorization: `Bearer ${a.customers[0].token}` },
        signal: controller.signal,
      },
    );
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    let text = "";
    while (!text.includes("event: update")) {
      const next = await reader.read();
      text += new TextDecoder().decode(next.value);
    }
    assert.ok(text.includes("eta_minutes"));
    await ping(f.rider_id, { lat: near.lat + 0.002, lng: near.lng });
    let updated = "";
    while (!updated.includes(String(near.lat + 0.002))) {
      const next = await reader.read();
      updated += new TextDecoder().decode(next.value);
    }
    assert.ok(updated.includes("event: update"));
    const denied = await fetch(
      `http://127.0.0.1:${address.port}/api/orders/${o.id}/track`,
      { headers: { authorization: `Bearer ${a.customers[1].token}` } },
    );
    assert.equal(denied.status, 403);
  } finally {
    controller.abort();
  }
});

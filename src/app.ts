import Fastify from "fastify";
import jwt from "@fastify/jwt";
import swagger from "@fastify/swagger";
import swaggerUI from "@fastify/swagger-ui";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { config } from "./config.js";
import { ApiError, db, redis, fail, tx, closeInfra } from "./infra.js";
import {
  createOrder,
  getOrder,
  changeStatus,
  paymentWebhook,
  requireRole,
  type Principal,
} from "./orders.js";
import {
  acceptOffer,
  rejectOffer,
  riderOrders,
  surgeAt,
  startWorkers,
} from "./dispatch.js";
import { ping, location } from "./geo.js";
import { planRoute } from "./routing.js";
import { TrackingHub, snapshot } from "./tracking.js";
import { askSupport, type ModelTransport } from "./support.js";
import { register, login } from "./auth.js";
import { registerFrontend } from "./frontend.js";
import {
  routeSchema,
  evalSchema,
  pointSchema,
  createOrderSchema,
  supportSchema,
  registerSchema,
} from "./docs.js";

export async function buildApp(
  options: { workers?: boolean; model?: ModelTransport } = {},
) {
  const app = Fastify({
    logger:
      config.LOG_LEVEL === "silent"
        ? false
        : {
            level: config.LOG_LEVEL,
            redact: [
              "req.headers.authorization",
              "req.headers.x-signature",
              "password",
              "token",
            ],
          },
    bodyLimit: 1024 * 1024,
    requestTimeout: 30000,
  });
  await app.register(jwt, {
    secret: config.JWT_SECRET,
    sign: { expiresIn: "24h" },
    verify: { algorithms: ["HS256"] },
  });
  await app.register(swagger, {
    openapi: {
      info: {
        title: "Tomato Live Delivery API",
        version: "2.0.0",
        description:
          "Amounts use integer minor currency units. Paid orders require explicit restaurant acceptance. JWT bearer authentication. SSE tracking is documented on its endpoint.",
      },
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
        },
      },
    },
  });
  await app.register(swaggerUI, { routePrefix: "/docs" });
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (r: any, raw, done) => {
      r.rawBody = raw;
      try {
        done(null, JSON.parse(String(raw)));
      } catch {
        done(new ApiError("INVALID_JSON", 400));
      }
    },
  );
  app.setErrorHandler((e: any, r, s) => {
    let code =
      e instanceof ApiError
        ? e.code
        : e instanceof z.ZodError || e.validation
          ? "VALIDATION_ERROR"
          : e.code?.startsWith("FST_JWT") || e.statusCode === 401
            ? "UNAUTHORIZED"
            : e.code === "23505"
              ? "CONFLICT"
              : "INTERNAL_ERROR";
    let status =
      e instanceof ApiError
        ? e.statusCode
        : e instanceof z.ZodError || e.validation
          ? 400
          : e.statusCode === 401
            ? 401
            : e.code === "23505"
              ? 409
              : e.statusCode && e.statusCode < 500
                ? e.statusCode
                : 500;
    if (
      ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "57P01"].includes(e.code) ||
      e.message?.includes("max retries")
    ) {
      code = "DEPENDENCY_UNAVAILABLE";
      status = 503;
    }
    if (status >= 500) r.log.error({ err: e }, "Request failed");
    return s.code(status).send({
      error: {
        code,
        message:
          e instanceof ApiError
            ? e.message
            : status >= 500
              ? "Service temporarily unavailable."
              : code,
        request_id: r.id,
        ...(e instanceof z.ZodError ? { details: e.issues } : {}),
      },
    });
  });
  app.setNotFoundHandler((_r, _s) => {
    fail("NOT_FOUND", 404);
  });
  app.addHook("onRequest", async (r: any, s) => {
    const path = r.url.split("?")[0];
    const publicRoute =
      path.startsWith("/docs") ||
      [
        "/",
        "/favicon.svg",
        "/assets/app.js",
        "/assets/client.js",
        "/assets/map.js",
        "/assets/leaflet.js",
        "/assets/leaflet.css",
        "/assets/styles.css",
        "/api/ui/config",
        "/health",
        "/ready",
        "/openapi.json",
        "/api/auth/register",
        "/api/auth/login",
        "/api/eval/actors",
        "/api/payments/webhook",
      ].includes(path);
    if (!publicRoute) {
      await r.jwtVerify();
      if (!["customer", "restaurant", "rider", "admin"].includes(r.user.role))
        fail("UNAUTHORIZED", 401);
    }
    if (
      path.startsWith("/docs") ||
      [
        "/",
        "/favicon.svg",
        "/assets/app.js",
        "/assets/client.js",
        "/assets/map.js",
        "/assets/leaflet.js",
        "/assets/leaflet.css",
        "/assets/styles.css",
        "/api/ui/config",
        "/health",
        "/ready",
        "/openapi.json",
      ].includes(path)
    )
      return;
    const category = path.includes("/support/")
      ? "support"
      : path.includes("/location")
        ? "location"
        : path.includes("/auth/")
          ? "auth"
          : path === "/api/eval/actors"
            ? "eval"
            : path === "/api/payments/webhook"
              ? "webhook"
              : "api";
    const limits: Record<string, number> = {
      support: 20,
      location: 60,
      auth: 20,
      eval: 30,
      webhook: 3000,
      api: 600,
    };
    const key = `rate:${category}:${r.user?.sub || r.ip}:${Math.floor(Date.now() / 60000)}`;
    const count = (await redis.eval(
      "local n=redis.call('INCR',KEYS[1]);if n==1 then redis.call('EXPIRE',KEYS[1],120) end;return n",
      1,
      key,
    )) as number;
    if (count > limits[category] * config.RATE_LIMIT_MULTIPLIER) {
      s.header("Retry-After", 60);
      fail("RATE_LIMIT_EXCEEDED", 429);
    }
  });
  const route = (
    method: "GET" | "POST",
    url: string,
    summary: string,
    handler: any,
    body?: z.ZodType,
    publicRoute = false,
  ) =>
    app.route({
      method,
      url,
      schema: routeSchema(url, method, summary, body, publicRoute),
      handler,
    });
  const user = (r: any) => r.user as Principal;
  const ownRider = (r: any) => {
    requireRole(user(r), ["rider"]);
    if (r.params.id !== r.user.sub) fail("FORBIDDEN", 403);
  };
  route(
    "GET",
    "/health",
    "Process liveness",
    async () => ({ ok: true }),
    undefined,
    true,
  );
  route(
    "GET",
    "/ready",
    "Database and Redis readiness",
    async () => {
      await db.query("SELECT 1");
      await redis.ping();
      return { ok: true };
    },
    undefined,
    true,
  );
  route(
    "GET",
    "/openapi.json",
    "OpenAPI specification",
    async () => app.swagger(),
    undefined,
    true,
  );
  route(
    "POST",
    "/api/auth/register",
    "Register a customer, restaurant or rider",
    async (r: any) => {
      const a = await register(r.body);
      return { ...a, token: app.jwt.sign({ sub: a.id, role: a.role }) };
    },
    registerSchema,
    true,
  );
  route(
    "POST",
    "/api/auth/login",
    "Log in and obtain a JWT",
    async (r: any) => {
      const a = await login(r.body);
      return { ...a, token: app.jwt.sign({ sub: a.id, role: a.role }) };
    },
    z.object({ email: z.email(), password: z.string().min(1).max(128) }),
    true,
  );
  route("GET", "/api/auth/me", "Authenticated identity", async (r: any) => {
    const actor = (
      await db.query(
        "SELECT id,role,capacity,lat,lng FROM actors WHERE id=$1",
        [r.user.sub],
      )
    ).rows[0];
    if (!actor) fail("UNAUTHORIZED", 401);
    return actor;
  });
  await registerFrontend(app);
  route(
    "POST",
    "/api/eval/actors",
    "Generate evaluation actors when enabled",
    async (r: any) => {
      if (!config.evalEnabled) fail("NOT_FOUND", 404);
      const b = evalSchema.parse(r.body);
      const result: any = { riders: [], restaurants: [], customers: [] };
      await tx(async (c) => {
        for (const [plural, kind] of [
          ["riders", "rider"],
          ["restaurants", "restaurant"],
          ["customers", "customer"],
        ] as const) {
          for (let i = 0; i < b[plural]; i++) {
            const id = randomUUID();
            const p = {
              lat: b.near.lat + (Math.random() - 0.5) * 0.004,
              lng: b.near.lng + (Math.random() - 0.5) * 0.004,
            };
            await c.query(
              "INSERT INTO actors(id,role,capacity,lat,lng) VALUES($1,$2,$3,$4,$5)",
              [id, kind, b.rider_capacity, p.lat, p.lng],
            );
            result[plural].push({
              id,
              token: app.jwt.sign({ sub: id, role: kind }),
              ...(kind === "rider" ? { capacity: b.rider_capacity } : {}),
            });
            if (kind === "rider") await ping(id, p);
          }
        }
      });
      return result;
    },
    evalSchema,
    true,
  );
  route(
    "POST",
    "/api/orders",
    "Create an idempotent order",
    async (r: any, s: any) =>
      s
        .code(201)
        .send(await createOrder(user(r), r.body, r.headers["idempotency-key"])),
    createOrderSchema,
  );
  route("GET", "/api/orders/:id", "Get an authorized order", async (r: any) =>
    getOrder(user(r), r.params.id),
  );
  route(
    "GET",
    "/api/orders/:id/history",
    "Order status timeline",
    async (r: any) => {
      await getOrder(user(r), r.params.id);
      return {
        history: (
          await db.query(
            "SELECT status,at FROM history WHERE order_id=$1 ORDER BY at",
            [r.params.id],
          )
        ).rows,
      };
    },
  );
  route(
    "POST",
    "/api/orders/:id/status",
    "Apply an authorized legal state transition",
    async (r: any) => changeStatus(user(r), r.params.id, r.body.status),
    z.object({
      status: z.enum([
        "ACCEPTED",
        "READY",
        "PICKED_UP",
        "DELIVERED",
        "CANCELLED",
      ]),
    }),
  );
  route(
    "POST",
    "/api/payments/webhook",
    "Verify a signed payment webhook; replays return 409",
    async (r: any) =>
      paymentWebhook(String(r.headers["x-signature"] || ""), r.rawBody, r.body),
    z.object({
      id: z.string().min(1).max(200),
      type: z.literal("payment.succeeded"),
      data: z.object({ order_id: z.string(), amount: z.number().int().min(1) }),
    }),
    true,
  );
  route(
    "POST",
    "/api/riders/:id/location",
    "Update rider GPS; online for sixty seconds",
    async (r: any) => {
      ownRider(r);
      return {
        ok: true,
        location: await ping(r.params.id, pointSchema.parse(r.body)),
      };
    },
    pointSchema,
  );
  route(
    "GET",
    "/api/riders/:id/offers",
    "List unexpired pending offers",
    async (r: any) => {
      ownRider(r);
      return {
        offers: (
          await db.query(
            "SELECT id AS offer_id,order_id,expires_at,surge FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at>clock_timestamp() ORDER BY expires_at",
            [r.params.id],
          )
        ).rows,
      };
    },
  );
  route(
    "POST",
    "/api/riders/:id/offers/:offerId/accept",
    "Accept a reserved delivery offer",
    async (r: any) => {
      ownRider(r);
      return acceptOffer(r.params.id, r.params.offerId);
    },
  );
  route(
    "POST",
    "/api/riders/:id/offers/:offerId/reject",
    "Reject an offer and trigger redispatch",
    async (r: any) => {
      ownRider(r);
      await rejectOffer(r.params.id, r.params.offerId);
      return { ok: true };
    },
  );
  route(
    "GET",
    "/api/riders/:id/assignments",
    "Current deliveries and suggested route",
    async (r: any) => {
      ownRider(r);
      const orders = await riderOrders(db, r.params.id, "", false);
      const loc = await location(r.params.id);
      return {
        orders,
        route: loc && orders.length <= 2 ? planRoute(loc, orders) : null,
      };
    },
  );
  const hub = new TrackingHub();
  await hub.start((e) => app.log.error(e));
  route(
    "GET",
    "/api/orders/:id/track",
    "Subscribe to authorized live order tracking",
    async (r: any, s: any) => {
      await getOrder(user(r), r.params.id);
      requireRole(user(r), ["customer", "admin"]);
      s.hijack();
      s.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      s.raw.write("retry: 3000\n\n");
      hub.attach(r.params.id, s.raw);
      const remaining = Math.max(1, r.user.exp * 1000 - Date.now());
      const expiry = setTimeout(() => s.raw.end(), remaining);
      s.raw.on("close", () => clearTimeout(expiry));
    },
  );
  route(
    "POST",
    "/api/support/ask",
    "Grounded AI tool calling for order support",
    async (r: any) => askSupport(user(r), r.body, options.model),
    supportSchema,
  );
  route(
    "GET",
    "/api/admin/stats",
    "Operational order and rider metrics",
    async (r: any) => {
      requireRole(user(r), ["admin"]);
      return {
        orders: (
          await db.query(
            "SELECT status,count(*)::int AS count FROM orders GROUP BY status",
          )
        ).rows,
        riders: (
          await db.query(
            "SELECT count(*)::int AS total,coalesce(sum(active),0)::int AS active,coalesce(sum(reserved),0)::int AS reserved FROM actors WHERE role='rider'",
          )
        ).rows[0],
      };
    },
  );
  route(
    "GET",
    "/api/admin/delays",
    "Classify live delay reasons for operations",
    async (r: any) => {
      requireRole(user(r), ["admin"]);
      const rows = (
        await db.query(
          "SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 500",
        )
      ).rows;
      return {
        orders: (await Promise.all(rows.map(snapshot))).filter(
          (o) => o.delay_reason !== "NONE",
        ),
      };
    },
  );
  route(
    "GET",
    "/api/admin/zones",
    "Surge demand around a geographic point",
    async (r: any) => {
      requireRole(user(r), ["admin"]);
      const p = z
        .object({
          lat: z.coerce.number().min(-85).max(85),
          lng: z.coerce.number().min(-180).max(180),
        })
        .parse(r.query);
      return surgeAt(p);
    },
  );
  const stop =
    (options.workers ?? config.RUN_WORKER === "true")
      ? startWorkers((e) => app.log.error(e))
      : null;
  app.addHook("preClose", async () => {
    if (stop) await stop();
    await hub.close();
  });
  return app;
}

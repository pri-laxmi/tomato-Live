import type { FastifyInstance } from "fastify";
import { readFile } from "node:fs/promises";
import { createHmac, randomUUID } from "node:crypto";
import { config } from "./config.js";
import { db, fail } from "./infra.js";
import {
  getOrder,
  paymentWebhook,
  requireRole,
  type Principal,
} from "./orders.js";
import { routeSchema } from "./docs.js";

export async function registerFrontend(app: FastifyInstance) {
  const assets: Record<string, { file: string; type: string }> = {
    "/": { file: "index.html", type: "text/html; charset=utf-8" },
    "/assets/app.js": {
      file: "app.js",
      type: "text/javascript; charset=utf-8",
    },
    "/assets/leaflet.js": {
      file: "../node_modules/leaflet/dist/leaflet.js",
      type: "text/javascript; charset=utf-8",
    },
    "/assets/leaflet.css": {
      file: "../node_modules/leaflet/dist/leaflet.css",
      type: "text/css; charset=utf-8",
    },
    "/assets/map.js": {
      file: "map.js",
      type: "text/javascript; charset=utf-8",
    },
    "/assets/client.js": {
      file: "client.js",
      type: "text/javascript; charset=utf-8",
    },
    "/assets/styles.css": {
      file: "styles.css",
      type: "text/css; charset=utf-8",
    },
    "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml" },
  };
  for (const [url, asset] of Object.entries(assets))
    app.get(url, { schema: { hide: true } }, async (_r, s) => {
      s.header("Cache-Control", "no-cache")
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "strict-origin-when-cross-origin");
      if (url === "/")
        s.header(
          "Content-Security-Policy",
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://tile.openstreetmap.org; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        );
      return s
        .type(asset.type)
        .send(
          await readFile(new URL(`../public/${asset.file}`, import.meta.url)),
        );
    });
  app.get(
    "/api/ui/config",
    {
      schema: routeSchema(
        "/api/ui/config",
        "GET",
        "Frontend feature availability",
        undefined,
        true,
      ),
    },
    async () => ({ demo_enabled: config.evalEnabled, currency: "INR" }),
  );
  app.get(
    "/api/orders",
    {
      schema: {
        ...routeSchema(
          "/api/orders",
          "GET",
          "List orders owned by the authenticated role",
        ),
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
          },
        },
      },
    },
    async (r: any) => {
      const user = r.user as Principal;
      const columns: Record<string, string> = {
        customer: "customer_id",
        restaurant: "restaurant_id",
        rider: "rider_id",
      };
      const where = user.role === "admin" ? "TRUE" : `${columns[user.role]}=$1`;
      const params =
        user.role === "admin" ? [r.query.limit] : [user.sub, r.query.limit];
      const limitParam = user.role === "admin" ? "$1" : "$2";
      return {
        orders: (
          await db.query(
            `SELECT * FROM orders WHERE ${where} ORDER BY created_at DESC LIMIT ${limitParam}`,
            params,
          )
        ).rows,
      };
    },
  );
  app.get(
    "/api/restaurants/:id",
    {
      schema: routeSchema(
        "/api/restaurants/:id",
        "GET",
        "Public restaurant pickup coordinates for authenticated users",
      ),
    },
    async (r: any) => {
      const restaurant = (
        await db.query(
          "SELECT id,lat,lng FROM actors WHERE id=$1 AND role='restaurant'",
          [r.params.id],
        )
      ).rows[0];
      if (!restaurant) fail("NOT_FOUND", 404);
      return restaurant;
    },
  );
  app.post(
    "/api/eval/orders/:id/pay",
    {
      schema: routeSchema(
        "/api/eval/orders/:id/pay",
        "POST",
        "Confirm a demo payment through the signed mock provider",
      ),
    },
    async (r: any) => {
      if (!config.evalEnabled) fail("NOT_FOUND", 404);
      requireRole(r.user, ["customer"]);
      const o = await getOrder(r.user, r.params.id);
      if (o.status === "CANCELLED") fail("ORDER_CANCELLED");
      if (o.paid) return { ok: true, already_paid: true };
      const body = {
        id: randomUUID(),
        type: "payment.succeeded",
        data: { order_id: o.id, amount: o.total },
      };
      const raw = JSON.stringify(body),
        timestamp = Math.floor(Date.now() / 1000);
      const signature = createHmac("sha256", config.PAYMENT_WEBHOOK_SECRET)
        .update(`${timestamp}.${raw}`)
        .digest("hex");
      await paymentWebhook(`t=${timestamp},v1=${signature}`, raw, body);
      return { ok: true };
    },
  );
}

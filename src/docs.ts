import { z } from "zod";
import { createOrderSchema, pointSchema } from "./orders.js";
import { supportSchema } from "./support.js";
import { registerSchema } from "./auth.js";
export const evalSchema = z.object({
  riders: z.number().int().min(0).max(1000),
  restaurants: z.number().int().min(0).max(1000),
  customers: z.number().int().min(0).max(2000),
  near: pointSchema,
  rider_capacity: z.number().int().min(1).max(10).default(2),
});
const json = (schema: z.ZodType) => {
  const result: any = z.toJSONSchema(schema, { target: "draft-7" });
  delete result.$schema;
  return result;
};
const generic = { type: "object", additionalProperties: true };
const orderResponse = {
  type: "object",
  required: ["id", "status", "total"],
  additionalProperties: true,
  properties: {
    id: { type: "string" },
    status: {
      type: "string",
      enum: [
        "PLACED",
        "ACCEPTED",
        "READY",
        "PICKED_UP",
        "DELIVERED",
        "CANCELLED",
      ],
    },
    total: { type: "integer", description: "Integer minor currency units" },
    paid: { type: "boolean" },
    rider_id: { type: "string", nullable: true },
  },
};
const actor = {
  type: "object",
  required: ["id", "token"],
  properties: {
    id: { type: "string" },
    token: { type: "string" },
    capacity: { type: "integer" },
  },
};
const error = {
  type: "object",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message", "request_id"],
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        request_id: { type: "string" },
        details: {},
      },
    },
  },
};
export function routeSchema(
  path: string,
  method: string,
  summary: string,
  body?: z.ZodType,
  publicRoute = false,
): any {
  const params = [...path.matchAll(/:([a-zA-Z]+)/g)].map((m) => m[1]);
  const schema: any = {
    summary,
    tags: [path.split("/")[2] || "health"],
    security: publicRoute ? [] : [{ bearerAuth: [] }],
    response: {
      200: generic,
      400: error,
      401: error,
      403: error,
      404: error,
      409: error,
      429: error,
      500: error,
      503: error,
    },
  };
  if (params.length)
    schema.params = {
      type: "object",
      properties: Object.fromEntries(
        params.map((p) => [p, { type: "string", minLength: 1 }]),
      ),
      required: params,
    };
  if (body) schema.body = json(body);
  if (
    path === "/api/orders/:id" ||
    path === "/api/orders/:id/status" ||
    path.endsWith("/accept")
  )
    schema.response[200] = orderResponse;
  if (path === "/api/eval/actors")
    schema.response[200] = {
      type: "object",
      required: ["riders", "restaurants", "customers"],
      properties: Object.fromEntries(
        ["riders", "restaurants", "customers"].map((key) => [
          key,
          { type: "array", items: actor },
        ]),
      ),
    };
  if (path.endsWith("/offers"))
    schema.response[200] = {
      type: "object",
      required: ["offers"],
      properties: {
        offers: {
          type: "array",
          items: {
            type: "object",
            required: ["offer_id", "order_id"],
            properties: {
              offer_id: { type: "string" },
              order_id: { type: "string" },
              expires_at: { type: "string", format: "date-time" },
              surge: generic,
            },
          },
        },
      },
    };
  if (path === "/api/support/ask")
    schema.response[200] = {
      type: "object",
      required: ["answer", "order_id", "status", "mode", "tools_used"],
      additionalProperties: true,
      properties: {
        answer: { type: "string" },
        order_id: { type: "string" },
        status: { type: "string" },
        mode: { type: "string", enum: ["ai_tools", "tool_fallback"] },
        provider: { type: "string", enum: ["gemini"] },
        model: { type: "string", example: "gemini-3.5-flash-lite" },
        tools_used: { type: "array", items: { type: "string" } },
        eta_minutes: { type: "number", nullable: true },
        delay_reason: { type: "string" },
      },
    };
  if (path === "/api/admin/zones")
    schema.querystring = {
      type: "object",
      required: ["lat", "lng"],
      properties: {
        lat: { type: "number", minimum: -85, maximum: 85 },
        lng: { type: "number", minimum: -180, maximum: 180 },
      },
    };
  if (path === "/api/orders" && method === "POST") {
    schema.headers = {
      type: "object",
      properties: {
        "idempotency-key": { type: "string", minLength: 1, maxLength: 200 },
      },
      required: ["idempotency-key"],
    };
    schema.response[201] = orderResponse;
  }
  if (path === "/api/payments/webhook")
    schema.headers = {
      type: "object",
      properties: {
        "x-signature": {
          type: "string",
          description:
            "t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + . + raw body)>",
        },
      },
      required: ["x-signature"],
    };
  if (path.endsWith("/track"))
    schema.response[200] = {
      description:
        "SSE stream. Bearer header required. Initial snapshot, update events and heartbeat comments. Reconnect receives a fresh snapshot.",
      content: { "text/event-stream": { schema: { type: "string" } } },
    };
  return schema;
}
export { createOrderSchema, pointSchema, supportSchema, registerSchema };

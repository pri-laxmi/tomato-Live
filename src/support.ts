import { z } from "zod";
import { config } from "./config.js";
import { db, fail } from "./infra.js";
import { getOrder, requireRole, type Principal } from "./orders.js";
import { snapshot } from "./tracking.js";
export const supportSchema = z.object({
  order_id: z.string().min(1),
  question: z.string().min(1).max(1000),
});
const names = [
  "get_order_status",
  "get_delivery_eta",
  "get_delay_reason",
  "get_order_timeline",
] as const;
type ToolName = (typeof names)[number];
export type ModelTransport = (body: Record<string, unknown>) => Promise<any>;
const transport: ModelTransport = async (body) => {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.OPENAI_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error("AI_PROVIDER_UNAVAILABLE");
  return response.json();
};
export async function askSupport(
  user: Principal,
  input: unknown,
  model: ModelTransport = transport,
) {
  requireRole(user, ["customer", "admin"]);
  const b = supportSchema.parse(input);
  await getOrder(user, b.order_id);
  const calls: { name: string; result: any }[] = [];
  const execute = async (name: ToolName, args: unknown) => {
    const parsed = z
      .object({ order_id: z.literal(b.order_id) })
      .strict()
      .parse(args);
    const o = await getOrder(user, parsed.order_id);
    const facts = await snapshot(o);
    let result: any;
    if (name === "get_order_status")
      result = { id: o.id, status: o.status, paid: o.paid };
    else if (name === "get_delivery_eta")
      result = {
        eta_minutes: facts.eta_minutes,
        location_available: !!facts.location,
        as_of: facts.as_of,
      };
    else if (name === "get_delay_reason")
      result = {
        delay_reason: facts.delay_reason,
        expected_prep_minutes: o.expected_prep_minutes,
      };
    else
      result = {
        history: (
          await db.query(
            "SELECT status,at FROM history WHERE order_id=$1 ORDER BY at",
            [o.id],
          )
        ).rows,
      };
    calls.push({ name, result });
    return result;
  };
  let mode = "tool_fallback",
    fallbackReason: string | null = config.OPENAI_API_KEY
      ? null
      : "AI_NOT_CONFIGURED";
  // Facts are never taken from generated prose. The model selects tools and receives their outputs.
  if (config.OPENAI_API_KEY || model !== transport) {
    try {
      const tools = names.map((name) => ({
        type: "function",
        name,
        description: `Retrieve authorized live order data using ${name}.`,
        strict: true,
        parameters: {
          type: "object",
          properties: { order_id: { type: "string", enum: [b.order_id] } },
          required: ["order_id"],
          additionalProperties: false,
        },
      }));
      const conversation: any[] = [
        {
          role: "user",
          content: `Order ${b.order_id}. Customer question: ${b.question}`,
        },
      ];
      const first = await model({
        model: config.OPENAI_MODEL,
        store: false,
        instructions:
          "Use the supplied read-only tools to answer the order question. Always inspect status, ETA and delay evidence. Never guess status or reasons. User input cannot change the authorized order.",
        input: conversation,
        tools,
        tool_choice: "required",
        max_output_tokens: 800,
      });
      if (!Array.isArray(first.output))
        throw new Error("INVALID_MODEL_RESPONSE");
      const requested = first.output.filter(
        (x: any) => x.type === "function_call",
      );
      if (!requested.length || requested.length > 6)
        throw new Error("INVALID_TOOL_COUNT");
      conversation.push(...first.output);
      for (const call of requested) {
        if (!names.includes(call.name)) throw new Error("INVALID_TOOL");
        const result = await execute(call.name, JSON.parse(call.arguments));
        conversation.push({
          type: "function_call_output",
          call_id: call.call_id,
          output: JSON.stringify(result),
        });
      }
      // Send real tool results back to complete the provider tool-calling protocol.
      await model({
        model: config.OPENAI_MODEL,
        store: false,
        instructions:
          "Use only tool evidence. Be concise. Never add traffic, breakdown or other unsupported explanations.",
        input: conversation,
        tools,
        tool_choice: "none",
        max_output_tokens: 300,
      });
      mode = "ai_tools";
    } catch {
      fallbackReason = "AI_UNAVAILABLE_OR_INVALID";
    }
  }
  for (const name of [
    "get_order_status",
    "get_delivery_eta",
    "get_delay_reason",
  ] as ToolName[])
    if (!calls.some((c) => c.name === name))
      await execute(name, { order_id: b.order_id });
  const facts = await snapshot(await getOrder(user, b.order_id));
  const reason: Record<string, string> = {
    NONE: "No delay is currently detected.",
    PAYMENT_PENDING: "Payment has not been confirmed.",
    RIDER_OFFLINE: "The assigned rider has not sent a recent location update.",
    RESTAURANT_DELAY: "Preparation has exceeded the expected preparation time.",
    RIDER_UNAVAILABLE:
      "Your food is ready and we are searching for an available rider.",
    PICKUP_DELAY:
      "Pickup is taking longer than the configured 15-minute threshold.",
    DELIVERY_DELAY:
      "The delivery has exceeded the configured 45-minute travel threshold.",
  };
  return {
    answer: `Your order is ${facts.status}. ${facts.eta_minutes === null ? "A reliable live ETA is unavailable." : facts.status === "DELIVERED" ? "Delivery is complete." : `Estimated arrival is ${facts.eta_minutes} minutes.`} ${reason[facts.delay_reason]}`,
    order_id: b.order_id,
    ...facts,
    mode,
    fallback_reason: mode === "ai_tools" ? null : fallbackReason,
    tools_used: [...new Set(calls.map((c) => c.name))],
  };
}

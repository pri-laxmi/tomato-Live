import { z } from "zod";
import { config } from "./config.js";
import { db } from "./infra.js";
import { getOrder, requireRole, type Principal } from "./orders.js";
import { snapshot } from "./tracking.js";
import {
  callGeminiTools,
  createGeminiTransport,
  GeminiError,
  type ModelTransport,
  type ToolName,
} from "./gemini.js";
export type { ModelTransport } from "./gemini.js";
export const supportSchema = z.object({
  order_id: z.string().min(1),
  question: z.string().min(1).max(1000),
});
const transport = createGeminiTransport({
  apiKey: config.GEMINI_API_KEY || "",
  model: config.GEMINI_MODEL,
});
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
    fallbackReason: string | null = config.GEMINI_API_KEY
      ? null
      : "AI_NOT_CONFIGURED";
  // Facts are never taken from generated prose. The model selects tools and receives their outputs.
  if (config.GEMINI_API_KEY || model !== transport) {
    try {
      await callGeminiTools(model, b.order_id, b.question, execute);
      mode = "ai_tools";
    } catch (error) {
      fallbackReason =
        error instanceof GeminiError ? error.code : "AI_UNAVAILABLE_OR_INVALID";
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
    provider: "gemini",
    model: config.GEMINI_MODEL,
    fallback_reason: mode === "ai_tools" ? null : fallbackReason,
    tools_used: [...new Set(calls.map((c) => c.name))],
  };
}

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  callGeminiTools,
  createGeminiTransport,
  GeminiError,
  type ModelTransport,
} from "../src/gemini.js";

const orderId = "authorized-order";
const fakeKey = "test-only-placeholder-credential";
const candidate = (parts: unknown[], finishReason = "STOP") => ({
  candidates: [{ finishReason, content: { role: "model", parts } }],
});
const toolPart = (
  name = "get_order_status",
  args: unknown = { order_id: orderId },
  id = "call-1",
) => ({
  functionCall: { name, args, id },
  thoughtSignature: "opaque-test-signature",
});
const complete = candidate([{ text: "Grounded result." }]);

test("Gemini transport uses fixed native endpoint and header authentication without a key in URL or body", async () => {
  const expected = candidate([toolPart()]);
  let seen = 0;
  const transport = createGeminiTransport({
    apiKey: fakeKey,
    model: "gemini-3.5-flash-lite",
    fetchImpl: async (url, init) => {
      seen++;
      assert.equal(
        url,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
      );
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-goog-api-key"), fakeKey);
      assert.equal(headers.get("authorization"), null);
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal instanceof AbortSignal);
      assert.ok(!String(url).includes(fakeKey));
      assert.ok(!String(init?.body).includes(fakeKey));
      assert.deepEqual(JSON.parse(String(init?.body)), {
        contents: [{ role: "user", parts: [{ text: "test" }] }],
      });
      return Response.json(expected);
    },
  });
  assert.deepEqual(
    await transport({
      contents: [{ role: "user", parts: [{ text: "test" }] }],
    }),
    expected,
  );
  assert.equal(seen, 1);
});

test("Gemini tool exchange preserves signatures and sends ordered structured results with call IDs", async () => {
  const parts = [
    toolPart(),
    toolPart("get_delivery_eta", { order_id: orderId }, "call-2"),
  ];
  const requests: any[] = [];
  const executed: string[] = [];
  const transport: ModelTransport = async (body) => {
    requests.push(structuredClone(body));
    return requests.length === 1 ? candidate(parts) : complete;
  };
  await callGeminiTools(
    transport,
    orderId,
    "Where is my order?",
    async (name, args) => {
      executed.push(name);
      assert.deepEqual(args, { order_id: orderId });
      return name === "get_order_status"
        ? { status: "READY" }
        : { eta_minutes: 8 };
    },
  );
  assert.deepEqual(executed, ["get_order_status", "get_delivery_eta"]);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].toolConfig.functionCallingConfig.mode, "ANY");
  assert.equal(requests[0].tools[0].functionDeclarations.length, 4);
  assert.deepEqual(
    requests[0].tools[0].functionDeclarations[0].parametersJsonSchema.properties
      .order_id.enum,
    [orderId],
  );
  assert.equal(requests[0].contents.length, 1);
  assert.deepEqual(requests[1].contents[1], { role: "model", parts });
  assert.deepEqual(requests[1].contents[2], {
    role: "user",
    parts: [
      {
        functionResponse: {
          name: "get_order_status",
          id: "call-1",
          response: { result: { status: "READY" } },
        },
      },
      {
        functionResponse: {
          name: "get_delivery_eta",
          id: "call-2",
          response: { result: { eta_minutes: 8 } },
        },
      },
    ],
  });
  assert.equal(requests[1].toolConfig.functionCallingConfig.mode, "NONE");
});

test("Gemini can omit a function-call ID and receive a matching name-based result", async () => {
  let turn = 0;
  await callGeminiTools(
    async (body) => {
      if (++turn === 1)
        return candidate([
          {
            functionCall: {
              name: "get_order_status",
              args: { order_id: orderId },
            },
          },
        ]);
      const content = (body.contents as any[])[2];
      assert.equal(content.parts[0].functionResponse.id, undefined);
      return complete;
    },
    orderId,
    "status",
    async () => ({ status: "PLACED" }),
  );
  assert.equal(turn, 2);
});

test("invalid tool arguments, names and duplicate IDs are rejected before any tool executes", async () => {
  const badBatches = [
    [toolPart("delete_order")],
    [toolPart("get_order_status", { order_id: "another-order" })],
    [toolPart("get_order_status", { order_id: orderId, sql: "ignored" })],
    [toolPart("get_order_status", "malformed-json-string")],
    [toolPart(), toolPart("get_delivery_eta")],
    Array.from({ length: 7 }, (_, i) =>
      toolPart("get_order_status", { order_id: orderId }, `call-${i}`),
    ),
  ];
  for (const parts of badBatches) {
    let executions = 0;
    await assert.rejects(
      callGeminiTools(
        async () => candidate(parts),
        orderId,
        "where",
        async () => {
          executions++;
          return {};
        },
      ),
      GeminiError,
    );
    assert.equal(executions, 0);
  }
});

test("blocked, truncated, empty and non-native provider responses are rejected", async () => {
  const responses = [
    {},
    { output: [{ type: "function_call" }] },
    { promptFeedback: { blockReason: "SAFETY" } },
    candidate([toolPart()], "MAX_TOKENS"),
    candidate([{ text: "No tool call" }]),
    { candidates: [] },
    candidate([null]),
  ];
  for (const response of responses)
    await assert.rejects(
      callGeminiTools(
        async () => response,
        orderId,
        "where",
        async () => ({}),
      ),
      GeminiError,
    );
});

test("final response must complete without additional tools and without blocked or empty content", async () => {
  for (const final of [
    candidate([toolPart()]),
    candidate([{ text: "truncated" }], "MAX_TOKENS"),
    candidate([{ text: "", thought: true }]),
    {},
  ]) {
    let turns = 0;
    await assert.rejects(
      callGeminiTools(
        async () => (++turns === 1 ? candidate([toolPart()]) : final),
        orderId,
        "where",
        async () => ({ status: "PLACED" }),
      ),
      GeminiError,
    );
    assert.equal(turns, 2);
  }
});

test("provider quota, authentication and server failures return sanitized error codes", async () => {
  for (const [status, code] of [
    [429, "AI_RATE_LIMITED"],
    [401, "AI_AUTH_FAILED"],
    [403, "AI_AUTH_FAILED"],
    [500, "AI_PROVIDER_UNAVAILABLE"],
  ] as const) {
    const transport = createGeminiTransport({
      apiKey: fakeKey,
      model: "gemini-3.5-flash-lite",
      fetchImpl: async () =>
        new Response(`provider echoed ${fakeKey}`, { status }),
    });
    await assert.rejects(transport({}), (e) => {
      assert.ok(e instanceof GeminiError);
      assert.equal(e.code, code);
      assert.ok(!e.message.includes(fakeKey));
      return true;
    });
  }
});

test("timeouts, malformed JSON and network errors never expose provider credentials", async () => {
  const failures = [
    async () => {
      throw new DOMException(fakeKey, "TimeoutError");
    },
    async () => {
      throw new Error(fakeKey);
    },
    async () => new Response("not-json"),
  ];
  for (const fetchImpl of failures) {
    const transport = createGeminiTransport({
      apiKey: fakeKey,
      model: "gemini-3.5-flash-lite",
      fetchImpl,
    });
    await assert.rejects(transport({}), (e) => {
      assert.ok(e instanceof GeminiError);
      assert.ok(!e.message.includes(fakeKey));
      return true;
    });
  }
});

test("missing credentials and invalid model IDs fail before contacting the provider", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls++;
    return Response.json({});
  };
  await assert.rejects(
    createGeminiTransport({
      apiKey: " ",
      model: "gemini-3.5-flash-lite",
      fetchImpl,
    })({}),
    /AI_NOT_CONFIGURED/,
  );
  await assert.rejects(
    createGeminiTransport({
      apiKey: fakeKey,
      model: "../other?key=unsafe",
      fetchImpl,
    })({}),
    /INVALID_MODEL/,
  );
  assert.equal(calls, 0);
});

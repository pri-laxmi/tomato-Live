import { test } from "node:test";
import assert from "node:assert/strict";
// Browser module is deliberately dependency-free and can be tested without a DOM.
// @ts-ignore JavaScript client is served directly without a separate build step.
import { parseEvents } from "../public/client.js";
test("tracking parser preserves partial frames, multiline JSON and comments", () => {
  const a = parseEvents(
    'retry: 3000\n\n: heartbeat\n\nevent: update\ndata: {"status":\n',
  );
  assert.equal(a.events.length, 0);
  const b = parseEvents(a.remainder + 'data: "READY"}\n\n');
  assert.equal(b.events.length, 1);
  assert.equal(b.events[0].event, "update");
  assert.deepEqual(JSON.parse(b.events[0].data), { status: "READY" });
  assert.equal(b.remainder, "");
});
test("tracking parser accepts CRLF split between network chunks", () => {
  const a = parseEvents('event: update\r\ndata: {"eta_minutes":4}\r');
  assert.equal(a.events.length, 0);
  const b = parseEvents(
    a.remainder + '\n\r\nevent: update\r\ndata: {"eta_minutes":3}\r\n\r\n',
  );
  assert.equal(b.events.length, 2);
  assert.equal(JSON.parse(b.events[1].data).eta_minutes, 3);
});

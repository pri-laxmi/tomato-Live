export class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
export async function api(
  path,
  { token, body, method, headers = {}, signal } = {},
) {
  const response = await fetch(path, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal || AbortSignal.timeout(35000),
  });
  const value = await response.json();
  if (!response.ok)
    throw new ApiError(
      value.error?.message || "The request could not be completed.",
      value.error?.code,
      response.status,
    );
  return value;
}
export function parseEvents(input) {
  // Normalize CRLF only after a complete frame, preserving split CR/LF chunks.
  const events = [];
  let remainder = input;
  while (true) {
    const boundary = /\r?\n\r?\n/.exec(remainder);
    if (!boundary) break;
    const frame = remainder.slice(0, boundary.index);
    remainder = remainder.slice(boundary.index + boundary[0].length);
    let event = "message";
    const data = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length) events.push({ event, data: data.join("\n") });
  }
  return { events, remainder };
}
export async function track(orderId, token, signal, onUpdate, onState) {
  let delay = 1000;
  while (!signal.aborted) {
    let reader;
    try {
      onState("connecting");
      const response = await fetch(
        `/api/orders/${encodeURIComponent(orderId)}/track`,
        { headers: { Authorization: `Bearer ${token}` }, signal },
      );
      if (!response.ok) {
        if ([401, 403, 404].includes(response.status)) {
          onState("unauthorized");
          return;
        }
        throw new Error("Tracking unavailable");
      }
      if (!response.body) throw new Error("Streaming unavailable");
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      onState("live");
      delay = 1000;
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const result = parseEvents(buffer);
        buffer = result.remainder;
        for (const item of result.events)
          if (item.event === "update") onUpdate(JSON.parse(item.data));
        if (buffer.length > 131072)
          throw new Error("Tracking message too large");
      }
    } catch (error) {
      if (signal.aborted) return;
      onState("reconnecting");
    } finally {
      await reader?.cancel().catch(() => {});
    }
    if (!signal.aborted) {
      await new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, delay);
        signal.addEventListener("abort", finish, { once: true });
      });
      delay = Math.min(delay * 2, 15000);
    }
  }
}

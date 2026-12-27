// Read-only checks. Never accepts or prints credentials.
const input = process.argv[2];
if (!input) {
  console.error(
    "Usage: npm run deploy:smoke -- https://YOUR-SERVICE.onrender.com",
  );
  process.exit(1);
}
let origin;
try {
  const url = new URL(input);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new Error();
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(url.hostname)
    )
  )
    throw new Error();
  origin = url.origin;
} catch {
  console.error(
    "Provide an HTTPS application origin without credentials, query parameters or a path.",
  );
  process.exit(1);
}
let failures = 0;
for (const [path, check] of [
  ["/health", async (r) => (await r.json()).ok === true],
  ["/ready", async (r) => (await r.json()).ok === true],
  ["/", async (r) => (await r.text()).includes("Tomato Live")],
  [
    "/assets/map.js",
    async (r) => r.headers.get("content-type")?.includes("javascript"),
  ],
  [
    "/assets/leaflet.js",
    async (r) => r.headers.get("content-type")?.includes("javascript"),
  ],
  [
    "/assets/leaflet.css",
    async (r) => r.headers.get("content-type")?.includes("css"),
  ],
  ["/docs/", async (r) => r.headers.get("content-type")?.includes("html")],
  [
    "/openapi.json",
    async (r) => Boolean((await r.json()).paths?.["/api/orders"]),
  ],
  [
    "/api/ui/config",
    async (r) => typeof (await r.json()).demo_enabled === "boolean",
  ],
]) {
  try {
    // First request can take a minute while a free Render service wakes up.
    const deadline = Date.now() + 120000;
    let passed = false;
    do {
      try {
        const response = await fetch(origin + path, {
          signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
          redirect: "error",
        });
        passed = response.ok && Boolean(await check(response));
      } catch {
        // A waking free instance may initially return an HTML loading page.
      }
      if (passed || path !== "/health" || Date.now() >= deadline) break;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(2000, deadline - Date.now())),
      );
    } while (Date.now() < deadline);
    if (!passed) throw new Error();
    console.log(`PASS ${path}`);
  } catch {
    failures++;
    console.error(`FAIL ${path} (check service health, settings and logs)`);
  }
}
if (failures) process.exitCode = 1;
else
  console.log(
    "Deployment checks passed. Next verify an authenticated order and SSE in the browser.",
  );

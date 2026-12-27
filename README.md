# Tomato Live

A food delivery backend with PostgreSQL transactions, Redis GEO, BullMQ dispatch, SSE tracking and grounded AI tool calling. A lightweight delivery workspace is served from the same backend at `/`.

**Live demo:** [Frontend](https://tomato-live-singapore.onrender.com) · [OpenAPI docs](https://tomato-live-singapore.onrender.com/docs). The free host can take about a minute to wake after inactivity. Use synthetic data in this evaluation deployment.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the component diagram, data model, concurrency guarantees and design trade-offs.

For a free demonstration deployment of the frontend, API, PostgreSQL and Redis-compatible storage, see [DEPLOY.md](DEPLOY.md). The included Render Blueprint keeps secrets in hosting environment settings and disables automatic deployments.

## Run locally

Use Node.js 22 or later and a running Docker Desktop. Run the following from the repository root. The setup command creates `.env` from the example and generates a private random JWT secret **only if `.env` does not already exist**; it never prints that secret or overwrites an existing environment file.

```sh
npm ci
node -e "const fs=require('node:fs'),crypto=require('node:crypto'); if(fs.existsSync('.env')) { console.log('Existing .env kept.'); } else { fs.writeFileSync('.env',fs.readFileSync('.env.example','utf8').replace('replace-with-at-least-32-random-characters',crypto.randomBytes(32).toString('hex')),{flag:'wx',mode:0o600}); console.log('Created .env with a private JWT secret.'); }"
docker compose up -d postgres redis
npm run dev
```

`.env.example` contains the public local Docker username/password and the challenge's public mock-webhook fixture. It contains no Gemini key, cloud connection URL or real JWT secret. If you already have `.env`, keep your private values and compare its local database/Redis settings with this example; blank `DATABASE_URL`, `REDIS_URL` or `PAYMENT_WEBHOOK_SECRET` values do not provide a working setup. Replace any remaining JWT placeholder with a securely generated random value of at least 32 characters.

Gemini is optional for startup. Add your key only to the ignored `.env` file to test real AI support; otherwise the API clearly labels its factual fallback. For cloud deployment, use the hosting environment settings described in [DEPLOY.md](DEPLOY.md), including managed database URLs and a separate JWT secret. Never upload the local `.env` to Git or use the local Docker credentials as cloud credentials.

The frontend runs at http://localhost:3000 and Swagger UI at http://localhost:3000/docs. The JSON specification is available at `/openapi.json`. `/health` checks process liveness and `/ready` checks PostgreSQL and Redis.

The host database ports are **55432 for PostgreSQL** and **56379 for Redis**, chosen to avoid other local installations. Container-to-container connections use their normal internal ports.

For a complete container deployment, run `docker compose --profile app up --build -d`. Configure your own JWT secret before exposing that deployment. Docker Compose includes a clearly identified demo-only default. The API image is also suitable for hosting with managed PostgreSQL and Redis. Use HTTPS and allow persistent SSE responses at the reverse proxy.

The default process includes an asynchronous background worker. Dispatch never runs inside an order HTTP handler. To run a separate worker, set `RUN_WORKER=false` on the API and run `npm run worker` with the same database, Redis and secrets. Automatic SQL migrations run before startup and use a database advisory lock.

## Use the frontend

Open http://localhost:3000 after starting the application. The frontend uses plain HTML, CSS and JavaScript served by Fastify, so no additional development server or frontend build command is needed. Docker packages the same `public/` assets used by the local Node server.

1. Click **Create demo workspace** to create one customer, one restaurant and three riders through the evaluation API.
2. Choose **New order**, set a total and place the order.
3. Click **Pay order** to confirm a signed mock payment. Signing happens on the server. This helper is available only when evaluation endpoints are enabled and only to the order's customer.
4. Switch to **Restaurant**, accept the paid order and mark the food ready.
5. Switch to **Rider** and accept a delivery offer for the workspace's order.
6. Use **Move to next stop** or the optional **Demo movement** toggle to send location updates, then confirm pickup and delivery.
7. Ask about the selected order in the AI support panel. The browser calls the backend, where the Gemini key remains private.

The Customer view receives authenticated SSE updates with current status, rider position and ETA. The map is a locally generated fictional neighborhood with muted streets, buildings, parks and a few generic area labels. Leaflet provides drag, pinch, zoom, Fit and a distance scale. Rider markers animate between five-second GPS updates without resetting the view. Stale positions are dimmed. No external map tiles, city-specific landmarks or map API key are used.

**Demo movement** starts enabled and follows the displayed simulated route toward the next stop. Select **1×**, **5×**, **10×** (default) or **20×** speed in the Rider fleet section, or uncheck Demo movement to pause while keeping the rider online. **Move to next stop** sends that stop's coordinates immediately. Keep the page open for simulation pings. Riders stop at the restaurant until pickup is confirmed, then continue toward the customer; delivery confirmation remains explicit. The neighborhood and dashed route are illustrative and do not calculate real road directions or traffic. The ETA remains the backend's distance estimate; visual interpolation never generates extra GPS writes.

Demo role switching uses the generated actors' JWTs, stored in tab-scoped session storage. Clearing the browser session removes those tokens from the tab without deleting server-side orders. A regular account can use **Connect account** with an existing email/password and sees only its authorized orders. Accounts can be registered through `/docs`. Connecting an account replaces the local demo identities.

`GET /api/orders` provides a role-scoped recent order list. `/api/ui/config` exposes only frontend feature flags. `/api/eval/orders/:id/pay` invokes the signed mock payment handler without exposing the webhook secret. No Gemini or payment secret is included in frontend assets.

Run `npm run test:ui` with the backend already running to exercise Chrome on Windows. For another environment, install Playwright Chromium and run with `CI=true` or adjust the browser channel. The CI workflow runs the browser suite with a dedicated server and no real Gemini credentials. AI replies are stubbed in browser regression tests, while provider/tool behavior has separate backend tests.

For an explicit test with real Gemini, keep the backend running with `GEMINI_API_KEY` configured in its ignored `.env`, then run `npm run test:live`. This separate browser test creates a synthetic order, makes two real support requests, follows the complete order lifecycle, checks moving rider GPS and server-calculated SSE ETA, and verifies the delivered order after reload. It does not mock network calls or load the provider key into the browser. It consumes the configured provider's quota and is excluded from regular tests and CI. A sanitized result is written under the ignored `test-results/` directory.

## Authentication and evaluation

`POST /api/auth/register` accepts `email`, `password` of 10–128 characters, and `role` of `customer`, `restaurant` or `rider`. An optional `location` supplies restaurant pickup coordinates. Passwords are salted with scrypt. `POST /api/auth/login` accepts email and password and returns a signed JWT with a 24-hour lifetime.

Send `Authorization: Bearer <token>` on authenticated requests. Ownership is checked as well as role. Admin self-registration is disabled. Set `ADMIN_PASSWORD` in your local environment, then run `npm run admin -- ops@example.com` and log in normally.

Set `ENABLE_EVAL_ENDPOINTS=true` for evaluation. `POST /api/eval/actors` accepts the exact actor-generation contract from the brief, including `near` and `rider_capacity`. Its response has `riders`, `restaurants` and `customers`, each containing IDs and valid tokens. Riders also include capacity. Coordinates are seeded near the requested point and riders start online. This endpoint creates real database actors and exposes no admin tokens.

For test access, use **Create demo workspace** on the frontend; it creates customer, restaurant and rider sessions and supports role switching. API evaluators use the JWTs from `/api/eval/actors`. There is no shared test password in the repository. To test password login, register a synthetic account through `/docs` and use that account's own email/password. Admin access is provisioned separately with the local admin command above.

## Feature status

| Requirement | Status | Evidence and scope |
| --- | --- | --- |
| M1: JWT roles, ownership, validation and consistent errors | Implemented | Customer, restaurant, rider and admin authorization; backend tests and live customer/rider/restaurant flow |
| M2: State machine and idempotent creation | Implemented | Payment-gated acceptance, legal transitions, cancellation rules and concurrent idempotency tests |
| M3: Efficient rider locations and offline detection | Implemented | Redis GEO, atomic pings, 60-second freshness and stale-rider tests |
| M4: Asynchronous safe dispatch | Implemented | BullMQ worker, outbox/reconciliation, nearest eligible rider, 30-second offers, reservations and dispatch-race tests |
| M5: Live tracking and ETA | Implemented | Authenticated SSE, live GPS and distance-based ETA; delivered-order reload and movement verified publicly |
| M6: Signed mock payment webhook | Implemented | Raw-body HMAC, timestamp/amount checks and replay protection; public API checks passed |
| M7: Grounded AI support and delay classification | Implemented | Native Gemini tool calls with authorized order data, factual final rendering and explicit fallback; two real support requests passed on the live app |
| G1: Dispatch concurrency integration tests | Implemented | Parallel assignment, capacity, timeout/cancellation and batching race cases in `tests/backend.test.ts` |
| G2: Simulator | Implemented | Default 200 orders / 100 riders; recorded local 300-order run in `docs/testing.md` |
| Bonus: Route-aware batching | Implemented | Up to two orders, capacity limits, pickup proximity, bounded detours and acceptance revalidation |
| Bonus: Surge-aware assignment | Implemented | Demand/supply-based radius expansion; fixed checkout prices |
| Bonus: Rate limiting | Implemented | Redis counters per actor and endpoint category, with consistent 429 errors |
| Frontend, map and API docs | Implemented | Illustrated neighborhood, rider speed/pause controls, role views, Gemini support and `/docs` |

The local automated suite has 41 tests; four browser regression tests and a separate real-Gemini browser test passed against the public deployment. Regular browser regression tests stub AI responses; the opt-in live test makes actual provider calls. The 300-order load evidence is from local containers, not the free cloud host. Free hosting sleeps, free Redis-compatible storage is not durable, and the map/ETA do not use a traffic or road-routing service. See [DEPLOY.md](DEPLOY.md) and [docs/testing.md](docs/testing.md) for limits.

## Order and payment flow

Create an order with `POST /api/orders`, a customer JWT and an `Idempotency-Key` header.

```json
{
  "restaurant_id": "<restaurant id>",
  "total": 50000,
  "delivery_address": { "lat": 12.975, "lng": 77.597 }
}
```

Amounts use integer minor currency units throughout the API and webhook. In this mock checkout, the request supplies the agreed total. A real menu and checkout service would calculate it. All order responses include `id`, `status` and `total`. Reusing the same customer/key and canonical payload returns the existing order. Reusing the key with a different payload returns 409.

Send the provider event to `POST /api/payments/webhook` with the exact body shape from the brief and `X-Signature` header. Sign the exact raw body with HMAC-SHA256 over `<t>.<raw body>`. The timestamp tolerance is 300 seconds. Evaluation uses `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`. Invalid signatures return 401. Duplicate event IDs, repeated successful payment attempts and amount mismatches return 409 without further mutation. Event storage and the paid flag commit atomically.

The restaurant then sends `{ "status": "ACCEPTED" }`, followed by `{ "status": "READY" }`, to `POST /api/orders/:id/status`. ACCEPTED requires verified payment. Assigned riders perform PICKED_UP and DELIVERED transitions. Legal transitions are strictly enforced.

A customer can cancel PLACED orders. The owning restaurant can cancel PLACED or ACCEPTED orders. Admins can also cancel READY orders. PICKED_UP and DELIVERED cannot be cancelled. Cancellation releases pending reservations and any active slot. A paid cancellation records `REFUND_PENDING` for operations. The mock payment scope does not issue actual refunds.

## Dispatch, surge and batching

READY and a durable outbox event commit together. An outbox publisher enqueues a BullMQ job and marks the event published only after enqueueing and notifying tracking. A one-second reconciliation sweep recovers missing jobs and expired offers. Jobs are safe to retry across multiple worker processes.

The worker searches Redis GEO in ascending distance from the restaurant. It starts within 2 km, expands to 5 km after 20 seconds, and to 10 km after 60 seconds. High demand expands the radius earlier. The final rider decision happens inside a PostgreSQL transaction. It locks the order and candidate rider and reserves a slot before inserting an offer. Constraints enforce nonnegative counters, capacity limits, one pending offer and one accepted offer per order. Busy rider rows are skipped and revisited by reconciliation.

Offers last 30 seconds. Riders retrieve them through `GET /api/riders/:id/offers` and accept using `POST /api/riders/:id/offers/:offerId/accept`. The database deadline is checked after locking and again in the final conditional update. Late acceptance returns `OFFER_EXPIRED`, even if the delayed expiry job has not run. Repeated acceptance of an already accepted active offer returns the existing assignment. Rejecting an offer uses the corresponding `/reject` endpoint. A rider may be retried after a 60-second offer cooldown.

The route-aware batching bonus supports up to two orders and always respects the rider's configured capacity. Pickup locations must be within 0.5 km. The planner enumerates valid pickup-before-delivery sequences and allows at most 2 km additional distance to either customer compared with an individual route. New batches are formed before pickup. Acceptance revalidates the route against current rider location and the other order's state. `GET /api/riders/:id/assignments` returns active orders and the suggested stop sequence.

Surge compares waiting READY orders with fresh available rider slots within 3 km. HIGH and CRITICAL demand accelerate radius expansion. Older waiting orders are enqueued first during reconciliation. Offers include the surge snapshot. Admins can inspect `/api/admin/zones?lat=...&lng=...`. Pricing remains fixed after checkout.

## Location, tracking and ETA

Riders POST `{lat,lng}` to `/api/riders/:id/location` every five seconds. Atomic Redis scripts update GEO coordinates, a last-seen sorted set and the current location with a 60-second TTL. Stale positions are rejected during discovery and acceptance. Cleanup atomically removes old GEO members without racing a new ping. Latitude is limited to ±85 degrees to fit the Redis GEO coordinate range.

Customers subscribe with a bearer header to `GET /api/orders/:id/track`. Use fetch streaming or `curl -N -H 'Authorization: Bearer <token>' <base>/api/orders/<id>/track`. Native EventSource cannot attach a bearer header.

The SSE stream begins with a snapshot and then sends `event: update` with JSON containing order status, rider location, `eta_minutes`, delay classification and `as_of`. Redis Pub/Sub distributes changes across API processes. A 15-second heartbeat and refresh repair missed notifications and detect stale GPS. A reconnect gets a fresh current snapshot. Event IDs identify messages and do not provide a durable replay log. Slow clients are disconnected after their output buffer exceeds 64 KiB. Streams close when the JWT expires.

ETA follows the planned sequence, including earlier batched stops, with Haversine distance, a 1.25 road-distance factor, 25 km/h estimated speed and three minutes for each preceding pickup. It is explicitly a distance estimate, without traffic or road-network data. Missing or stale GPS produces a null live ETA. Delivered orders show zero and no live rider coordinates.

## AI support and operations

`POST /api/support/ask` accepts `{order_id,question}` and verifies customer ownership. Set `GEMINI_API_KEY` in the ignored `.env` file and use `GEMINI_MODEL=gemini-3.5-flash-lite` to enable the native Gemini `generateContent` integration. The provider endpoint is fixed to Google and each of the two requests has a 12-second timeout.

The model requests allowed tools for status, ETA, delay and order history. Each tool validates the order ID and authorization independently. Actual results are returned as Gemini `functionResponse` parts with matching call IDs. Complete model content is preserved between turns, including opaque thought signatures. The customer answer is rendered from verified backend facts, so generated prose cannot invent status, arrival times or traffic explanations. The response reports `mode=ai_tools` after a successful provider tool exchange and lists tools actually executed.

Add the key only to `.env`, never `.env.example`. Git ignores `.env` and its variants, and Docker excludes those files from the image build context. Docker Compose injects the key at runtime. After changing it, recreate the API with `docker compose --profile app up -d --force-recreate api`. Obtain a key from [Google AI Studio](https://aistudio.google.com/api-keys). Free-tier usage is subject to project quotas and eligibility. Use synthetic order data for development.

With a missing key or a failed/invalid provider response, the same authorized tools produce an explicitly labeled `mode=tool_fallback` answer. The fallback reason is visible. No live model call can be verified without a configured Gemini API key. Integration tests exercise the native provider protocol using controlled model responses, including malicious tool arguments and invented prose. `npm run test:adapter` runs the credential-free adapter tests. A quota failure produces `fallback_reason=AI_RATE_LIMITED`; authentication failures produce `AI_AUTH_FAILED`.

Delay classifications use payment state, dispatch state, location freshness and preparation/pickup/travel timestamps. Admins inspect `/api/admin/delays` and `/api/admin/stats`. The system reports evidence-supported categories and never guesses traffic or a vehicle breakdown.

## Tests and simulator

```sh
npm run build
npm test
npm run simulate -- --riders 100 --orders 300 --duration 120
npm run audit
```

Integration tests use real PostgreSQL and Redis, a newly created isolated PostgreSQL schema and Redis logical database 15. Do not use Redis DB 15 for application data. Tests default to the project ports and allow `TEST_DATABASE_URL` and `TEST_REDIS_URL` overrides. The database user needs permission to create its temporary schema. Tests clean up their own schema and Redis database.

The simulator defaults to 200 orders and 100 moving riders. It signs payments, transitions restaurant states, accepts offers, sends GPS every five seconds and follows actual route stops. `--speedup 30` accelerates travel by 30×, while `--speedup 1` uses the estimated real travel speed. Results are written to the ignored `simulation-report.json`. A direct SQL audit independently verifies counters and assignment uniqueness. `docs/testing.md` records measured results and limitations.

Rate limiting uses atomic Redis counters per actor and endpoint category, with separate limits for location and AI requests. A rejected request uses the same error envelope and a Retry-After header. Logs redact authorization and signature headers. `RATE_LIMIT_MULTIPLIER` is available for explicitly configured environments.

The repository includes a Docker image and GitHub Actions workflow. The application is deployed publicly; source pushes and final submission remain under the repository owner's control. Technical design is documented in [ARCHITECTURE.md](ARCHITECTURE.md).

## AI development usage log

This is a summary of AI assistance during development, separate from Gemini's runtime order-support feature. The owner supplied the brief, selected providers and deployment regions, and authorized publishing actions. Codex assisted with the following work:

| Work area | AI assistance | Checks performed |
| --- | --- | --- |
| Backend and schema | Drafted and revised APIs, SQL constraints, dispatch transactions, outbox, GEO storage, tracking and mock payments | Type checking, integration tests, race tests, SQL invariant audits and simulator runs |
| Runtime AI adapter | Implemented Gemini's native function-call exchange, argument/ownership validation and factual response rendering | Controlled-provider adapter tests, malicious-call tests and real local/cloud tool-calling tests |
| Frontend and map | Built role-based demo flows, authenticated SSE client, illustrated map and rider animation | Desktop/mobile browser tests, public order lifecycle, moving GPS and ETA checks |
| Deployment | Prepared Docker/Render configuration and assisted with free managed services and server-side environment configuration | Blueprint schema validation, public health/readiness checks and live browser/API tests |
| Documentation | Drafted setup instructions, feature status and architecture descriptions from the source and recorded results | Source comparison, local setup verification, link checks and secret scans |

The verification column records checks performed during this work. The repository owner controls final review and submission. Real credentials and private conversation transcripts are excluded from this summary. Application AI answers remain grounded in authorized tools, with visible fallback when Gemini is unavailable.

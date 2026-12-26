# Verification evidence

Verification was performed locally on 24 December 2026 with Node.js 22, PostgreSQL 17 and Redis 7. Database and Redis services ran in Docker. The final workload targeted the production Docker API image.

## Build and contract tests

`npm run build` passes. The production multi-stage Docker image builds successfully and starts with healthy PostgreSQL and Redis dependencies. The service exposes `/docs`, `/openapi.json`, `/health` and `/ready`.

The final `npm test` run passed **39 tests**, with no failures, skips or cancellations, in approximately 16.2 seconds. Tests use real database connections and isolated state.

Coverage includes the following independent behaviors.

- OpenAPI structural validation and required endpoint documentation.
- Missing JWTs, role restrictions, input validation and cross-customer ownership checks.
- Password hashing, login and rejection of admin self-registration.
- Fifty concurrent requests using one idempotency key, including a conflicting payload afterward.
- Payment-gated acceptance and rejection of illegal state skips.
- Forged, stale and tampered webhook signatures, amount mismatches and concurrent replay attempts.
- Forty parallel dispatch attempts for one order and thirty parallel accepts of one offer.
- Twenty orders competing for one capacity-two rider, including contention retries.
- Freshness filtering, stale GEO cleanup and geographic candidate selection.
- Late acceptance before expiry processing and redispatch to a different rider.
- Acceptance racing cancellation and acceptance racing expiration.
- Valid route enumeration and rejection of geographically conflicting batches.
- Acceptance revalidation when another order has already been picked up.
- Successful two-order delivery with exact capacity release and terminal-state protection.
- Rider location rate limiting and the consistent 429 envelope.
- Timestamp-based delay classification restricted to admins.
- AI tool execution, returning function results to the provider, rejecting another order ID and ignoring invented model prose.
- Actual background queue consumption after a READY outbox event.
- SSE initial state, live location and ETA updates, and rejection of an unrelated customer.

The suite now includes 28 backend integration tests, two browser streaming-parser tests and nine Gemini adapter tests. Adapter tests verify the fixed native endpoint, header-only credentials, call IDs, opaque signature preservation, complete tool-result exchange, malformed responses, blocked/truncated responses, unauthorized tools and sanitized quota/authentication/timeout failures. All provider responses in these tests are controlled fixtures. Tests deliberately clear inherited Gemini credentials and never spend a real API quota.

## Final production-container simulation

The command was `npm run simulate -- --riders 100 --orders 300 --duration 120 --report simulation-report-final.json`.

| Measurement                             | Result                        |
| --------------------------------------- | ----------------------------- |
| Orders created and paid                 | 300                           |
| Riders                                  | 100                           |
| Orders assigned                         | 300                           |
| Orders delivered                        | 300                           |
| Orders left pending                     | 0                             |
| Elapsed time                            | 55.527 seconds                |
| GPS writes                              | 1,100                         |
| Movement errors                         | 0                             |
| Multiple-offer observations             | 135                           |
| Observed double assignments             | 0                             |
| Median ready-to-accept latency          | 5.934 seconds                 |
| 95th percentile ready-to-accept latency | 22.387 seconds                |
| Travel acceleration                     | 30 times estimated real speed |

The sanitized machine-readable report is in `docs/load-test.json`. Multiple-offer observations count occasions when a rider retrieved more than one pending offer. They are not a count of unique optimized routes.

The simulator creates a burst and polls for acceptance after creating orders. Reported ready-to-accept latency includes that client behavior and waiting for rider capacity. With 100 capacity-two riders, at most 200 deliveries can be active or reserved simultaneously. These numbers do not establish a production dispatch latency SLA or realistic city delivery times.

A prior development-server simulation also delivered 300 orders. After both runs, `npm run audit` checked **600 delivered orders** and found **zero double assignments** and **zero capacity-counter violations**. The SQL audit compares each rider's active counter against actual READY/PICKED_UP orders, and its reserved counter against pending offers, in addition to the configured capacity ceiling.

## Boundaries of the evidence

Real Gemini tool calling was subsequently verified with a user-supplied key and synthetic orders. Both required support questions returned `mode=ai_tools`, no fallback, and statuses matching actual data, including PLACED/PAYMENT_PENDING and READY/RIDER_UNAVAILABLE. Automated tests continue to use fixtures so they never consume a real provider key.

After switching providers, the production Docker API was rebuilt and smoke-tested with a synthetic order. `/ready` returned 200 and support returned `provider=gemini`, `model=gemini-3.5-flash-lite`, `mode=tool_fallback` and `fallback_reason=AI_NOT_CONFIGURED`. This confirms the deployed local adapter and its missing-key behavior, without claiming a live Google API call. The key belongs in `GEMINI_API_KEY` inside the ignored `.env` file. Environment variants are ignored by Git and excluded from the Docker build context.

The ETA is a geographic approximation. No traffic feed, road-routing service, real payment settlement or actual refund execution is integrated. Payment success and replay protection use the specified mock webhook contract.

The Docker deployment is local. Public hosting, repository visibility and the final GitHub push are not claimed as verified. The frontend is now included and served by the backend. Four Playwright browser tests pass for the complete demo order lifecycle, mobile layout, existing-account login with password-storage checks, and disabled-demo error handling. Browser tests stub the AI response to avoid spending provider quota.

The tests establish the described invariants under the tested workloads. They do not establish multi-region behavior, a large-city GPS throughput benchmark or behavior under every infrastructure failure.

## Complete frontend verification with real Gemini

`npm run test:live` passed against the running local Docker API in Chrome. This test uses no mocked support replies. It created a new synthetic order and exercised PLACED, ACCEPTED, READY, PICKED_UP and DELIVERED through frontend controls, including the server-signed demo payment and rider acceptance.

Both support questions completed a real Gemini 3.5 Flash-Lite tool exchange and returned `mode=ai_tools` with a null fallback reason. The first answer matched PLACED with PAYMENT_PENDING. The second matched READY with RIDER_UNAVAILABLE. Provider credentials were never read into browser code or written into the report.

The test confirmed automatic rider movement through successful GPS requests and confirmed server-generated ETA changes through the authenticated SSE stream. ETA decreased from 7 minutes to 1 minute at the destination and became 0 after delivery. Reload retained the delivered order. No browser JavaScript errors were observed. The sanitized evidence is recorded in `docs/live-frontend-check.json`.

The live test passed without requiring a production frontend fix for this flow. It is separate from the four default browser regression tests, which continue to stub AI replies to avoid using real provider quota in CI. It does not establish traffic-aware routing, real financial settlement, or public-host performance.

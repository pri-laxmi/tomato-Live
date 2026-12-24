# Tomato Live backend

Work in progress. This implementation has not yet passed integration tests. Do not treat it as deployment ready.

Use Node 22+, PostgreSQL 17 and Redis 7. Copy `.env.example` to `.env`, install dependencies with `npm install`, start database services with `docker compose up -d`, then run `npm run dev`. The server initializes its SQL schema at startup. API documentation is exposed at `/docs`. Run `npm run simulate` against a running backend to create 200 paid orders and 100 riders.

All authenticated endpoints use `Authorization: Bearer <token>`. Evaluation actor creation requires `ENABLE_EVAL_ENDPOINTS=true`. Its request and response match the brief. Actor tokens carry lowercase customer, restaurant and rider roles.

Create orders with `{restaurant_id,total,delivery_address:{lat,lng}}` and an `Idempotency-Key` header. Amounts use integer minor currency units. Payment webhooks use the exact body and HMAC header specified in the brief. Configure `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` for evaluation. The restaurant explicitly accepts after payment and then marks READY. Assigned riders mark PICKED_UP and DELIVERED through the status endpoint.

Tracking uses `GET /api/orders/:id/track` with bearer authentication. Events have type `update` and contain status, current rider location, estimated arrival minutes and delay classification. A fetch streaming client can supply authentication headers. Tracking currently polls backend state every second.

The worker runs in the API process, consuming BullMQ jobs asynchronously. A periodic database sweep requeues unassigned READY orders and recovers interrupted processing. PostgreSQL row locks serialize order changes. Pending offers reserve capacity under a database constraint. Acceptance converts the reservation to an active delivery. The database clock enforces the thirty second deadline independently of worker execution. Current locations expire in Redis after sixty seconds.

Current limitations include deterministic support responses without an AI provider, incomplete OpenAPI request schemas, no account registration, no admin provisioning, no geographic cleanup, no route compatibility checks for batching, no surge policy, and no completed automated test suite. Capacity two is supported, but route optimization is pending. Order totals currently come from the request rather than a menu service. Cancellation does not issue refunds. The simulator sends stationary locations and completes pickups immediately. Production deployment and public repository verification remain pending.

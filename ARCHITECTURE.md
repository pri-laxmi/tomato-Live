# Tomato Live architecture

Tomato Live is a modular TypeScript/Fastify application. PostgreSQL is the authority for orders, assignments and capacity. Redis supplies fast location discovery, queue state and notifications. HTTP handlers commit business changes; an asynchronous BullMQ worker performs dispatch outside the request.

## Components and deployment

```mermaid
flowchart LR
    Browser["Browser: customer / restaurant / rider"]
    API["Fastify API: JWT, roles, validation"]
    PG[("PostgreSQL: durable business state")]
    Publisher["Outbox publisher + reconciliation"]
    Queue["BullMQ dispatch queue"]
    Worker["Async dispatch worker"]
    Redis[("Redis-compatible store: GEO, TTL, Pub/Sub, queue")]
    Gateway["Authenticated SSE gateway"]
    Support["Support tools + factual renderer"]
    Gemini["Google Gemini generateContent"]
    Provider["Signed mock payment provider"]
    Browser -->|"HTTPS JSON / location pings"| API
    API -->|"transactions"| PG
    API -->|"GPS and rate-limit scripts"| Redis
    PG -->|"pending outbox / READY orders"| Publisher
    Publisher --> Queue
    Queue --> Worker
    Redis --- Queue
    Worker -->|"nearest eligible candidates"| Redis
    Worker -->|"lock, reserve, offer"| PG
    Redis -->|"order / rider notifications"| Gateway
    Gateway -->|"read authorized snapshot"| PG
    Gateway -->|"SSE status, GPS, ETA"| Browser
    API --> Support
    Support <-->|"structured function calls/results"| Gemini
    Support -->|"authorized read-only tools"| PG
    Support -->|"current GPS / ETA"| Redis
    Provider -->|"HMAC-signed webhook"| API
```

The frontend is plain HTML/CSS/JavaScript served by the API, with a local Leaflet library and generated fictional neighborhood artwork. It requires no separate frontend build server or external map tiles. Markers interpolate between real API location updates; the demo simulator produces synthetic pings every five seconds at selectable speeds.

The API, SSE hub and worker can share one Node process. `RUN_WORKER=false` permits an API-only process; `npm run worker` starts a separate worker against the same stores. Production scaling can use multiple API/worker processes because correctness is enforced in PostgreSQL and notifications are shared through Redis.

The current demo uses one Free Render Docker web service, Neon PostgreSQL and Render Key Value in Singapore. Render Key Value is Redis-compatible and uses Valkey for new instances. The retained Frankfurt PostgreSQL project is not part of the live application. Public HTTPS ends at Render; PostgreSQL uses verified TLS and Redis uses the same-workspace, same-region private network. Cloud environment settings hold secrets. See [DEPLOY.md](DEPLOY.md) for operational details.

## Data model

```mermaid
erDiagram
    ACTORS ||--o{ ORDERS : "customer places"
    ACTORS ||--o{ ORDERS : "restaurant prepares"
    ACTORS o|--o{ ORDERS : "assigned rider delivers"
    ACTORS ||--o{ OFFERS : receives
    ORDERS ||--o{ OFFERS : offered
    ORDERS ||--o| PAYMENTS : paid_by
    ORDERS ||--o{ HISTORY : records
    ORDERS ||--o{ OUTBOX : schedules
    ACTORS {
        text id PK
        text role
        text email UK
        text password_hash
        int capacity
        int active
        int reserved
    }
    ORDERS {
        text id PK
        text customer_id FK
        text restaurant_id FK
        text rider_id FK
        text status
        int total
        boolean paid
        text idem
        text fingerprint
    }
    OFFERS {
        text id PK
        text order_id FK
        text rider_id FK
        text status
        timestamptz expires_at
    }
    PAYMENTS {
        text id PK
        text order_id FK
    }
    HISTORY {
        bigint id PK
        text order_id FK
        text actor_id
        text status
        timestamptz at
    }
    OUTBOX {
        bigint id PK
        text order_id FK
        text kind
        boolean published
    }
```

The diagram shows principal fields; [src/schema.sql](src/schema.sql) is the complete schema. Orders also hold delivery coordinates, preparation expectations, lifecycle timestamps and refund status. Actors hold restaurant coordinates and rider capacity counters. The API enforces role semantics in addition to database foreign keys.

| Record/store | Rules and purpose |
| --- | --- |
| `actors` | Salted password hashes; case-insensitive unique email index; `active >= 0`, `reserved >= 0`, `active + reserved <= capacity` |
| `orders` | Positive integer total in minor currency units; valid status check; unique `(customer_id, idem)` and canonical request fingerprint |
| `offers` | Partial unique indexes allow at most one PENDING and one ACCEPTED offer per order; expiry and rider/status indexes support polling and cleanup |
| `payments` | Provider event ID is the primary key; unique order ID prevents a second successful payment record |
| `history` | Order state changes and actor IDs, indexed by order/time |
| `outbox` | Events committed with business changes; pending-event index supports background publication |
| Redis GEO + last-seen sorted set | Geographically ordered rider discovery and efficient stale-member cleanup |
| `loc:<rider id>` | Current coordinates and server receipt time, expiring after 60 seconds; no durable GPS history |
| BullMQ keys | Dispatch jobs, retries and queue bookkeeping; datastore eviction must be disabled |

Indexes also support customer order lists, READY/unassigned orders and active rider assignments. Startup executes idempotent SQL under a transaction-scoped migration advisory lock.

## Order, payment and dispatch flow

```mermaid
sequenceDiagram
    participant C as Customer
    participant A as HTTP API
    participant P as PostgreSQL
    participant O as Outbox publisher
    participant Q as BullMQ
    participant W as Worker
    participant R as Rider
    C->>A: POST order + Idempotency-Key
    A->>P: Insert PLACED + request fingerprint
    A-->>C: Order id, status and total
    A->>P: Verified provider webhook marks paid
    A->>P: Restaurant accepts paid order
    A->>P: Commit READY + outbox event together
    O->>P: Read pending events
    O->>Q: Enqueue dispatch
    O->>P: Mark event published
    Q->>W: Execute dispatch asynchronously
    W->>P: Lock order and eligible rider; reserve capacity
    W->>P: Create 30-second offer
    R->>A: Accept offer
    A->>P: Recheck deadline, freshness and route under locks
    A->>P: Convert reservation to active assignment
    R->>A: Location pings; pickup; delivery
    A->>P: Persist status and release capacity on delivery
```

Payment verification is a separate signed provider request, not an ordinary customer status update. The raw JSON body is retained for HMAC-SHA256 verification of `<timestamp>.<raw body>`. Timestamp freshness, event uniqueness and amount agreement are checked before the paid flag and payment event commit together. The evaluation-only pay helper signs a mock event on the server and invokes the same handler.

The legal forward lifecycle is `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. Restaurant acceptance requires payment. Customers may cancel PLACED orders; owning restaurants may cancel PLACED/ACCEPTED; admins may also cancel READY. Pickup and completed delivery cannot be cancelled. Paid cancellation records `REFUND_PENDING`; real settlement/refunds are outside the mock provider's scope.

### Concurrency guarantees

Dispatch locks the order before reserving a rider slot. Candidate rider rows use `FOR UPDATE SKIP LOCKED` to avoid waiting behind another dispatch transaction. After locking, the worker checks the latest capacity, freshness and route compatibility. Reservations count against capacity before acceptance, so simultaneous offers for different orders cannot overbook a rider.

The assignment transaction uses the same order-then-rider lock discipline. It validates the offer and current database deadline, then performs a final deadline-conditioned update. Acceptance moves one unit from reserved to active. Expiry, rejection and cancellation release reservations transactionally; delivery releases active capacity. Bounded deadlock/serialization retries handle retryable database failures.

SQL constraints and unique indexes provide a second line of defense. An offer accepted after its deadline fails even if an expiry job has not yet executed. Repeating acceptance for an already accepted active assignment returns the existing result. Idempotent creation is scoped to the customer and key, with a conflict for a changed payload.

### Recovery and queue behavior

The transactional outbox prevents losing the intent to dispatch if the process crashes after saving READY but before queue publication. Publication can happen more than once after a crash, so the worker rechecks durable state and handles duplicate jobs safely. This is an at-least-once workflow, not a claim of exactly-once queue delivery.

A one-second reconciliation loop republishes pending events, cleans stale positions, and schedules up to 1,000 waiting READY orders per pass. It can repair missing Redis jobs and release expired offers through dispatch processing. It orders waiting work by readiness time but does not implement a strict global FIFO scheduler. Accepted assignments stay in PostgreSQL even if Redis restarts; fresh location pings are still needed to restore live GPS.

## Matching, surge and batching

Redis GEO supplies candidates in ascending distance from the restaurant. The worker starts at a 2 km radius, expanding to 5 km after 20 seconds and 10 km after 60 seconds. Demand/supply measurements within 3 km accelerate expansion during surge. Eligibility includes location freshness, capacity, cooldown and route compatibility; the geographically closest rider can therefore be skipped. The final decision is made under PostgreSQL locks.

The batching planner enumerates valid stop sequences for at most two orders, respecting pickup before each order's delivery. Pickups must be within 0.5 km and each customer's additional estimated detour is limited to 2 km. New batches are formed before pickup. Acceptance revalidates compatibility against current state, so an offer cannot rely on an outdated route. Surge changes assignment urgency/radius, not the already agreed checkout total.

## Tracking and ETA

Location ingestion uses an atomic Redis script to update GEO, last-seen time and the current location. The server timestamps pings; a rider is ineligible after 60 seconds of silence. Atomic cleanup avoids deleting a newly refreshed location.

The customer opens a bearer-authenticated fetch-streaming SSE connection to `/api/orders/:id/track`. Ownership is verified before streaming. The initial snapshot is followed by Redis Pub/Sub-triggered snapshots and a 15-second refresh/heartbeat. Current business state comes from PostgreSQL, current GPS from Redis. Reconnection obtains a fresh snapshot; event IDs do not provide durable replay. JWT expiry closes the stream, and clients with more than 64 KiB of buffered output are disconnected.

ETA uses the planned stop sequence, Haversine distances, a 1.25 distance multiplier, estimated speed of 25 km/h and three minutes for preceding pickup stops. It is a distance estimate without road or traffic data. Missing/stale GPS yields no live ETA; delivery yields zero. Browser interpolation improves visual motion without producing additional server GPS writes. Simulated movement pauses at stops until pickup/delivery is explicitly confirmed.

## AI support trust boundary

`POST /api/support/ask` verifies the caller's role and order ownership. Gemini receives declarations for these exact read-only tools:

- `get_order_status`
- `get_delivery_eta`
- `get_delay_reason`
- `get_order_timeline`

The backend validates the complete batch of proposed calls before execution, including names, arguments, duplicate identifiers and the scoped order ID. It returns structured tool results to Gemini and preserves provider thought signatures required by the native protocol. Exchanges are bounded to two provider turns, six calls and a 12-second timeout per provider request.

Final customer facts are rendered deterministically from authorized backend results; unconstrained model prose does not become the reported status. Essential tools are executed even if a model omits them. Missing credentials, provider failures and invalid tool requests produce explicitly labelled `tool_fallback`, rather than a claim that Gemini succeeded.

Delay categories come from payment, preparation, dispatch, GPS freshness, pickup and journey timestamps. The classifier does not invent traffic, weather or vehicle incidents. API keys stay on the server. The [AI development usage log](README.md#ai-development-usage-log) documents coding assistance separately from this runtime integration.

## Design choices and trade-offs

| Choice | Benefit | Cost or boundary |
| --- | --- | --- |
| One deployable with separate modules | Simple local setup and free hosting; shared HTTP/SSE/worker lifecycle | Free host suspension pauses the worker; independent service scaling requires separate processes |
| PostgreSQL as assignment authority | Transactions and constraints protect against parallel assignment/capacity races | Contention and connection-pool limits still bound throughput |
| Redis current-position storage | Efficient high-frequency writes and nearest-rider lookup | Positions expire and are not a durable journey history |
| Outbox plus reconciliation | Recovers across process crashes and lost queue jobs | Duplicate delivery is possible; periodic reads consume database compute |
| BullMQ on Redis-compatible storage | Existing retry/concurrency/queue implementation | Requires persistent availability and `noeviction`; free cloud storage loses its keys on restart |
| SSE with Pub/Sub and snapshots | Simple authenticated one-way updates and multi-process notifications | Pub/Sub is transient; missed events are repaired by current snapshots, not replayed history |
| Batching limited to two orders | Small, explainable route search and bounded detours | Does not optimize larger fleets or arbitrary multi-order routes |
| Deterministic support rendering | Prevents model prose from inventing order facts | Less conversational freedom; model availability depends on provider quotas |
| Illustrated map and distance ETA | No external tile/routing dependency or map key | Visual streets and demo routes are fictional; ETA is not traffic-aware |
| Free cloud resources | Public evaluation without a paid infrastructure plan | Cold starts, monthly quotas and non-durable Redis prevent a production uptime/latency guarantee |

## Source map and verification

| Module | Responsibility |
| --- | --- |
| `src/app.ts`, `src/docs.ts`, `src/auth.ts` | Routes, OpenAPI, errors, JWT and roles |
| `src/orders.ts`, `src/schema.sql` | Orders, transitions, mock payments and SQL invariants |
| `src/infra.ts`, `src/config.ts` | PostgreSQL/Redis connections, transactions, migrations and validated settings |
| `src/dispatch.ts`, `src/routing.ts` | Worker, outbox, recovery, matching, surge and batching |
| `src/geo.ts`, `src/tracking.ts` | Location freshness, SSE snapshots, ETA and delay classification |
| `src/gemini.ts`, `src/support.ts` | Native function calls, tool authorization and factual support |
| `src/frontend.ts`, `public/` | Same-origin frontend assets, demo helper and illustrated map |

The test suite covers concurrent dispatch, capacity, offer expiry/cancellation, payments, auth, provider protocol and client parsing/movement. The simulator and SQL audit check assignment/counter invariants independently. Public browser checks cover a full order, SSE GPS/ETA and reload; a separate opt-in test has verified two real Gemini support requests on the deployed app. See [README.md](README.md#feature-status) and [docs/testing.md](docs/testing.md) for evidence and limits. The recorded 300-order load run was local; the free cloud deployment has not been validated at production city scale.

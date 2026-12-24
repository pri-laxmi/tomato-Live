# Walkthrough preparation

Tomato Live is a modular backend built around one rule. PostgreSQL decides who owns an order and whether a rider has capacity. Redis accelerates geographic discovery and realtime communication. BullMQ runs assignment work asynchronously.

## Explain the complete flow

```mermaid
sequenceDiagram
    participant C as Customer
    participant A as API
    participant P as PostgreSQL
    participant Q as BullMQ
    participant W as Worker
    participant R as Rider
    C->>A: Create order with idempotency key
    A->>P: Insert PLACED once
    A->>P: Verify signed payment and mark paid
    A->>P: Restaurant accepts, then marks READY
    A->>P: Commit READY and outbox event together
    P->>Q: Publisher enqueues event
    Q->>W: Dispatch job
    W->>W: Redis GEO finds nearest eligible candidate
    W->>P: Lock order and rider, reserve slot, create offer
    R->>A: Accept before database deadline
    A->>P: Convert reservation into active delivery
    R->>A: Send location every five seconds
    A-->>C: SSE location, status and updated ETA
    R->>A: PICKED_UP, then DELIVERED
    A->>P: Release active capacity atomically
```

The diagram's payment step represents the external provider webhook. Customers do not mark their own payment as successful. Restaurant acceptance is explicit and requires payment.

## Phase one — Identity and order correctness

Open `src/auth.ts`, `src/orders.ts` and `src/app.ts`.

Registration salts and hashes passwords with scrypt. Login issues a 24-hour JWT. The API checks the token, role and ownership. Customers can read their own orders. Restaurants manage their own orders. Riders act on their assignments and their own locations. Admins have operational endpoints and are provisioned through a local command.

Order creation normalizes and validates the input, fingerprints it, and inserts using the customer's idempotency key. The unique database constraint serializes simultaneous requests using the same key. A repeated matching request reads the existing order. A different payload with that key produces a conflict.

The order lifecycle is PLACED, ACCEPTED, READY, PICKED_UP and DELIVERED. Cancellation has a separately defined policy in the README. Transition rules are checked while holding the order lock. No request can skip from PLACED to DELIVERED. The order history records successful state transitions.

Explain that the checkout total is a mock agreed amount in minor currency units. There is no menu-pricing provider in this brief. The same integer amount must appear in the signed payment event.

## Phase two — Verified payments

Open `paymentWebhook` in `src/orders.ts`.

The request parser preserves the raw body. The handler checks timestamp freshness and HMAC-SHA256 before trusting the body. It compares signatures in constant time. It locks the order, validates the amount, stores the unique event and marks the order paid in one transaction.

Replaying a correctly signed event returns a conflict and makes no further change. A new event ID for an already paid order is also rejected. A malformed signature or a stale timestamp returns unauthorized. The public test secret is configured for evaluation and is not a private production secret.

## Phase three — Location ingestion

Open `src/geo.ts`.

Each ping performs an atomic Redis script. It updates the rider's GEO point, last-seen sorted-set score and location JSON with a 60-second TTL. It then publishes a rider event. These operations avoid a PostgreSQL write for every GPS coordinate.

A rider becomes ineligible at sixty seconds of silence, even before cleanup removes their GEO member. Candidate discovery and acceptance both check freshness. The cleanup script removes stale members atomically, preventing a newly received ping from being erased by a concurrent cleanup.

For scaling, explain that Redis handles current positions and geographic searches. PostgreSQL retains durable orders and reservations. The tracking gateway only recalculates streams subscribed to the changed rider, avoiding a database query for every rider ping when no one is watching.

This project has tested 100 moving riders. Larger city-wide location throughput remains a separate benchmark and should not be claimed as measured.

## Phase four — Async dispatch and recovery

Open `src/dispatch.ts` and the `outbox` schema.

The HTTP handler commits READY and an outbox row. It does not find a rider. The publisher pushes the event into BullMQ, publishes a tracking notification, then marks the outbox row published. A crash before acknowledgement may produce another job. Processing duplicates is safe.

The worker locks the order, expires stale offers and looks for a current pending offer. If one exists, it keeps that offer. Otherwise it searches riders in increasing geographical distance and locks an eligible rider row. Locked rider rows can be skipped and retried. A one-second reconciliation sweep requeues waiting READY orders, recovering lost queue jobs as well as orders whose earlier candidates were busy.

The radius starts at 2 km, expands to 5 km, then 10 km as the order waits. Surge can expand it sooner. The chosen rider is the nearest currently eligible and lockable candidate within that radius. Eligibility includes freshness, spare capacity, offer cooldown and route compatibility.

## Explain double-assignment prevention

A good spoken answer is the following.

> Each order is represented by one database row with one rider ID. Assignment operations lock that row before checking or changing it. The database also allows only one pending offer and one accepted offer per order. Capacity is reserved when the offer is created, so pending offers cannot overbook a rider. Acceptance converts the reserved slot to an active delivery inside the same transaction.

Show the database check that keeps active and reserved counters nonnegative and their sum within capacity. Then show `acceptOffer`. Concurrent requests wait for the same order/rider locks and recheck the committed state. Repeated acceptance returns the existing active assignment and never increments capacity twice.

Locks follow order, rider and then offer. Operations involving more than one rider lock them in sorted order. Route inspection reads other orders while the rider lock protects that rider's route mutations. Deadlock and serialization failures have bounded transaction retries.

## Explain the thirty-second deadline

> The deadline is stored in PostgreSQL. The acceptance endpoint reads it after locking and the final offer update also requires the database clock to be before that deadline. The delayed expiry job releases the reservation and dispatches again. A late queue worker cannot extend the acceptance window.

A test moves the offer deadline into the past and calls acceptance before running expiry. It must fail. Another test races expiry and acceptance and checks the capacity counters afterward.

An offline or route-incompatible acceptance is rejected. Its reservation remains protected until rejection, expiration or cancellation releases it.

## Phase five — Bonus batching and surge

Open `src/routing.ts`.

The planner enumerates routes for at most two orders, always placing pickup before delivery. It requires pickups within 0.5 km and limits added distance to each customer to 2 km. A rider who has already picked up an order is not given a new batch. Existing offers are revalidated at acceptance because the rider may have moved or picked up their first order.

Two orders are still separate orders. They have separate payment, customer ownership, offer acceptance and delivery confirmation. Their ETA includes preceding stops on the shared route. The route appears only in the assigned rider's API, while each customer receives their own order tracking.

Surge is the ratio of waiting orders to fresh spare rider slots near the pickup area. It changes search radius and waiting-order priority. It does not change a customer's paid bill. Rate limiting is the third bonus feature and uses atomic Redis counters by identity and endpoint category.

## Phase six — Realtime tracking and ETA

Open `src/tracking.ts`.

The authenticated SSE endpoint checks that the customer owns the order and sends an initial snapshot. Redis events trigger subsequent snapshots on every API instance serving interested clients. A periodic heartbeat and refresh handle dropped Pub/Sub notifications and stale GPS. Reconnection obtains the current state. Event IDs are not a durable replay log.

ETA uses the actual suggested stop sequence, approximate road distance, estimated speed and pickup waiting time. Say clearly that it is a distance estimate. There is no traffic feed or routing-provider integration. If location is missing, the system returns an unavailable live ETA instead of fabricating a position.

## Phase seven — AI support

Open `src/support.ts`.

The AI receives a short list of read-only tools. It selects a tool and supplies an order ID. The backend validates that ID against the order already authorized for the customer, reads the data and sends the real result back to the provider as a function-call output.

The final customer answer is assembled from verified data. This is a deliberate reliability decision. The model helps interpret the question and select tools, while order status and ETA are factual backend values. A malicious model request for another customer's order is rejected. A generated claim such as DELIVERED cannot overwrite PLACED.

Without an API key, the same tools provide a labeled fallback. The project has provider-protocol tests with simulated model responses. A real OpenAI call requires a separately configured key and has not been represented as tested without one.

Delay reasons come from evidence. An ACCEPTED order older than its preparation allowance is a restaurant delay. A READY order without a rider is waiting for rider availability. Missing fresh GPS is a rider-offline signal. The code does not infer traffic, accidents or breakdowns.

## Demonstration sequence

1. Open `/docs` and create actors through the exact evaluation endpoint.
2. Authorize as a customer and create an order with an idempotency key. Retry the same request and show the same ID.
3. Attempt restaurant acceptance before payment and show the rejection.
4. Use the simulator to demonstrate a correctly signed payment and the complete lifecycle.
5. Start the 300-order workload and show offers, rider capacity, live GPS and the suggested route.
6. Subscribe to one customer's SSE stream and observe snapshots and ETA changes.
7. Ask where the order is and why it is delayed. Explain the response mode and tool evidence.
8. Run `npm test` and `npm run audit` to show race protection and database invariants.

Consult `docs/testing.md` for measured results. Explain the distinction between accelerated simulator travel, assignment waiting time and actual production delivery performance. Public hosting, a real AI key and the final GitHub push are configuration/submission steps outside the local verification evidence.

Implementation references include the official [OpenAI function calling guide](https://developers.openai.com/api/docs/guides/function-calling), [PostgreSQL locking documentation](https://www.postgresql.org/docs/current/explicit-locking.html) and [BullMQ connections guide](https://docs.bullmq.io/guide/connections).

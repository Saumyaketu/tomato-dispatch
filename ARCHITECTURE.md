# Tomato Live — Architecture & Design

This document details the system architecture, data model, concurrency guarantees, real-time tracking pipeline, and key engineering trade-offs behind **Tomato Live**.

---

## 1. System Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients & Evaluation"]
        C["Customer / Restaurant / Rider"]
        E["Eval Harness / /demo Console"]
    end

    subgraph API["Fastify 5 API Layer (src/app.ts, src/routes/*)"]
        AUTH["JWT Auth & RBAC"]
        ORD["Order State Machine & Idempotency"]
        PAY["HMAC-SHA256 Payment Webhook"]
        LOC["5s GPS Ingestion & Rate Limiter"]
        SSE["SSE Gateway (/track & /stream)"]
        SUP["Tool-Grounded AI Support"]
    end

    subgraph Workers["Async Dispatch & Sweepers (src/modules/dispatch)"]
        Q["Dispatch Queue (Redis List / Memory FIFO)"]
        W["DispatchWorker (Concurrency Pool = 12)"]
        SW["Sweepers: Offer Timeout (1s), Offline Riders (5s), Ready Orders (2s)"]
    end

    subgraph Infra["Dual Storage Infrastructure (src/infra/*)"]
        PG["PostgreSQL (Orders, Assignments, Offers, Idempotency, Payments)"]
        RED["Redis (GEOADD/GEOSEARCH, ZSET Heartbeat, Sliding-Window Lua, Pub/Sub)"]
        MEM["In-Memory Twin (Mutex Locks, Geohash Spatial Index, EventEmitter)"]
    end

    C --> API
    E --> API
    ORD -->|"enqueue on READY"| Q
    LOC -->|"5s ping"| RED
    LOC -->|"update rider + active ETA"| PG
    Q --> W
    SW --> Q
    W -->|"score & create offer"| PG
    W -->|"GEOSEARCH nearest riders"| RED
    W -->|"emit tracking event"| RED
    ORD -->|"emit tracking event"| RED
    PAY -->|"emit tracking event"| RED
    RED -->|"Pub/Sub fan-out"| SSE
    SUP -->|"4 grounded tools"| PG
    SUP -->|"telemetry lookup"| RED
    Infra -. "auto-selected when DB/Redis unset" .-> MEM
```

### Order & Dispatch Lifecycle

```mermaid
sequenceDiagram
    participant Cust as Customer
    participant Pay as Payment Webhook
    participant Rest as Restaurant
    participant Q as Dispatch Queue + Worker
    participant Rider as Rider
    participant SSE as SSE Subscribers

    Cust->>Rest: POST /api/orders (Idempotency-Key) -> PLACED
    Pay->>Rest: POST /api/payments/webhook (HMAC-SHA256) -> PAID
    Rest->>Q: POST /api/orders/:id/status (ACCEPTED -> READY)
    Q->>Q: GEOSEARCH nearby riders + batch/surge scoring
    Q->>Rider: Create 30s PENDING DispatchOffer
    Rider->>Q: POST /api/riders/:id/offers/:offerId/accept
    Note over Q,Rider: Canonical lock (order -> rider -> offer) + DB partial unique index
    Q-->>SSE: Emit rider.assigned + initial ETA
    loop Every ~5 seconds
        Rider->>SSE: POST /api/riders/:id/location -> recompute ETA & push rider.location
    end
    Rest->>SSE: PICKED_UP -> DELIVERED (eta_seconds = 0)
```

---

## 2. Data Model

Tomato Live supports two parity storage modes via `IAppDataStore`, `ILocationStore`, `IDispatchQueue`, `IPubSub`, and `IRateLimiter` ([`src/infra/interfaces.ts`](src/infra/interfaces.ts)):
- **`postgres-redis`** (production / Docker Compose)
- **`memory`** (zero-infra dev / automated tests)

### Relational Schema (`src/infra/pg/schema.sql`)

| Table | Purpose | Key Columns & Invariants |
|---|---|---|
| `users` | Auth identities across roles | `id`, `email` (`UNIQUE`), `role` (`customer \| restaurant \| rider \| admin`), `password_hash` (`scrypt`) |
| `restaurants` | Merchant profiles & pickup coordinates | `id`, `owner_user_id` (`FK -> users`), `lat`, `lng`, `address` |
| `riders` | Fleet supply, capacity, online state | `id`, `user_id`, `capacity >= 1`, `active_load` (`CHECK active_load >= 0 AND active_load <= capacity`), `online`, `last_lat`, `last_lng`, `last_ping_ms` |
| `orders` | Order state machine & live ETA state | `id`, `customer_id`, `restaurant_id`, `rider_id`, `status` (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` / `CANCELLED`), `payment_status`, `surge_multiplier`, `total`, `batch_id`, `eta_seconds`, `distance_remaining_km`, `status_history` (`JSONB`) |
| `idempotency_keys` | Atomic order creation deduplication | `PRIMARY KEY (scope, key)`, `request_hash` (SHA-256), `order_id`, `status_code` |
| `dispatch_offers` | 30-second rider offer state machine | `id`, `order_id`, `rider_id`, `status` (`PENDING \| ACCEPTED \| REJECTED \| EXPIRED \| CANCELLED`), `distance_km`, `score`, `is_batched`, `batch_id`, `expires_at_ms` |
| `assignments` | Active & historical rider-order links | `id`, `order_id`, `rider_id`, `offer_id`, `batch_id`, `status` (`ACTIVE \| COMPLETED \| CANCELLED`) |
| `payment_events` | Webhook replay protection | `PRIMARY KEY (id)` (event ID), `order_id`, `event_type`, `amount`, `signature_timestamp`, `raw_payload` |

**Database-Level Hard Invariants:**
1. **Zero double assignments:** `CREATE UNIQUE INDEX uq_assignments_active_order ON assignments(order_id) WHERE status = 'ACTIVE';`
2. **Zero capacity overflow:** `CHECK (active_load >= 0 AND active_load <= capacity)` on `riders`.
3. **Atomic idempotency & webhook deduplication:** `PRIMARY KEY (scope, key)` on `idempotency_keys` and `PRIMARY KEY (id)` on `payment_events`.

### Redis Data Structures

| Key / Channel | Redis Type | Purpose |
|---|---|---|
| `tomato:riders:geo` | Sorted Set (GEO) | `GEOADD` / `GEOSEARCH ... BYRADIUS ... ASC COUNT 200` for $O(\log N + M)$ nearest-rider lookup |
| `tomato:riders:heartbeat` | Sorted Set (`ZSET`) | Epoch-ms heartbeat scores; Lua `ZRANGEBYSCORE` + `ZREM` atomically evicts silent riders (`> 60s`) |
| `tomato:rider:loc:<riderId>` | String (JSON, 1h TTL) | Latest GPS snapshot (`lat`, `lng`, `speed_kmh`, `heading`, `updated_at_ms`) |
| `tomato:dispatch:queue` | List / Delayed ZSET | Decoupled dispatch jobs (`LPUSH` / `BRPOP` / delayed retries) |
| `tomato:rl:<bucket>` | Sorted Set (Lua) | Atomic sliding-window rate limiter matching the in-memory limiter |
| `tomato:track:order:<id>` / `tomato:track:restaurant:<id>` | Pub/Sub | Multi-instance SSE fan-out |

---

## 3. Concurrency, Dispatch & AI Grounding Mechanisms

1. **Double-Assignment & Deadlock Prevention:**
   - Dispatch runs asynchronously in `DispatchWorker` (never inline inside HTTP handlers).
   - Offer acceptance acquires locks in **canonical order** (`order -> rider -> offer`) inside one PostgreSQL transaction (`SELECT ... FOR UPDATE`) or keyed async mutex in memory mode.
   - Winning an offer atomically sets `assignments.status = 'ACTIVE'`, increments `riders.active_load`, sets `orders.rider_id`, and cancels all sibling `PENDING` offers for that order.
2. **Offer Timeout & Capacity Guarding:**
   - `acceptOffer` validates `now <= offer.expires_at_ms` under lock even if the 1-second timeout sweeper has not fired yet, returning `409 OFFER_EXPIRED` and immediately re-enqueueing the order.
   - In-flight offer reservations (`recentInFlightOffersByRider`) prevent concurrent worker jobs from flooding a rider with more pending offers than remaining capacity.
3. **High-Frequency GPS Ingestion:**
   - Idle pings (`active_load === 0`) update Redis GEO/ZSET + `riders` table and skip `orders` queries completely.
   - Offline-to-online recovery sweeps run off the HTTP path (`setImmediate`), and Postgres offline eviction guards against ping races using `AND (last_ping_ms IS NULL OR last_ping_ms <= cutoffMs)`.
4. **Tool-Grounded AI Support (`POST /api/support/ask`):**
   - Enforces strict actor ownership before executing four real inspection tools: `get_order_snapshot`, `get_dispatch_history`, `get_rider_telemetry`, and `classify_delay_reason`.
   - Passes the exact tool traces to Gemini (`gemini-2.0-flash` default) or OpenAI (`gpt-4o-mini` fallback) with an 8s timeout, and falls back to deterministic grounded synthesis when no API key is configured.

---

## 4. Key Trade-offs

| Decision | Choice Made | Alternative Considered | Rationale & Trade-off |
|---|---|---|---|
| **Storage Abstraction** | Dual parity backends (`postgres-redis` + `memory`) | Postgres+Redis only | Enables zero-infra local runs, instant unit/race tests, and single-container free-tier demos while keeping identical invariants in production. Trade-off: two store implementations must stay behaviorally synchronized. |
| **ETA Calculation** | Haversine distance + blended speed (`0.65 * live + 0.35 * city_avg`, clamped `8–55 km/h`) + stop buffers | External road-routing engine (OSRM / Google Routes) | Zero external latency/cost during 5-second rider pings and high-volume simulations. Trade-off: straight-line distance underestimates river/highway detours compared to road-graph routing. |
| **Realtime Transport** | Server-Sent Events (`GET /api/orders/:id/track`, `/api/restaurants/:id/stream`) | Bidirectional WebSockets | Client updates here are server-pushed (`order.*`, `rider.*`), while rider pings are standard idempotent `POST`s. SSE works natively over HTTP/1.1 & reverse proxies, supports `15s` heartbeats, and uses subscribe-before-snapshot buffering so zero events are dropped on connect. |
| **Async Dispatch** | Queue + worker concurrency pool + periodic sweepers (`1s`/`2s`/`5s`) | Synchronous inline dispatch on `READY` | Isolates `POST /api/orders/:id/status` latency from spatial search and retries, and recovers stranded orders if rider supply drops temporarily. |
| **Batching Heuristic** | Max 2 active orders per rider (`<= 1.0 km` pickup radius, `<= 2.5 km` added dropoff detour, `180s` stop buffer) | Full VRP / arbitrary N-stop batching | Predictable $O(1)$ detour math and bounded customer wait times without NP-hard solver overhead. |
| **AI Support Synthesis** | Mandatory local tool execution + optional LLM phrasing (`temperature: 0`, 8s timeout) + deterministic fallback | Pure LLM agent deciding whether to call tools | Prevents hallucinations, guarantees every response cites live order/telemetry state, and remains functional and testable without external LLM quota. |

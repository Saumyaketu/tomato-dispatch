# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service for high-frequency food delivery dispatch, live rider GPS ingestion, realtime SSE tracking with ETA, HMAC-signed idempotent payment webhooks, and tool-grounded AI support.

## Architecture

```mermaid
flowchart LR
    Client["Customers / Restaurants / Riders / Eval Harness"]
    API["Fastify 5 HTTP API + OpenAPI (/docs)"]
    PG["PostgreSQL (Orders, Assignments, Offers, Idempotency, Payments)"]
    RedisGeo["Redis GEO + ZSET Heartbeat (5s pings, 60s offline)"]
    Queue["Async Dispatch Queue (Redis List / Memory FIFO)"]
    Worker["Dispatch Worker + Timeout/Offline Sweepers"]
    PubSub["Pub/Sub (Redis / EventEmitter)"]
    SSE["SSE Gateway (GET /api/orders/:id/track)"]
    AI["AI Support (Grounded Tool Calling + Delay Classifier)"]

    Client --> API
    API --> PG
    API --> RedisGeo
    API -->|enqueue on READY / reject / timeout| Queue
    Queue --> Worker
    Worker --> PG
    Worker --> RedisGeo
    Worker --> PubSub
    PubSub --> SSE
    SSE --> Client
    API --> AI
```

### Dual Storage Modes
- **`postgres-redis` (production / Docker)**: Enabled automatically when `DATABASE_URL` and `REDIS_URL` are set (or `STORAGE_MODE=postgres-redis`). Uses PostgreSQL transactions, `SELECT ... FOR UPDATE`, a `UNIQUE` partial index on `assignments(order_id) WHERE status = 'ACTIVE'`, `CHECK (active_load <= capacity)`, Redis `GEOADD`/`GEOSEARCH`, Redis `ZSET` heartbeat expiry, Redis queue (`LPUSH`/`BRPOP`), Redis Pub/Sub, and Redis rate limiting.
- **`memory` (zero-infra dev / tests)**: Auto-selected when DB/Redis URLs are unset. Mirrors the exact same invariants using per-entity canonical mutex locks, geohash-cell spatial indexing, heartbeat expiry, event-loop-decoupled FIFO queue, and `EventEmitter` pub/sub.

---

## Quick Start

### Local (zero external infra)
```bash
npm install
npm run build
npm start
```
Interactive OpenAPI docs: `http://localhost:3000/docs` (spec at `/docs/json`).

### Production (Docker Compose: PostgreSQL 16 + Redis 7 + API)
```bash
docker compose up --build
```
`docker-compose.yml` defaults to `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` and `ENABLE_EVAL_HOOKS=true`, and reads overrides (such as `JWT_SECRET`, `POSTGRES_PASSWORD`, `GEMINI_API_KEY`, or `OPENAI_API_KEY`) from `.env` or environment variables.

---

## API Contract & Test Hooks

| Endpoint | Auth / Hook | Description |
|---|---|---|
| `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me` | Public / JWT | HS256 JWT auth (`customer`, `restaurant`, `rider`, `admin`), `scrypt` password hashing. |
| `POST /api/orders` | `customer` + `Idempotency-Key` | Idempotent order creation. Replaying same key + body returns `200` (`X-Idempotency-Replayed: true`); different body returns `409 IDEMPOTENCY_CONFLICT`. Order JSON includes `id`, `status`, `total`. |
| `GET /api/orders/:id` | Owner / assigned / `admin` | Order details including live `rider_location` and `eta_seconds`. |
| `POST /api/orders/:id/status` | Role-gated | Strict state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, plus cancellation rules). Blocks `PLACED → ACCEPTED` until `payment_status = 'PAID'`. Enqueues async dispatch job on `READY`. |
| `POST /api/riders/:id/location` | Matching `rider` / `admin` | Stores 5s GPS pings in spatial store, refreshes 60s online heartbeat, recomputes & pushes ETA. |
| `GET /api/riders/:id/offers` *(test hook)* | Matching `rider` / `admin` | Returns `{"offers": [{"offer_id", "order_id", ...}]}` for active non-expired offers. |
| `POST /api/riders/:id/offers/:offerId/accept` | Matching `rider` / `admin` | Atomic lock + 30s timeout check + capacity check + single-assignment guarantee. |
| `POST /api/riders/:id/offers/:offerId/reject` | Matching `rider` / `admin` | Marks offer `REJECTED` and immediately re-enqueues next rider. |
| `GET /api/orders/:id/track` | Owner / assigned / `admin` (`Authorization` or `?token=`) | SSE stream: `snapshot`, `order.status`, `rider.assigned`, `rider.location` (with updated `eta_seconds`), `order.delivered`, `order.cancelled`, 15s keep-alive heartbeats. |
| `POST /api/payments/webhook` *(test hook)* | `X-Signature: t=<unix>,v1=<hex>` | Verifies HMAC-SHA256 over `"<t>.<rawBody>"` with `PAYMENT_WEBHOOK_SECRET` (`whsec_aiopen_r2_test`), rejects bad signatures & stale timestamps (`> 300s`), deduplicates event `id` idempotently (`200 { duplicate: true }`), checks amount. |
| `POST /api/orders/:id/payment/razorpay` | `customer` / `admin` | Creates a Razorpay order (amount in paise, `notes.order_id` set) for Razorpay Checkout. |
| `POST /api/payments/razorpay/verify` | `customer` / `admin` | Verifies Checkout `HMAC-SHA256(razorpay_order_id\|razorpay_payment_id)` signature, cross-checks Razorpay API, and marks order `PAID`. |
| `POST /api/payments/razorpay/webhook` | `X-Razorpay-Signature` | Verifies raw-body HMAC-SHA256 with `RAZORPAY_WEBHOOK_SECRET`, handles `payment.captured` / `order.paid` / `payment.failed` (paise→major), deduplicates via `x-razorpay-event-id`. |
| `POST /api/support/ask` | Authenticated | Executes real tool calls (`get_order_snapshot`, `get_dispatch_history`, `get_rider_telemetry`, `classify_delay_reason`) and returns grounded answer + `delay_classification`. Uses OpenAI/Gemini when API key is set; otherwise uses deterministic grounded synthesis. |
| `POST /api/eval/actors` *(test hook)* | `ENABLE_EVAL_HOOKS=true` | Returns `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}` seeded online near `near`. |
| `GET /api/ops/surge`, `/api/ops/metrics`, `/api/ops/delays` | Public (`/surge`) / `admin` | Surge multiplier, invariant check (`double_assigned_orders === 0`), delay classification summary. |

### Consistent Error Format
```json
{
  "error": {
    "code": "INVALID_STATE_TRANSITION",
    "message": "Cannot transition order from DELIVERED to CANCELLED",
    "details": { "from": "DELIVERED", "to": "CANCELLED", "allowed": [] },
    "request_id": "req-..."
  }
}
```

---

## Walkthrough Deep-Dive

1. **How double assignment is prevented**
   - Dispatch never runs inline inside HTTP requests; `READY` pushes a job to the queue consumed by `DispatchWorker`.
   - Accepting an offer locks resources in **canonical order** (`order → rider → offer`) inside a single transaction (`SELECT ... FOR UPDATE` in PostgreSQL; keyed async mutex in memory).
   - Database-level backstops: `UNIQUE (order_id) WHERE status = 'ACTIVE'` partial index on `assignments` and `CHECK (active_load >= 0 AND active_load <= capacity)` on `riders`.
   - Sibling pending offers for the same order are atomically cancelled when one wins.

2. **What happens when a rider accepts after the 30-second timeout**
   - Acceptance checks `now <= offer.expires_at` and `offer.status === 'PENDING'` *under lock*, even if the background timeout sweeper hasn't ticked yet.
   - If expired, the offer is marked `EXPIRED`, `409 OFFER_EXPIRED` is returned, and the order is immediately re-enqueued for the next nearest rider (excluding riders who already timed out or rejected that order).

3. **How location writes scale**
   - Pings hit Redis (`GEOADD` + `ZADD` heartbeat + TTL metadata hash) in a single pipeline — O(log N) per write, no heavy row-lock churn on the relational orders index during idle movement.
   - Nearest-rider lookups run `GEOSEARCH ... BYRADIUS ... ASC COUNT 40` in O(log N + M) without full-table scans.
   - Silent riders (>60s) are evicted cheaply via `ZRANGEBYSCORE` on the heartbeat sorted set.
   - Realtime updates fan out through Pub/Sub so multiple API replicas can serve SSE connections horizontally.

---

## Bonus Features
- **Batching 2 orders on one route**: Riders with `active_load = 1` and `capacity >= 2` can take a second order when pickups are within `BATCH_PICKUP_RADIUS_KM` (`1.0 km`) and added dropoff detour is within `BATCH_MAX_DETOUR_KM` (`2.5 km`). Batched orders share a `batch_id` and include stop buffer in ETA.
- **Surge-aware assignment**: Tracks live `demand_open_orders / available_rider_slots`. When demand exceeds threshold (`1.5`), search radius widens (`5 km → 8 km`), aging orders receive priority score boost to prevent starvation, and surge metrics are exposed at `GET /api/ops/surge`.
- **Rate limiting**: Sliding-window rate limiter (Redis-backed in prod, Map-backed in memory) emitting `X-RateLimit-*` and `Retry-After` headers with `429 RATE_LIMITED`.

---

## Tests & Load Simulator

```bash
# Typecheck and build
npm run typecheck
npm run build

# Full integration + dispatch concurrency race suite (includes 100 riders / 300 orders burst)
npm test

# Dispatch race tests only
npm run test:race

# G2 simulator: 200 orders & 100 moving riders (boots in-process if SIM_BASE_URL unset)
npm run simulate

# Run simulator against a live deployment
SIM_BASE_URL=http://localhost:3000 npm run simulate
```

## Environment Variables
See [`.env.example`](.env.example) for the complete list. Key required deployment variables:
- `STORAGE_MODE` (`auto` | `memory` | `postgres-redis`)
- `DATABASE_URL` and `REDIS_URL`
- `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
- Optional Razorpay Test/Live Mode: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_CURRENCY`
- `ENABLE_EVAL_HOOKS=true`
- `JWT_SECRET`
- Optional: `GEMINI_API_KEY` or `OPENAI_API_KEY` for LLM synthesis on top of grounded tool outputs.

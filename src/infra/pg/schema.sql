-- Tomato Live PostgreSQL Schema
-- Enforces concurrency invariants at the database level:
--   1. UNIQUE partial index on assignments(order_id) WHERE status = 'ACTIVE' -> zero double assignment
--   2. CHECK (active_load >= 0 AND active_load <= capacity) on riders -> zero capacity overflow
--   3. PRIMARY KEY (scope, key) on idempotency_keys -> atomic order creation idempotency
--   4. PRIMARY KEY (id) on payment_events -> atomic webhook deduplication

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  address TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_restaurants_owner ON restaurants(owner_user_id);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity >= 1),
  active_load INTEGER NOT NULL DEFAULT 0 CHECK (active_load >= 0 AND active_load <= capacity),
  online BOOLEAN NOT NULL DEFAULT FALSE,
  last_lat DOUBLE PRECISION,
  last_lng DOUBLE PRECISION,
  last_ping_at TIMESTAMPTZ,
  last_ping_ms BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_riders_user ON riders(user_id);
CREATE INDEX IF NOT EXISTS idx_riders_online ON riders(online) WHERE online = TRUE;

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES users(id),
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  rider_id TEXT REFERENCES riders(id),
  status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL CHECK (payment_status IN ('PENDING', 'PAID', 'FAILED')),
  items JSONB NOT NULL,
  subtotal DOUBLE PRECISION NOT NULL,
  surge_fee DOUBLE PRECISION NOT NULL DEFAULT 0,
  surge_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1,
  total DOUBLE PRECISION NOT NULL,
  pickup_lat DOUBLE PRECISION NOT NULL,
  pickup_lng DOUBLE PRECISION NOT NULL,
  dropoff_lat DOUBLE PRECISION NOT NULL,
  dropoff_lng DOUBLE PRECISION NOT NULL,
  delivery_address TEXT,
  batch_id TEXT,
  eta_seconds INTEGER,
  distance_remaining_km DOUBLE PRECISION,
  idempotency_key TEXT,
  idempotency_hash TEXT,
  placed_at TIMESTAMPTZ NOT NULL,
  paid_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ,
  assigned_at TIMESTAMPTZ,
  picked_up_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  cancellation_reason TEXT,
  status_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(rider_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_ready_unassigned ON orders(status) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  order_id TEXT NOT NULL REFERENCES orders(id),
  status_code INTEGER NOT NULL DEFAULT 201,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  rider_id TEXT NOT NULL REFERENCES riders(id),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
  distance_km DOUBLE PRECISION NOT NULL,
  score DOUBLE PRECISION NOT NULL,
  is_batched BOOLEAN NOT NULL DEFAULT FALSE,
  batch_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  responded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_offers_rider_pending ON dispatch_offers(rider_id, status, expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_offers_order ON dispatch_offers(order_id, status);
CREATE INDEX IF NOT EXISTS idx_offers_expired ON dispatch_offers(expires_at_ms) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  rider_id TEXT NOT NULL REFERENCES riders(id),
  offer_id TEXT NOT NULL REFERENCES dispatch_offers(id),
  batch_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'COMPLETED', 'CANCELLED')),
  assigned_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ
);

-- HARD INVARIANT: At most ONE active rider assignment per order.
CREATE UNIQUE INDEX IF NOT EXISTS uq_assignments_active_order
  ON assignments(order_id) WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_assignments_rider_active
  ON assignments(rider_id) WHERE status = 'ACTIVE';

CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  event_type TEXT NOT NULL,
  amount DOUBLE PRECISION NOT NULL,
  signature_timestamp BIGINT NOT NULL,
  raw_payload TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_events_order ON payment_events(order_id);

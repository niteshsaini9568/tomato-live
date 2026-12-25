BEGIN;
SELECT pg_advisory_xact_lock(7331); -- several instances may boot at once

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,
  lng           double precision,
  capacity      int NOT NULL DEFAULT 0,
  active_count  int NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- last line of defence: a rider can never hold more orders than they can carry
  CONSTRAINT rider_capacity CHECK (active_count >= 0 AND active_count <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES users(id),
  rider_id        uuid REFERENCES users(id), -- one column: an order cannot have two riders
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  items           jsonb NOT NULL DEFAULT '[]',
  total           numeric(12, 2) NOT NULL CHECK (total >= 0),
  paid            boolean NOT NULL DEFAULT false,
  pickup_lat      double precision NOT NULL,
  pickup_lng      double precision NOT NULL,
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  cancel_reason   text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  paid_at         timestamptz,
  accepted_at     timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_customer ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_unassigned ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE IF NOT EXISTS offers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders(id),
  rider_id   uuid NOT NULL REFERENCES users(id),
  status     text NOT NULL DEFAULT 'PENDING'
             CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
-- an order is offered to one rider at a time, and accepted at most once
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_expiry ON offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id, created_at);

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY, -- provider event id: a replayed event cannot be processed twice
  order_id    uuid NOT NULL REFERENCES orders(id),
  type        text NOT NULL,
  amount      numeric(12, 2),
  received_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;

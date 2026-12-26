# Architecture

One Node deployable (Fastify) with clear modules. Every instance runs the HTTP API, a BullMQ dispatch worker and two sweepers. Postgres is the source of truth for orders, offers and rider load. Redis holds what is hot and short-lived: rider positions, the dispatch queue and the realtime fan-out. Run more instances to scale; they coordinate only through Postgres and Redis.

## Diagram

```mermaid
flowchart LR
  subgraph Clients
    C[Customer]
    R[Restaurant]
    D[Rider app]
    P[Payment provider]
  end

  subgraph App["Node instance (x N)"]
    API[HTTP API<br/>orders · riders · auth · support]
    WH[Webhook<br/>HMAC verify]
    SSE[SSE gateway<br/>/track]
    W[Dispatch worker<br/>BullMQ, 20 parallel]
    SW[Sweepers<br/>offers 1s · offline 5s]
    AI[Support<br/>LLM tool loop]
  end

  subgraph PG[Postgres: source of truth]
    U[(users)]
    O[(orders)]
    OF[(offers)]
    PE[(payment_events)]
  end

  subgraph RD[Redis]
    GEO[(riders:geo<br/>GEO set)]
    SEEN[(riders:seen<br/>last ping ZSET)]
    Q[(dispatch queue)]
    PS[(pub/sub<br/>order:id)]
  end

  LLM[Groq / Claude]

  C -- place order / track --> API
  C -- EventSource --> SSE
  R -- status changes --> API
  D -- ping every 5s --> API
  D -- poll offers / accept --> API
  P -- signed webhook --> WH

  API -- order, status, accept<br/>row-locked tx --> PG
  API -- READY --> Q
  API -- GEOADD, ZADD --> GEO & SEEN
  API -- PUBLISH --> PS
  WH -- event id PK + paid --> PG
  WH -- PUBLISH paid --> PS

  Q --> W
  W -- GEOSEARCH nearest --> GEO
  W -- lock order, then rider;<br/>insert offer --> PG
  SW -- expire offers, requeue --> PG
  SW -- requeue --> Q
  SW -- drop silent riders --> GEO

  PS -- PSUBSCRIBE order:* --> SSE
  AI -- get_order / classify_delay --> PG
  AI <--> LLM
```

### Life of an order

1. **Place.** `POST /api/orders` with `Idempotency-Key`. The insert relies on `UNIQUE (customer_id, idempotency_key)`, so retries and concurrent duplicates return the same order.
2. **Pay.** The provider calls the webhook. The signature is checked over the raw bytes, the event id is inserted as a primary key, and the order is marked paid in the same transaction.
3. **Accept, then READY.** The restaurant moves the order (accepting needs `paid`). `READY` enqueues a dispatch job (job id `d-<order>`, so it is never queued twice).
4. **Dispatch.** The worker `GEOSEARCH`es online riders near the pickup (5 km, or 8 km in surge), puts riders already on the same route first, locks the order row and then the rider row (`SKIP LOCKED`), checks capacity including pending offers, and inserts an offer that expires in 30s.
5. **Accept the offer.** In one transaction: lock the order, lock the offer, reject if expired or not pending, increment rider load only `WHERE active_count < capacity`, and set `rider_id` only `WHERE rider_id IS NULL`.
6. **Track.** Each rider ping publishes to `order:<id>` for every order the rider carries. Each instance holds one `PSUBSCRIBE order:*` and forwards events to its SSE clients with a fresh ETA.
7. **Pickup and delivery.** Both are rider-only transitions. `DELIVERED` frees the rider's slot.

## Data model

### Postgres

```mermaid
erDiagram
  users ||--o{ orders : "customer_id"
  users ||--o{ orders : "restaurant_id"
  users |o--o{ orders : "rider_id"
  orders ||--o{ offers : "order_id"
  users ||--o{ offers : "rider_id"
  orders ||--o{ payment_events : "order_id"

  users {
    uuid id PK
    text role "customer | restaurant | rider | admin"
    text email UK
    text password_hash "scrypt"
    float lat
    float lng
    int capacity "riders"
    int active_count "CHECK 0..capacity"
  }
  orders {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    uuid rider_id FK "single column: one rider"
    text status "CHECK enum"
    jsonb items
    numeric total
    bool paid
    float pickup_lat
    float pickup_lng
    float drop_lat
    float drop_lng
    text idempotency_key "UNIQUE with customer_id"
    text request_hash "detects key reuse"
    timestamptz created_at_and_each_step
  }
  offers {
    uuid id PK
    uuid order_id FK "unique WHERE PENDING; unique WHERE ACCEPTED"
    uuid rider_id FK
    text status "PENDING | ACCEPTED | REJECTED | EXPIRED | CANCELLED"
    timestamptz expires_at "DB clock"
  }
  payment_events {
    text id PK "provider event id"
    uuid order_id FK
    text type
    numeric amount
  }
```

The constraints do the safety work, not just the code:

| Rule | Enforced by |
|---|---|
| One order per idempotency key | `UNIQUE (customer_id, idempotency_key)` |
| One live offer per order | partial unique index `offers(order_id) WHERE status='PENDING'` |
| One accepting rider per order | partial unique index `WHERE status='ACCEPTED'`, plus a single `rider_id` column |
| Rider never over capacity | `CHECK (active_count <= capacity)` |
| Webhook processed once | `payment_events.id` primary key |
| Only valid statuses | `CHECK (status IN (...))` |

### Redis

| Key | Type | Purpose |
|---|---|---|
| `riders:geo` | GEO set | online riders' positions; `GEOSEARCH` for nearest |
| `riders:seen` | ZSET (rider → last ping ms) | offline detection: a Lua sweep removes riders silent > 60s from both sets |
| `rider:<id>:loc` | string (JSON), 1h TTL | latest position for order views and ETA |
| `rider:<id>:orders` | set | orders a rider carries, used to fan pings out to trackers |
| `order:<id>` | pub/sub channel | `assigned`, `status`, `paid`, `location` events |
| `bull:dispatch:*` | BullMQ | dispatch jobs (Redis set to `noeviction` so jobs are never dropped) |
| `fastify-rate-limit-*` | counters | rate-limit buckets shared by all instances |

## Trade-offs

| Decision | Why | Cost / when to change |
|---|---|---|
| **Correctness in Postgres, not in the queue** | Workers run in parallel on every instance. Row locks with a fixed order (order, then rider) and unique indexes make double assignment impossible even with duplicate jobs or retries. | Each dispatch is a short transaction. Fine for 50k orders a day (under 1/s on average). At much higher volume, partition dispatch by zone so locks don't contend. |
| **Locations only in Redis** | A ping is a few O(log n) in-memory writes; Postgres never sees ping traffic. 5k riders every 5s is about 1k writes/s, small for one Redis. | Position history is not kept. Add a sampled write to a time-series store if ops need replay. Shard `riders:geo` by city zone past one Redis. |
| **Offer expiry by DB clock + 1s sweeper** | `expires_at` and the accept check both use `now()` in Postgres, so app clock skew can't let a late accept win. The sweeper moves the order on even when the rider never answers. | The order may wait up to about a second extra before moving to the next rider. |
| **Riders poll offers (`GET /offers`)** | It's what the evaluator's contract uses, and it's simple and stateless. | A push channel (SSE/WebSocket per rider) would cut offer latency and polling load. |
| **SSE, not WebSocket, for tracking** | Tracking is one-way (server → customer). SSE works over plain HTTP, reconnects natively, and authenticates with `?token=`. | Two-way chat would need WebSocket. |
| **Pub/sub fan-out, one `PSUBSCRIBE` per instance** | Any instance can serve any tracker; no sticky sessions. | Pub/sub is fire-and-forget: a client that disconnects misses events but gets a full snapshot on reconnect. Use Redis Streams if every event must be replayable. |
| **Straight-line ETA × 1.3 road factor at 20 km/h** | No external maps API, deterministic, testable, updates on every ping. | Not traffic-aware. Swap in a routing API (OSRM / Google) behind `etaSeconds()`. |
| **Surge = local demand per free rider; widen radius** | Cheap to compute per dispatch, needs no pricing changes, and pulls idle riders from next door. | Demand counts by scanning unassigned orders; geo-index orders if one city's backlog grows large. No surge pricing. |
| **Batching = same restaurant, drop-offs within 2 km** | Two orders on one route, within the rider's capacity of 2. | Not a route optimiser. A real one would check detour time, not just drop-off distance. |
| **Delay classification is rules, not AI** | Ops need it deterministic and explainable; the LLM only phrases the answer from tool results. | Thresholds (45-minute promise, 20-minute kitchen time) are fixed constants. |
| **LLM grounding guard** | The model sees orders only through tools that check ownership, and an answer without a successful `get_order` is discarded for the rules answer. | Answers are slower than rules (one or two LLM round trips). |
| **One deployable** | Simplest to run and reason about; the brief allows it. | API and worker scale together; `RUN_WORKER=false` gives API-only instances if they need to scale apart. |
| **Free hosting: Render web + Key Value, Neon Postgres** | Zero cost for the contest, and Neon's free Postgres does not expire (Render's does after 30 days). All in Singapore. Passed the 300-order simulator. | Render's free web service has 0.1 CPU and sleeps after 15 idle minutes (kept awake by a 10-minute GitHub Actions ping). Use paid instances for real traffic. |

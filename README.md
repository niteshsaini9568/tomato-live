# Tomato Live: order dispatch and live tracking backend

Node 22 · Fastify · Postgres · Redis (GEO, pub/sub, BullMQ) · Claude or Groq for support.

**Live:** https://tomato-live-uicn.onrender.com · API docs: https://tomato-live-uicn.onrender.com/docs · eval hooks on, webhook secret `whsec_aiopen_r2_test`.
On the live deployment, the API tests and the simulator (100 riders, 300 orders in 2 minutes) pass: 300/300 assigned and delivered, 0 double assignments, 0 riders over capacity.

Architecture diagram, data model and trade-offs: **[ARCHITECTURE.md](ARCHITECTURE.md)**.

## Test logins (live)

`POST /api/auth/login {"email", "password"}` returns a JWT. Use it as `Authorization: Bearer <token>`, or click **Authorize** in `/docs`.

| Role | Email | Password |
|---|---|---|
| admin | `admin@tomato.local` | `qlkaD4dVqVT0GlsL` |
| customer | `customer@tomato.dev` | `demo12345` |
| restaurant | `restaurant@tomato.dev` | `demo12345` |
| rider | `rider@tomato.dev` | `demo12345` |

For fresh actors with tokens, call the eval hook: `POST /api/eval/actors {"riders": 2, "restaurants": 1, "customers": 1, "near": {"lat": 12.97, "lng": 77.59}, "rider_capacity": 2}`.

## Feature status

| Requirement | Status | Where |
|---|---|---|
| M1 Auth, roles, validation, one error format | ✅ Done | `auth.js`, `errors.js`; JSON-schema validation on every route |
| M2 State machine + idempotent create | ✅ Done | `orders.js` (`TRANSITIONS`), unique `(customer_id, idempotency_key)` |
| M3 Rider locations, 60s offline | ✅ Done | `location.js`: Redis GEO + last-seen ZSET + Lua sweep |
| M4 Dispatch, 30s offers, concurrency safe | ✅ Done | `dispatch.js`: BullMQ worker, row locks, partial unique indexes, capacity CHECK |
| M5 Live tracking with ETA | ✅ Done | `tracking.js`: SSE over Redis pub/sub, ETA on every ping |
| M6 Signed, idempotent payment webhook; accept only after payment | ✅ Done | `payments.js` |
| M7 AI support with tool calls + delay classification | ✅ Done | `support.js`: Groq (live) or Claude, grounding guard, rules fallback; `GET /api/admin/delays` |
| G1 Dispatch race tests | ✅ Done | `test/api.test.js`, `test/edge.test.js`, `scripts/chaos.js` |
| G2 Simulator, 200 orders / 100 moving riders | ✅ Done | `scripts/simulate.js` |
| Bonus: batching 2 orders on one route | ✅ Done, live | same restaurant + drop-offs within 2 km |
| Bonus: surge-aware assignment | ✅ Done, live | radius 5 → 8 km when demand per free rider ≥ 1.5; `GET /api/surge` |
| Bonus: rate limiting | ✅ Done, live | 1200/min per verified user, Redis-backed |
| Frontend | ➖ Not built | optional in the brief; `/docs` is the UI |

## How it runs

At runtime, the only AI is in `POST /api/support/ask`. Every answer includes the tool calls it was built from, and an answer that never read the order is replaced by the rules-based one.

One deployable with clear modules. Every instance runs the HTTP API, the dispatch worker and the sweepers. Run more copies to scale; set `RUN_WORKER=false` on some of them if you want API-only copies.

```
src/
  server.js     boot: migrate, seed admin, start API + worker + offline sweeper
  app.js        Fastify, raw-body JSON parser, error format, OpenAPI (/docs), rate limit
  auth.js       JWT, roles, register/login
  orders.js     order API, state machine, idempotency
  dispatch.js   BullMQ queue + worker, offers, accept/reject, offer expiry sweeper
  location.js   rider pings in Redis GEO, offline sweeper, ETA
  tracking.js   SSE stream fed by Redis pub/sub
  payments.js   signed webhook
  support.js    AI support (tool calls) + delay classification for ops
  eval.js       test hooks + invariant stats
  schema.sql    tables, constraints and indexes
scripts/simulate.js   200 orders / 100 moving riders load simulator
test/api.test.js      integration tests, including dispatch races
```

## Run locally

```bash
cp .env.example .env          # local settings: ports, dev secrets, EVAL_ENABLED=true
docker compose up -d          # Postgres on :5433, Redis on :6380
npm install
npm run dev                   # API on :3100 (see .env), docs at http://localhost:3100/docs
npm test                      # all suites against the running server (~3 min)
npm run test:unit             # pure logic only, no server
npm run simulate              # ORDERS=300 RIDERS=100 to match the evaluator's load
npm run chaos                 # adversarial load + direct Postgres/Redis consistency checks
```

### What the tests cover

| Suite | |
|---|---|
| `test/unit.test.js` | webhook signature (tamper, tolerance boundary, 12 malformed headers), ETA, haversine, every delay reason |
| `test/api.test.js` | happy paths, idempotency, payment gating, dispatch, decline, timeout, SSE, support, accept races |
| `test/edge.test.js` | all 120 (state × target × role) transitions against a separately written table; concurrent duplicate transitions; cancel racing accept; ownership for every role; webhook races (10 copies of one event → one 200), raw-byte signing, future timestamps; 19 malformed inputs (all 4xx with the standard error body); forged / expired / `alg:none` / edited tokens; radius; cancel freeing capacity; tracking across two instances; rate limiting, including rotating made-up tokens |
| `test/offline.test.js` | a rider silent for 60s goes offline, gets no offers, shows up as `RIDER_OFFLINE` in support, and comes back on its next ping (~75s) |
| `scripts/chaos.js` | 300 orders, 60 riders, two instances: triple-tapped accepts, accept + reject together, lapsed and late accepts, retried order creation, duplicate webhooks and transitions, admin cancels mid-flight. It then checks 16 invariants straight from Postgres and Redis (one accepting rider per order, capacity including pending offers, rider load, Redis tracking sets matching the DB, no paid-less accepts, timestamp order, no late accept ever succeeding, zero 5xx) |

Set `BASE_URL` (default `http://localhost:3100`) and, for the cross-instance tests, `BASE_URL_2` pointing at a second instance on the same DB and Redis.

`docker compose --profile app up` also runs the API in a container on :3200.

## Deploy (Render)

`render.yaml` is a Blueprint: web service (Docker) + Postgres + Key Value (Redis, `noeviction`). In Render: **New → Blueprint →** pick the repo, then fill in `GROQ_API_KEY` (free at console.groq.com) or `ANTHROPIC_API_KEY`. Already set for the evaluator: `EVAL_ENABLED=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`.

The live deployment uses the blueprint's web service and Key Value, with Postgres on **Neon** (free, no expiry) instead of Render's free Postgres, which is deleted after 30 days. To do the same, set `DATABASE_URL` to the Neon connection string and `PGSSL=true`.

| Env | Default | |
|---|---|---|
| `DATABASE_URL`, `REDIS_URL` | local compose | `PGSSL=true` if your Postgres needs TLS |
| `JWT_SECRET` | dev value | set in prod |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | |
| `EVAL_ENABLED` | `false` | turns on `POST /api/eval/actors` |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `admin@tomato.local` / `admin123` | admin is seeded at boot |
| `OFFER_TTL_SECONDS` | `30` | how long a rider has to accept |
| `DISPATCH_RADIUS_KM` | `5` | |
| `SURGE_RATIO` | `1.5` | Demand per free rider that counts as surge |
| `SURGE_RADIUS_KM` | `8` | Dispatch radius during surge |
| `BATCH_DROP_KM` | `2` | Max distance between drop-offs for two orders to share a route |
| `ANTHROPIC_API_KEY`, `SUPPORT_MODEL` | none, `claude-opus-5-5` | Claude for support; used first when set |
| `GROQ_API_KEY`, `GROQ_MODEL` | none, `openai/gpt-oss-120b` | Groq for support when there is no Anthropic key. With neither key, support answers with rules from the same tool output |

## API

Full OpenAPI at **`/docs`** (JSON at `/docs/json`). Auth is `Authorization: Bearer <JWT>`; roles are `customer`, `restaurant`, `rider`, `admin`.

| Method | Path | Who |
|---|---|---|
| POST | `/api/auth/register`, `/api/auth/login` | anyone |
| POST | `/api/orders` (header `Idempotency-Key`) | customer |
| GET | `/api/orders/:id` (includes `rider_location`, `eta_seconds`) | owner customer, restaurant, assigned rider, admin |
| POST | `/api/orders/:id/status` `{status, reason?}` | depends on the move, see below |
| GET | `/api/orders/:id/track` (SSE) | same as GET order |
| POST | `/api/riders/:id/location` `{lat, lng}` | that rider |
| GET | `/api/riders/:id`, `/api/riders/:id/offers` | that rider, admin |
| POST | `/api/riders/:id/offers/:offerId/accept` and `/reject` | that rider |
| POST | `/api/payments/webhook` | payment provider (signed) |
| POST | `/api/support/ask` `{question, order_id?}` | customer, admin |
| GET | `/api/admin/delays`, `/api/admin/stats` | admin |
| POST | `/api/eval/actors` | test hook, when `EVAL_ENABLED=true` |

**Errors** always look like `{"error": {"code": "ILLEGAL_TRANSITION", "message": "...", "details": {...}}}`, with 400 validation, 401 auth, 403 role/ownership, 404, 409 conflicts (illegal transition, expired offer, duplicate webhook), 422 semantic (idempotency key reused with another body, amount mismatch), 429 rate limit.

**Orders.** Body: `{restaurant_id, items: [{name, price, quantity}], dropoff?: {lat, lng}}`. `total` is computed from the items (a `total` field is used only if items carry no prices). The dropoff defaults to the customer's location. The same `Idempotency-Key` from the same customer returns the same order (201 the first time, then 200 with `Idempotent-Replayed: true`). The same key with a different body returns 422. Concurrent duplicates are settled by a unique index, not by checking first.

### State machine

```
PLACED ──(restaurant, needs payment)──▶ ACCEPTED ──(restaurant)──▶ READY ──(assigned rider)──▶ PICKED_UP ──(assigned rider)──▶ DELIVERED
  │ customer / restaurant / admin          │ restaurant / admin         │ admin
  └──────────────▶ CANCELLED ◀─────────────┴────────────────────────────┘        (no cancellation after pickup)
```

Admin may make any legal move. Anything else returns `409 ILLEGAL_TRANSITION` with the moves allowed from the current state. Each transition locks the order row, so two concurrent moves can't both succeed. `READY` puts the order on the dispatch queue. `DELIVERED` and `CANCELLED` free the rider's slot.

### Live tracking (SSE)

`GET /api/orders/:id/track` with a bearer header, or `?token=<jwt>` for browser `EventSource`. Events:

| event | data |
|---|---|
| `snapshot` | the full order view, sent first |
| `assigned` | `{rider_id, order}` when a rider accepts |
| `status` | `{status, from, order}` on every transition |
| `paid` | `{order}` when the payment webhook lands |
| `location` | `{lat, lng, at, status, eta_seconds}` on every rider ping |

The stream closes after `DELIVERED` or `CANCELLED`, with a heartbeat comment every 15s. ETA is the straight-line distance × 1.3 road factor at 20 km/h, through the restaurant if the food isn't picked up yet, plus pickup and handoff time. It is recomputed on every ping, so it falls as the rider gets closer (the tests check this).

### Payments

`X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, checked over the exact raw bytes before the body is even validated, with a constant-time compare.

- forged or tampered → `401 INVALID_SIGNATURE`
- timestamp older or newer than 5 minutes (a captured request replayed later) → `401 STALE_SIGNATURE`
- same event id again, even freshly signed → `409 DUPLICATE_EVENT`. Event ids are a primary key, inserted in the same transaction that marks the order paid, so an event is processed exactly once.
- `amount` must equal the order total, in rupees or in paise (total × 100); anything else → `422 AMOUNT_MISMATCH`

The restaurant can only move an order to `ACCEPTED` after `payment.succeeded`; before that it gets `409 PAYMENT_REQUIRED`.

### AI support

`POST /api/support/ask {"question": "why is it late?", "order_id": "..."}` (the order defaults to the customer's latest). The model is Claude when `ANTHROPIC_API_KEY` is set, otherwise Groq when `GROQ_API_KEY` is set (OpenAI-compatible tool calling, same tools and guard; the response says which in `provider`). The model gets two tools, `get_order` and `classify_delay`. Both read Postgres and Redis and check that the caller owns the order, so the model can't read someone else's order by guessing an id. The system prompt forbids stating anything a tool didn't return. On top of that, an answer that never successfully called `get_order` is thrown away. The response includes `tool_calls` (inputs and outputs), so every claim can be traced to data. If there is no API key, Claude refuses (server-side fallback is on), the model skips the tools, or an API error happens, the same tools feed a rules-based answer (`"mode": "rules"`).

Delay classification is deterministic and comes from the order timeline. Reason codes: `AWAITING_PAYMENT`, `RESTAURANT_NOT_CONFIRMED`, `KITCHEN_DELAY`, `NO_RIDER_AVAILABLE`, `RIDERS_DECLINING`, `SLOW_PICKUP`, `RIDER_OFFLINE`, `SLOW_DELIVERY`, against a 45-minute promise. Ops get every active order grouped by reason at `GET /api/admin/delays`.

## Walkthrough answers

### How is double assignment prevented?

The queue is not trusted for this: 20 worker slots per instance, across any number of instances, dispatch in parallel. Correctness lives in Postgres:

1. **One lock order.** Dispatch, accept and status changes all lock the **order row first** (`SELECT … FOR UPDATE`), then the **rider row**. Concurrent work on one order is serialised, and there is no lock cycle, so no deadlocks.
2. **One live offer per order.** A partial unique index `offers(order_id) WHERE status='PENDING'`, plus one acceptance per order (`WHERE status='ACCEPTED'`).
3. **One rider per order.** `orders.rider_id` is a single column, set with `WHERE rider_id IS NULL` inside the locked transaction.
4. **Capacity.** When offering, the rider row is locked with `FOR UPDATE SKIP LOCKED` (a busy rider is skipped, not waited on), and `active_count + pending offers < capacity` is required, so offers never overbook. Accepting runs `UPDATE … SET active_count = active_count + 1 WHERE active_count < capacity`. Underneath all of that, a `CHECK (active_count <= capacity)` constraint makes over-capacity impossible even if the code had a bug.

Checked by `test/api.test.js` (10 parallel accepts of one offer give exactly one 200; a capacity-2 rider facing 6 ready orders ends with exactly 2) and by the simulator. With 300 orders and 100 riders on two instances sharing one DB, all 300 were assigned and delivered in about 2 minutes, with `orders_with_two_riders: 0` and `riders_over_capacity: 0`.

### What happens when a rider accepts after the timeout?

Each offer carries `expires_at = now() + 30s`, set by the database clock. The accept transaction re-reads the offer under lock. If `expires_at <= now()`, it marks the offer `EXPIRED`, re-queues the order and returns **`409 OFFER_EXPIRED`**, even if the sweeper hasn't reached that offer yet. Separately, a 1-second sweeper expires overdue offers and re-queues READY orders that nobody is working on. The next dispatch skips riders who already let this order lapse in the last 2 minutes, so it moves on to the next-nearest rider. If the order has already gone to someone else, a late accept gets `409 OFFER_EXPIRED` or `OFFER_CANCELLED` and never touches the assignment. There is a test for this.

### How do location writes scale?

A ping never touches Postgres. It is one Redis `MULTI`: `GEOADD` into the online-riders set, `ZADD` of the last-seen time, `SET` of the latest position, and `SMEMBERS` of the orders this rider carries, then a `PUBLISH` per carried order. That's a handful of O(log n) in-memory operations. 50k orders a day with, say, 5k active riders pinging every 5s is about 1k writes/s, a small fraction of what a single Redis handles. Nearest-rider lookup is `GEOSEARCH … BYRADIUS … ASC COUNT 25`. Offline detection is a Lua script run every 5s that atomically removes riders whose last ping is more than 60s old from both sets, so they can't be offered anything. Dispatch also re-checks last-seen in case the sweeper is a few seconds behind. Tracking fans out through Redis pub/sub with one pattern subscription per process, so any instance can serve any SSE client. Next steps if it grows: shard the GEO set by city zone, and batch pings at the edge.

## Bonus features

- **Batching.** A rider already holding a READY order from the same restaurant, with a drop-off within 2 km (`BATCH_DROP_KM`) of the new one, gets first pick of it, within capacity (2). That puts two orders on one route. Test: `batching` in `test/edge.test.js`.
- **Surge-aware assignment.** Before every offer, dispatch compares demand (unassigned READY orders within 5 km of the pickup) with supply (online riders there who still have room). When demand is at least 2 and the ratio is at least 1.5 (`SURGE_RATIO`), the search radius widens from 5 to 8 km (`SURGE_RADIUS_KM`) and more candidates are considered, pulling in riders from neighbouring zones. `GET /api/surge?lat=&lng=` shows the live numbers for riders and ops. Test: `surge` in `test/edge.test.js` (a rider 7 km away gets nothing for one waiting order and an offer once three are waiting).
- **Rate limiting.** 1200 requests/min per verified user. Made-up tokens fall back to the per-IP bucket, so rotating junk tokens doesn't bypass it. Counters live in Redis and are shared by all instances. `/health`, the signed payment webhook and the eval hook are exempt. Over the limit returns `429 RATE_LIMITED`.


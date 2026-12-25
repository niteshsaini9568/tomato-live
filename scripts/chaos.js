// Adversarial load: riders double-tap accept across two instances, accept and reject at once,
// let offers lapse, accept late; customers retry order creation; admin cancels mid-flight.
// Afterwards, checks consistency straight from Postgres and Redis.
//   BASE_URL=http://localhost:3101 BASE_URL_2=http://localhost:3100 node scripts/chaos.js
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import Redis from 'ioredis';
import { actors, adminToken, pay, randomNear, sleep } from './client.js';

const BASES = [process.env.BASE_URL || 'http://localhost:3101', process.env.BASE_URL_2 || process.env.BASE_URL || 'http://localhost:3101'];
const ORDERS = Number(process.env.ORDERS || 300);
const RIDERS = Number(process.env.RIDERS || 60);
const DEADLINE_MS = Number(process.env.DEADLINE_SECONDS || 300) * 1000;
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5433/tomato' });
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6380');

const pick = (a) => a[Math.floor(Math.random() * a.length)];
async function call(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(pick(BASES) + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data; try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

const wins = new Map();        // orderId -> number of 200 accepts (any rider)
const transitions = new Map(); // `${orderId}:${status}` -> number of 200s
const count = (m, k) => m.set(k, (m.get(k) || 0) + 1);
const tally = { lateWins: 0, accepts: 0, accept409: 0, rejects: 0, ignored: 0, late: 0, cancels: 0, statusErrors5xx: 0, other5xx: 0 };
let stop = false;

async function status(token, orderId, s) {
  const r = await call('POST', `/api/orders/${orderId}/status`, { token, body: { status: s } });
  if (r.status === 200) count(transitions, `${orderId}:${s}`);
  if (r.status >= 500) tally.statusErrors5xx++;
  return r;
}

async function rider(r) {
  const carrying = new Set();
  let lastPing = 0;
  const accept = async (f) => {
    const res = await call('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, { token: r.token });
    if (res.status === 200) { count(wins, f.order_id); tally.accepts++; carrying.add(f.order_id); deliver(f.order_id); }
    else if (res.status === 409) tally.accept409++;
    else if (res.status >= 500) tally.other5xx++;
    return res;
  };
  const deliver = async (orderId) => {
    await sleep(Math.random() * 2000);
    await Promise.all([status(r.token, orderId, 'PICKED_UP'), status(r.token, orderId, 'PICKED_UP')]);
    await sleep(Math.random() * 2000);
    await Promise.all([status(r.token, orderId, 'DELIVERED'), status(r.token, orderId, 'DELIVERED')]);
    carrying.delete(orderId);
  };
  const seen = new Set();
  while (!stop) {
    if (Date.now() - lastPing > 5000) {
      lastPing = Date.now();
      await call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: r.location });
    }
    const { data } = await call('GET', `/api/riders/${r.id}/offers`, { token: r.token });
    for (const f of data?.offers || []) {
      if (seen.has(f.offer_id)) continue;
      seen.add(f.offer_id);
      const roll = Math.random();
      if (roll < 0.5) await Promise.all([accept(f), accept(f), accept(f)]);                       // triple tap
      else if (roll < 0.65) { tally.rejects++; await call('POST', `/api/riders/${r.id}/offers/${f.offer_id}/reject`, { token: r.token }); }
      else if (roll < 0.75) await Promise.all([accept(f), call('POST', `/api/riders/${r.id}/offers/${f.offer_id}/reject`, { token: r.token })]);
      else if (roll < 0.85) tally.ignored++;                                                       // let it lapse
      else { tally.late++; setTimeout(async () => { if ((await accept(f)).status === 200) tally.lateWins++; }, 31000 + Math.random() * 3000); } // accept after timeout
    }
    await sleep(300 + Math.random() * 400);
  }
}

const t0 = Date.now();
const near = randomNear();
const world = await actors({ riders: RIDERS, restaurants: 10, customers: 40, rider_capacity: 2 }, near);
const admin = await adminToken();
const riderLoops = world.riders.map(rider);

// orders: each placed by two concurrent identical requests (a retrying client)
const orderIds = [];
await Promise.all(Array.from({ length: ORDERS }, async (_, i) => {
  await sleep(Math.random() * 40000);
  const c = world.customers[i % world.customers.length];
  const rest = world.restaurants[i % world.restaurants.length];
  const key = randomUUID();
  const body = { restaurant_id: rest.id, items: [{ name: 'Thali', price: 150 + (i % 7), quantity: 1 }] };
  const [a, b] = await Promise.all([0, 1].map(() => call('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': key }, body })));
  if (a.data.id !== b.data.id) throw new Error('idempotency broken');
  const o = a.data;
  orderIds.push(o.id);
  await Promise.all([pay(o.id, o.total), pay(o.id, o.total)]);
  await Promise.all([status(rest.token, o.id, 'ACCEPTED'), status(rest.token, o.id, 'ACCEPTED')]);
  await Promise.all([status(rest.token, o.id, 'READY'), status(rest.token, o.id, 'READY')]);
}));

// admin cancels ~8% of orders at random moments, racing riders
const canceller = (async () => {
  while (!stop) {
    await sleep(500);
    if (Math.random() < 0.08 * (ORDERS / 300) * 6) {
      const r = await status(admin, pick(orderIds), 'CANCELLED');
      if (r.status === 200) tally.cancels++;
    }
  }
})();

let open = ORDERS;
while (Date.now() - t0 < DEADLINE_MS) {
  const { rows: [r] } = await db.query(
    "SELECT count(*)::int AS n FROM orders WHERE id = ANY($1) AND status NOT IN ('DELIVERED', 'CANCELLED')", [orderIds]);
  open = r.n;
  console.log(`t=${Math.round((Date.now() - t0) / 1000)}s open=${open}/${ORDERS}`, JSON.stringify(tally));
  if (open === 0) break;
  await sleep(5000);
}
stop = true;
await Promise.all([...riderLoops, canceller]);
await sleep(3000); // let in-flight deliveries settle

// ---- invariants, straight from the stores (whole database, not just this run) ----
const q = async (sql) => (await db.query(sql)).rows[0].n;
const checks = {
  orders_with_two_accepting_riders: q("SELECT count(*)::int n FROM (SELECT order_id FROM offers WHERE status='ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x"),
  assigned_order_without_matching_accept: q("SELECT count(*)::int n FROM orders o WHERE rider_id IS NOT NULL AND (SELECT count(*) FROM offers WHERE order_id=o.id AND status='ACCEPTED' AND rider_id=o.rider_id) <> 1"),
  accept_not_matching_order_rider: q("SELECT count(*)::int n FROM offers f JOIN orders o ON o.id=f.order_id WHERE f.status='ACCEPTED' AND o.rider_id IS DISTINCT FROM f.rider_id"),
  riders_over_capacity: q("SELECT count(*)::int n FROM users WHERE role='rider' AND active_count > capacity"),
  riders_overbooked_with_pending: q("SELECT count(*)::int n FROM users u WHERE role='rider' AND active_count + (SELECT count(*) FROM offers WHERE rider_id=u.id AND status='PENDING') > capacity"),
  rider_load_mismatch: q("SELECT count(*)::int n FROM users u WHERE role='rider' AND active_count <> (SELECT count(*) FROM orders WHERE rider_id=u.id AND status IN ('READY','PICKED_UP'))"),
  pending_offer_on_unavailable_order: q("SELECT count(*)::int n FROM offers f JOIN orders o ON o.id=f.order_id WHERE f.status='PENDING' AND (o.status<>'READY' OR o.rider_id IS NOT NULL)"),
  picked_or_delivered_without_rider: q("SELECT count(*)::int n FROM orders WHERE status IN ('PICKED_UP','DELIVERED') AND rider_id IS NULL"),
  accepted_without_payment: q("SELECT count(*)::int n FROM orders WHERE accepted_at IS NOT NULL AND NOT paid"),
  timestamps_out_of_order: q(`SELECT count(*)::int n FROM orders WHERE accepted_at < paid_at OR ready_at < accepted_at
    OR assigned_at < ready_at OR picked_up_at < assigned_at OR delivered_at < picked_up_at`),
  duplicate_idempotency_orders: q('SELECT count(*)::int n FROM (SELECT customer_id, idempotency_key FROM orders GROUP BY 1, 2 HAVING count(*) > 1) x'),
};
for (const k of Object.keys(checks)) checks[k] = await checks[k];

// Redis: each rider's tracking set equals their active orders in Postgres
const { rows: active } = await db.query(
  "SELECT u.id, coalesce(array_agg(o.id::text) FILTER (WHERE o.id IS NOT NULL), '{}') AS orders FROM users u LEFT JOIN orders o ON o.rider_id=u.id AND o.status IN ('READY','PICKED_UP') WHERE u.id = ANY($1) GROUP BY u.id",
  [world.riders.map((r) => r.id)]);
let redisMismatch = 0;
for (const r of active) {
  const set = (await redis.smembers(`rider:${r.id}:orders`)).sort();
  if (JSON.stringify(set) !== JSON.stringify([...r.orders].sort())) redisMismatch++;
}
checks.redis_tracking_set_mismatch = redisMismatch;
checks.client_saw_two_accept_wins = [...wins.values()].filter((n) => n > 1).length;
checks.client_saw_duplicate_transition = [...transitions.values()].filter((n) => n > 1).length;
checks.server_5xx = tally.statusErrors5xx + tally.other5xx;
checks.accepts_after_timeout_that_succeeded = tally.lateWins;

const { rows: final } = await db.query('SELECT status, count(*)::int n FROM orders WHERE id = ANY($1) GROUP BY status', [orderIds]);
console.log('\n=== chaos result ===');
console.log({ seconds: Math.round((Date.now() - t0) / 1000), still_open: open, final: Object.fromEntries(final.map((r) => [r.status, r.n])), tally });
console.log(checks);
const ok = open === 0 && Object.values(checks).every((v) => v === 0);
console.log(ok ? 'PASS: all invariants hold' : 'FAIL');
await db.end(); redis.disconnect();
process.exit(ok ? 0 : 1);

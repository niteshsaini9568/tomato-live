// Load simulator: N orders and M moving riders, then checks the dispatch invariants.
//   node scripts/simulate.js            (200 orders, 100 riders)
//   ORDERS=300 RIDERS=100 BASE_URL=https://... node scripts/simulate.js
import { actors, adminToken, api, NEAR, readyOrder, setStatus, sleep } from './client.js';

const ORDERS = Number(process.env.ORDERS || 200);
const RIDERS = Number(process.env.RIDERS || 100);
const SPAWN_SECONDS = Number(process.env.SPAWN_SECONDS || 60); // orders arrive spread over this window
const PING_MS = Number(process.env.PING_MS || 5000);           // riders ping every 5s, like the real app
const STEP_KM = Number(process.env.STEP_KM || 0.6);            // distance covered per ping (sped up)
const DEADLINE_MS = Number(process.env.DEADLINE_SECONDS || 240) * 1000;

const assignments = new Map(); // orderId -> Set(riderId) accepted, as seen by riders
let maxLoadSeen = 0;
let stop = false;
const stats = { accepted: 0, lateOrTaken: 0, delivered: 0 };

const km = (a, b) => Math.hypot((a.lat - b.lat) * 111, (a.lng - b.lng) * 111 * Math.cos(a.lat * Math.PI / 180));
function stepToward(pos, target) {
  const d = km(pos, target);
  if (d <= STEP_KM) return { ...target };
  const f = STEP_KM / d;
  return { lat: pos.lat + (target.lat - pos.lat) * f, lng: pos.lng + (target.lng - pos.lng) * f };
}

async function rider(r) {
  let pos = r.location;
  const carrying = new Map(); // orderId -> { stage, pickup, dropoff }
  let lastPing = Date.now() - Math.random() * PING_MS; // stagger pings
  while (!stop) {
    const { data } = await api('GET', `/api/riders/${r.id}/offers`, { token: r.token });
    for (const f of data.offers || []) {
      const res = await api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, { token: r.token });
      if (res.status === 200) {
        stats.accepted++;
        if (!assignments.has(f.order_id)) assignments.set(f.order_id, new Set());
        assignments.get(f.order_id).add(r.id);
        carrying.set(f.order_id, { stage: 'pickup', pickup: f.pickup, dropoff: f.dropoff });
        maxLoadSeen = Math.max(maxLoadSeen, carrying.size);
      } else stats.lateOrTaken++;
    }
    if (Date.now() - lastPing >= PING_MS) {
      lastPing = Date.now();
      const [first] = carrying.values();
      if (first) pos = stepToward(pos, first.stage === 'pickup' ? first.pickup : first.dropoff);
      await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: pos });
      for (const [orderId, job] of carrying) {
        const target = job.stage === 'pickup' ? job.pickup : job.dropoff;
        if (km(pos, target) > 0.05) continue;
        if (job.stage === 'pickup') {
          if ((await setStatus(r.token, orderId, 'PICKED_UP')).status === 200) job.stage = 'dropoff';
        } else if ((await setStatus(r.token, orderId, 'DELIVERED')).status === 200) {
          carrying.delete(orderId);
          stats.delivered++;
        }
      }
    }
    await sleep(1000);
  }
}

const t0 = Date.now();
console.log(`creating ${RIDERS} riders, 20 restaurants, 50 customers near ${NEAR.lat},${NEAR.lng}`);
const world = await actors({ riders: RIDERS, restaurants: 20, customers: 50, rider_capacity: 2 }, NEAR);
const riderLoops = world.riders.map(rider);

console.log(`placing ${ORDERS} orders over ${SPAWN_SECONDS}s`);
const placed = [];
await Promise.all(Array.from({ length: ORDERS }, async (_, i) => {
  await sleep((i / ORDERS) * SPAWN_SECONDS * 1000);
  const c = world.customers[i % world.customers.length];
  const rest = world.restaurants[i % world.restaurants.length];
  placed.push((await readyOrder(c, rest)).id);
}));
console.log(`all ${placed.length} orders READY after ${((Date.now() - t0) / 1000).toFixed(1)}s`);

const progress = setInterval(() => {
  console.log(`t=${((Date.now() - t0) / 1000).toFixed(0)}s assigned=${assignments.size}/${ORDERS} delivered=${stats.delivered}`);
}, 10000);
while (stats.delivered < ORDERS && Date.now() - t0 < DEADLINE_MS) await sleep(1000);
stop = true;
clearInterval(progress);
await Promise.all(riderLoops);

const doubles = [...assignments.values()].filter((s) => s.size > 1).length;
const server = (await api('GET', '/api/admin/stats', { token: await adminToken() })).data;
console.log('\n=== result ===');
console.log({
  seconds: Math.round((Date.now() - t0) / 1000),
  orders: ORDERS,
  assigned: assignments.size,
  delivered: stats.delivered,
  rejected_accepts: stats.lateOrTaken,
  double_assignments_seen_by_riders: doubles,
  max_orders_one_rider_carried: maxLoadSeen,
  server_invariants: server,
});
const ok = doubles === 0 && maxLoadSeen <= 2 && server.orders_with_two_riders === 0 && server.riders_over_capacity === 0;
console.log(ok ? 'PASS: zero double assignment, capacity respected' : 'FAIL');
process.exit(ok ? 0 : 1);

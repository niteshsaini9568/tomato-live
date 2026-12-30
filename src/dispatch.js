// Dispatch runs in a BullMQ worker, never in an HTTP request.
//
// Double-assignment safety does not rely on the queue being single-consumer; it lives in Postgres:
//  * every step locks the order row first (SELECT ... FOR UPDATE), then the rider row: one lock order, no deadlocks
//  * offers_one_pending / offers_one_accepted unique indexes: one live offer and one acceptance per order
//  * orders.rider_id is a single column, set only WHERE rider_id IS NULL inside the locked transaction
//  * users.rider_capacity CHECK: active_count can never exceed capacity, whatever the code does
//  * a rider's pending offers count against capacity, so offers can never overbook them
import { Queue, Worker } from 'bullmq';
import { config } from './config.js';
import { newRedis, pool, redis, tx } from './db.js';
import { AppError } from './errors.js';
import { nearbyRiders, riderOrdersKey } from './location.js';

const connection = newRedis();
const queue = new Queue('dispatch', { connection });

// jobId dedupes: an order waiting in the queue is not queued twice.
export const enqueueDispatch = (orderId) =>
  queue.add('dispatch', { orderId }, { jobId: `d-${orderId}`, removeOnComplete: true, removeOnFail: 100 });

// Distance in km from ($1, $2) to a lat/lng column pair; equirectangular is exact enough at city scale.
const km = (lat, lng) => `111.32 * sqrt(power(${lat} - $1, 2) + power((${lng} - $2) * cos(radians($1)), 2))`;

// Surge = unassigned READY orders near a point outnumber riders there who have room.
// Known limit: demand is a scan of the orders_unassigned partial index; geo-index it if one city's backlog gets large.
export async function surgeAt(lat, lng) {
  const radius = config.dispatchRadiusKm;
  const riders = await nearbyRiders(lat, lng, radius, 500);
  const [{ rows: [d] }, { rows: [s] }] = await Promise.all([
    pool.query(`SELECT count(*)::int AS n FROM orders WHERE status = 'READY' AND rider_id IS NULL AND ${km('pickup_lat', 'pickup_lng')} <= $3`, [lat, lng, radius]),
    pool.query(
      `SELECT count(*)::int AS n FROM users u WHERE id = ANY($1::uuid[])
       AND active_count + (SELECT count(*) FROM offers WHERE rider_id = u.id AND status = 'PENDING') < capacity`,
      [riders.map((r) => r.id)],
    ),
  ]);
  const ratio = Math.round((d.n / Math.max(1, s.n)) * 100) / 100;
  const surging = d.n >= 2 && ratio >= config.surgeRatio;
  return { demand: d.n, free_riders: s.n, ratio, surging, radius_km: surging ? config.surgeRadiusKm : radius };
}

// Offer a READY order to the nearest rider who has room. Returns the offer, or null.
export async function dispatchOrder(orderId) {
  const { rows: [o] } = await pool.query(
    'SELECT status, rider_id, restaurant_id, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders WHERE id = $1',
    [orderId],
  );
  if (!o || o.status !== 'READY' || o.rider_id) return null;

  // Surge-aware: when local demand outruns free riders, search a wider radius to pull in riders from next door.
  const surge = await surgeAt(o.pickup_lat, o.pickup_lng);
  const candidates = await nearbyRiders(o.pickup_lat, o.pickup_lng, surge.radius_km, surge.surging ? 50 : 25);
  if (!candidates.length) return null; // the sweeper retries every second

  // Batching: a rider already holding an order from this restaurant going the same way
  // (drop-offs within batchDropKm) goes first, if they have room: two orders, one route.
  const { rows: batch } = await pool.query(
    `SELECT DISTINCT rider_id FROM orders WHERE restaurant_id = $3 AND status = 'READY' AND rider_id IS NOT NULL
     AND ${km('drop_lat', 'drop_lng')} <= $4`,
    [o.drop_lat, o.drop_lng, o.restaurant_id, config.batchDropKm],
  );
  const sameRoute = new Set(batch.map((r) => r.rider_id));
  candidates.sort((a, b) => (sameRoute.has(b.id) - sameRoute.has(a.id)) || a.km - b.km);

  return tx(async (c) => {
    const { rows: [locked] } = await c.query('SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (locked.status !== 'READY' || locked.rider_id) return null;
    const { rowCount: pending } = await c.query("SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
    if (pending) return null;
    // riders who let this order lapse recently are skipped, so it moves to the next rider
    const { rows: recent } = await c.query(
      "SELECT rider_id FROM offers WHERE order_id = $1 AND created_at > now() - interval '2 minutes'",
      [orderId],
    );
    const skip = new Set(recent.map((r) => r.rider_id));

    for (const { id } of candidates) {
      if (skip.has(id)) continue;
      // SKIP LOCKED: a rider being offered something else right now is passed over, not waited on
      const { rows: [r] } = await c.query(
        `SELECT capacity, active_count,
                (SELECT count(*) FROM offers WHERE rider_id = u.id AND status = 'PENDING')::int AS pending
         FROM users u WHERE id = $1 AND role = 'rider' FOR UPDATE SKIP LOCKED`,
        [id],
      );
      if (!r || r.active_count + r.pending >= r.capacity) continue;
      const { rows: [offer] } = await c.query(
        `INSERT INTO offers (order_id, rider_id, expires_at)
         VALUES ($1, $2, now() + make_interval(secs => $3)) RETURNING *`,
        [orderId, id, config.offerTtlSec],
      );
      return offer;
    }
    return null;
  });
}

export async function acceptOffer(riderId, offerId) {
  const result = await tx(async (c) => {
    const { rows: [peek] } = await c.query('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
    if (!peek) throw new AppError(404, 'OFFER_NOT_FOUND', 'No such offer for this rider');

    const { rows: [order] } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [peek.order_id]);
    const { rows: [offer] } = await c.query('SELECT *, expires_at <= now() AS expired FROM offers WHERE id = $1 FOR UPDATE', [offerId]);

    if (offer.status === 'PENDING' && offer.expired) {
      // accepted after the timeout: the offer is dead even if the sweeper has not reached it yet
      await c.query("UPDATE offers SET status = 'EXPIRED' WHERE id = $1", [offerId]);
      return { error: new AppError(409, 'OFFER_EXPIRED', 'The offer expired; the order has moved to another rider'), redispatch: order.id };
    }
    if (offer.status !== 'PENDING') {
      return { error: new AppError(409, `OFFER_${offer.status}`, `Offer is ${offer.status.toLowerCase()}`) };
    }
    if (order.status !== 'READY' || order.rider_id) {
      await c.query("UPDATE offers SET status = 'CANCELLED' WHERE id = $1", [offerId]);
      return { error: new AppError(409, 'ORDER_UNAVAILABLE', 'Order is no longer available') };
    }
    const { rowCount: room } = await c.query(
      'UPDATE users SET active_count = active_count + 1 WHERE id = $1 AND active_count < capacity',
      [riderId],
    );
    if (!room) throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider cannot carry more orders');
    const { rows: [assigned] } = await c.query(
      'UPDATE orders SET rider_id = $2, assigned_at = now() WHERE id = $1 AND rider_id IS NULL RETURNING *',
      [order.id, riderId],
    );
    await c.query("UPDATE offers SET status = 'ACCEPTED' WHERE id = $1", [offerId]);
    return { order: assigned };
  });

  if (result.redispatch) await enqueueDispatch(result.redispatch);
  if (result.error) throw result.error;
  await redis.sadd(riderOrdersKey(riderId), result.order.id);
  await redis.publish(`order:${result.order.id}`, JSON.stringify({ type: 'assigned', rider_id: riderId, at: new Date().toISOString() }));
  return result.order;
}

export async function rejectOffer(riderId, offerId) {
  const { rows: [offer] } = await pool.query(
    "UPDATE offers SET status = 'REJECTED' WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' RETURNING order_id",
    [offerId, riderId],
  );
  if (!offer) throw new AppError(404, 'OFFER_NOT_FOUND', 'No pending offer with that id for this rider');
  await enqueueDispatch(offer.order_id);
}

// Expire overdue offers and re-queue any READY order nobody is working on.
// Idempotent, so every instance can run it.
async function sweep() {
  await pool.query(
    "UPDATE offers SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at <= now()",
  );
  const { rows } = await pool.query(
    `SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM offers WHERE order_id = o.id AND status = 'PENDING')
     LIMIT 1000`,
  );
  await Promise.all(rows.map((r) => enqueueDispatch(r.id)));
}

export function startDispatchWorker(log) {
  const worker = new Worker('dispatch', (job) => dispatchOrder(job.data.orderId), {
    connection: newRedis(),
    concurrency: 20, // parallel dispatch is safe: see the header comment
  });
  worker.on('failed', (job, err) => log.error({ err, orderId: job?.data?.orderId }, 'dispatch failed'));
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await sweep(); } catch (err) { log.error(err, 'dispatch sweep failed'); } finally { running = false; }
  }, 1000);
  return async () => { clearInterval(timer); await worker.close(); };
}

export const closeQueue = () => queue.close();

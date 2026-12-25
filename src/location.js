// Rider locations live only in Redis: a ping is a handful of O(log n) in-memory writes,
// never a Postgres row. Online riders = members of the GEO set; silence > 60s removes them.
import { config } from './config.js';
import { redis } from './db.js';

const GEO = 'riders:geo';   // GEO set of online riders
const SEEN = 'riders:seen'; // ZSET rider -> last ping (ms)
export const riderOrdersKey = (id) => `rider:${id}:orders`; // orders a rider is carrying
const locKey = (id) => `rider:${id}:loc`;

export async function recordPing(riderId, lat, lng) {
  const at = Date.now();
  const loc = JSON.stringify({ lat, lng, at });
  const res = await redis.multi()
    .geoadd(GEO, lng, lat, riderId)
    .zadd(SEEN, at, riderId)
    .set(locKey(riderId), loc, 'EX', 3600)
    .smembers(riderOrdersKey(riderId))
    .exec();
  const orderIds = res[3][1];
  // fan out to everyone tracking an order this rider carries
  if (orderIds.length) {
    const p = redis.pipeline();
    for (const id of orderIds) p.publish(`order:${id}`, JSON.stringify({ type: 'location', rider_id: riderId, lat, lng, at }));
    await p.exec();
  }
}

export async function getRiderLocation(riderId) {
  const raw = await redis.get(locKey(riderId));
  if (!raw) return null;
  const loc = JSON.parse(raw);
  return { ...loc, online: Date.now() - loc.at < config.riderOfflineSec * 1000 };
}

// Nearest online riders, closest first: [{ id, km }]
export async function nearbyRiders(lat, lng, radiusKm, count = 25) {
  const hits = await redis.call('GEOSEARCH', GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', count, 'WITHDIST');
  if (!hits.length) return [];
  const seen = await redis.zmscore(SEEN, ...hits.map((h) => h[0]));
  const cutoff = Date.now() - config.riderOfflineSec * 1000;
  return hits
    .map(([id, km], i) => ({ id, km: Number(km), seen: Number(seen[i]) }))
    .filter((r) => r.seen > cutoff); // the sweeper may lag by a few seconds
}

// Atomically drop riders whose last ping is older than the offline window.
const SWEEP = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1])
for _, id in ipairs(ids) do
  redis.call('ZREM', KEYS[1], id)
  redis.call('ZREM', KEYS[2], id)
end
return #ids`;
export const sweepOffline = () => redis.eval(SWEEP, 2, GEO, SEEN, Date.now() - config.riderOfflineSec * 1000);

export function haversineKm(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

// Seconds until delivery for an assigned order, given the rider's position.
export function etaSeconds(order, loc) {
  if (!loc || !order.rider_id || !['READY', 'PICKED_UP'].includes(order.status)) return null;
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const km = order.status === 'PICKED_UP'
    ? haversineKm(loc, drop)
    : haversineKm(loc, pickup) + haversineKm(pickup, drop);
  const handoff = order.status === 'READY' ? 120 : 60; // pickup + doorstep minutes
  return Math.round((km * config.roadFactor / config.riderSpeedKmh) * 3600) + handoff;
}

import { auth, signToken } from './auth.js';
import { config } from './config.js';
import { pool } from './db.js';
import { AppError } from './errors.js';
import { recordPing } from './location.js';

// Random point within ~1.5 km of `near`.
const jitter = (near) => ({
  lat: near.lat + (Math.random() - 0.5) * 0.027,
  lng: near.lng + (Math.random() - 0.5) * 0.027,
});

async function createUsers(role, n, near, capacity = 0) {
  if (!n) return [];
  const pts = Array.from({ length: n }, () => jitter(near));
  const { rows } = await pool.query(
    `INSERT INTO users (role, name, lat, lng, capacity)
     SELECT $1, $1 || '-' || substr(md5(random()::text), 1, 6), lat, lng, $4
     FROM unnest($2::float8[], $3::float8[]) AS p(lat, lng)
     RETURNING id, role, capacity, lat, lng`,
    [role, pts.map((p) => p.lat), pts.map((p) => p.lng), capacity],
  );
  return rows;
}

export async function evalRoutes(app) {
  const count = { type: 'integer', minimum: 0, maximum: 1000 };
  app.post('/api/eval/actors', {
    config: { rateLimit: false },
    schema: {
      tags: ['eval'],
      summary: 'Test hook (EVAL_ENABLED=true): create riders, restaurants and customers near a point',
      body: {
        type: 'object',
        required: ['near'],
        properties: {
          riders: count,
          restaurants: count,
          customers: count,
          rider_capacity: { type: 'integer', minimum: 1, maximum: 10 },
          near: {
            type: 'object',
            required: ['lat', 'lng'],
            properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } },
          },
        },
      },
    },
  }, async (req, reply) => {
    if (!config.evalEnabled) throw new AppError(404, 'NOT_FOUND', 'Eval hooks are disabled');
    const { riders = 0, restaurants = 0, customers = 0, rider_capacity: cap = 2, near } = req.body;
    const [rs, rest, cust] = await Promise.all([
      createUsers('rider', riders, near, cap),
      createUsers('restaurant', restaurants, near),
      createUsers('customer', customers, near),
    ]);
    // riders start online at their spawn point; they go offline after 60s without pings
    await Promise.all(rs.map((r) => recordPing(r.id, r.lat, r.lng)));
    reply.code(201);
    return {
      riders: rs.map((u) => ({ id: u.id, token: signToken(u), capacity: u.capacity, location: { lat: u.lat, lng: u.lng } })),
      restaurants: rest.map((u) => ({ id: u.id, token: signToken(u), location: { lat: u.lat, lng: u.lng } })),
      customers: cust.map((u) => ({ id: u.id, token: signToken(u), location: { lat: u.lat, lng: u.lng } })),
    };
  });

  // Invariants the dispatcher must hold; the simulator and race tests assert all zeros.
  app.get('/api/admin/stats', {
    preHandler: auth('admin'),
    schema: { tags: ['ops'], summary: 'Order counts and dispatch invariants', security: [{ bearer: [] }] },
  }, async () => {
    const { rows: [s] } = await pool.query(`
      SELECT
        (SELECT json_object_agg(status, n) FROM (SELECT status, count(*)::int n FROM orders GROUP BY status) x) AS orders_by_status,
        (SELECT count(*)::int FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x) AS orders_with_two_riders,
        (SELECT count(*)::int FROM users WHERE role = 'rider' AND active_count > capacity) AS riders_over_capacity,
        (SELECT count(*)::int FROM users u WHERE role = 'rider' AND active_count <>
           (SELECT count(*) FROM orders WHERE rider_id = u.id AND status IN ('READY', 'PICKED_UP'))) AS riders_with_load_mismatch`);
    return s;
  });
}

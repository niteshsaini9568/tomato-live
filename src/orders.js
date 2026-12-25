import { createHash } from 'node:crypto';
import { auth } from './auth.js';
import { pool, redis, tx } from './db.js';
import { enqueueDispatch } from './dispatch.js';
import { AppError } from './errors.js';
import { etaSeconds, getRiderLocation, riderOrdersKey } from './location.js';

// from -> to -> roles allowed to make that move. Anything not listed is illegal.
export const TRANSITIONS = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
};
const STAMP = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at' };

export const publishOrder = (id, event) => redis.publish(`order:${id}`, JSON.stringify(event));

export function toOrderJson(o, extra = {}) {
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    currency: 'INR',
    paid: o.paid,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.drop_lat, lng: o.drop_lng },
    cancel_reason: o.cancel_reason,
    created_at: o.created_at,
    paid_at: o.paid_at,
    accepted_at: o.accepted_at,
    ready_at: o.ready_at,
    assigned_at: o.assigned_at,
    picked_up_at: o.picked_up_at,
    delivered_at: o.delivered_at,
    cancelled_at: o.cancelled_at,
    ...extra,
  };
}

export function canView(user, o) {
  return user.role === 'admin'
    || (user.role === 'customer' && o.customer_id === user.id)
    || (user.role === 'restaurant' && o.restaurant_id === user.id)
    || (user.role === 'rider' && o.rider_id === user.id);
}

export async function loadOrderFor(user, id) {
  const { rows: [o] } = await pool.query('SELECT * FROM orders WHERE id = $1', [id]);
  if (!o) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  if (!canView(user, o)) {
    // a rider holding a live offer may look at the order before accepting
    const { rowCount } = user.role === 'rider'
      ? await pool.query("SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING'", [id, user.id])
      : { rowCount: 0 };
    if (!rowCount) throw new AppError(403, 'FORBIDDEN', 'Not your order');
  }
  return o;
}

// Order JSON plus live rider position and ETA, when a rider is on it.
export async function orderView(o) {
  const loc = o.rider_id ? await getRiderLocation(o.rider_id) : null;
  return toOrderJson(o, {
    rider_location: loc,
    eta_seconds: etaSeconds(o, loc),
  });
}

export async function transition(user, orderId, to, reason) {
  const { order, from } = await tx(async (c) => {
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!o) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (!canView(user, o)) throw new AppError(403, 'FORBIDDEN', 'Not your order');
    const allowed = TRANSITIONS[o.status]?.[to];
    if (!allowed) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot move an order from ${o.status} to ${to}`, {
        from: o.status, to, allowed: Object.keys(TRANSITIONS[o.status] || {}),
      });
    }
    if (!allowed.includes(user.role)) throw new AppError(403, 'FORBIDDEN', `A ${user.role} cannot move an order to ${to}`);
    if (to === 'ACCEPTED' && !o.paid) throw new AppError(409, 'PAYMENT_REQUIRED', 'Order is not paid yet');
    if (to === 'PICKED_UP' && !o.rider_id) throw new AppError(409, 'NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');

    const { rows: [updated] } = await c.query(
      `UPDATE orders SET status = $2, ${STAMP[to]} = now(), cancel_reason = COALESCE($3, cancel_reason)
       WHERE id = $1 RETURNING *`,
      [orderId, to, to === 'CANCELLED' ? reason || `cancelled by ${user.role}` : null],
    );
    if ((to === 'DELIVERED' || to === 'CANCELLED') && o.rider_id) {
      await c.query('UPDATE users SET active_count = active_count - 1 WHERE id = $1', [o.rider_id]);
    }
    if (to === 'CANCELLED') {
      await c.query("UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
    }
    return { order: updated, from: o.status };
  });

  // side effects only after commit
  if (to === 'READY') await enqueueDispatch(orderId);
  if (order.rider_id && (to === 'DELIVERED' || to === 'CANCELLED')) await redis.srem(riderOrdersKey(order.rider_id), orderId);
  await publishOrder(orderId, { type: 'status', status: to, from, at: new Date().toISOString() });
  return order;
}

const point = {
  type: 'object',
  required: ['lat', 'lng'],
  properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } },
};
const idParams = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } };

export async function orderRoutes(app) {
  app.post('/api/orders', {
    preHandler: auth('customer'),
    schema: {
      tags: ['orders'],
      summary: 'Place an order (idempotent per Idempotency-Key)',
      security: [{ bearer: [] }],
      headers: {
        type: 'object',
        required: ['idempotency-key'],
        properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 255 } },
      },
      body: {
        type: 'object',
        required: ['restaurant_id'],
        properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: {
            type: 'array',
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', maxLength: 200 },
                price: { type: 'number', minimum: 0 },
                quantity: { type: 'integer', minimum: 1, maximum: 100 },
                qty: { type: 'integer', minimum: 1, maximum: 100 },
              },
            },
          },
          total: { type: 'number', minimum: 0, description: 'Used only when items carry no prices' },
          dropoff: point,
          delivery_location: point,
        },
      },
    },
  }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    const hash = createHash('sha256').update(JSON.stringify(req.body)).digest('hex');
    const replay = async () => {
      const { rows: [o] } = await pool.query('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [req.user.id, key]);
      if (!o) return null;
      if (o.request_hash !== hash) {
        throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different body');
      }
      reply.header('Idempotent-Replayed', 'true');
      return toOrderJson(o);
    };

    const existing = await replay();
    if (existing) return existing;

    const { restaurant_id: restaurantId, items = [] } = req.body;
    const lines = items.map((i) => ({ name: i.name ?? 'item', price: i.price ?? 0, quantity: i.quantity ?? i.qty ?? 1 }));
    const itemsTotal = Math.round(lines.reduce((s, i) => s + i.price * i.quantity, 0) * 100) / 100;
    const total = itemsTotal > 0 ? itemsTotal : req.body.total;
    if (total === undefined) throw new AppError(400, 'VALIDATION_ERROR', 'Give items with prices, or a total');

    const [{ rows: [restaurant] }, { rows: [customer] }] = await Promise.all([
      pool.query("SELECT lat, lng FROM users WHERE id = $1 AND role = 'restaurant'", [restaurantId]),
      pool.query('SELECT lat, lng FROM users WHERE id = $1', [req.user.id]),
    ]);
    if (!restaurant) throw new AppError(422, 'RESTAURANT_NOT_FOUND', 'No such restaurant');
    const drop = req.body.dropoff || req.body.delivery_location || (customer?.lat != null ? customer : null);
    if (!drop) throw new AppError(400, 'VALIDATION_ERROR', 'Give a dropoff {lat, lng}');

    const { rows: [created] } = await pool.query(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, pickup_lat, pickup_lng, drop_lat, drop_lng, idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [req.user.id, restaurantId, JSON.stringify(lines), total, restaurant.lat, restaurant.lng, drop.lat, drop.lng, key, hash],
    );
    if (!created) return replay(); // lost a race with the same key: return the winner
    reply.code(201);
    return toOrderJson(created);
  });

  app.get('/api/orders/:id', {
    preHandler: auth(),
    schema: { tags: ['orders'], summary: 'Get an order with live rider position and ETA', security: [{ bearer: [] }], params: idParams },
  }, async (req) => orderView(await loadOrderFor(req.user, req.params.id)));

  app.post('/api/orders/:id/status', {
    preHandler: auth(),
    schema: {
      tags: ['orders'],
      summary: 'Move an order through PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED (or CANCELLED)',
      security: [{ bearer: [] }],
      params: idParams,
      body: {
        type: 'object',
        required: ['status'],
        properties: {
          status: { enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          reason: { type: 'string', maxLength: 500 },
        },
      },
    },
  }, async (req) => toOrderJson(await transition(req.user, req.params.id, req.body.status, req.body.reason)));
}

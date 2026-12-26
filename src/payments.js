import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { tx } from './db.js';
import { AppError } from './errors.js';
import { publishOrder } from './orders.js';

// X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
export function verifySignature(header, rawBody, now = Date.now() / 1000) {
  const parts = Object.fromEntries(String(header || '').split(',').map((kv) => kv.trim().split('=')));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !/^[0-9a-f]{64}$/i.test(parts.v1 || '')) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature');
  }
  // a captured request replayed later fails here, even with its valid signature
  if (Math.abs(now - t) > config.webhookToleranceSec) {
    throw new AppError(401, 'STALE_SIGNATURE', 'Signature timestamp is outside the 5 minute window');
  }
  const expected = createHmac('sha256', config.webhookSecret).update(`${t}.${rawBody}`).digest();
  if (!timingSafeEqual(expected, Buffer.from(parts.v1, 'hex'))) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Signature does not match');
  }
}

export async function paymentRoutes(app) {
  app.post('/api/payments/webhook', {
    config: { rateLimit: false }, // signed provider traffic from one IP; the signature is the gate
    // signature first: an unsigned body is rejected before we look at its shape
    preValidation: async (req) => verifySignature(req.headers['x-signature'], req.rawBody ?? ''),
    schema: {
      tags: ['payments'],
      summary: 'Mock payment provider webhook (HMAC signed, replay protected, idempotent)',
      headers: { type: 'object', required: ['x-signature'], properties: { 'x-signature': { type: 'string' } } },
      body: {
        type: 'object',
        required: ['id', 'type', 'data'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 200 },
          type: { type: 'string' },
          data: {
            type: 'object',
            required: ['order_id'],
            properties: { order_id: { type: 'string', format: 'uuid' }, amount: { type: 'number' } },
          },
        },
      },
    },
  }, async (req) => {
    const { id, type, data } = req.body;
    const paidOrder = await tx(async (c) => {
      const { rows: [order] } = await c.query('SELECT id, total, paid, status FROM orders WHERE id = $1 FOR UPDATE', [data.order_id]);
      if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      // amount may come in rupees (= total) or minor units (paise, = total * 100)
      const matches = (a) => Math.abs(a - order.total) < 0.005 || Math.abs(a - Math.round(order.total * 100)) < 0.5;
      if (type === 'payment.succeeded' && (typeof data.amount !== 'number' || !matches(data.amount))) {
        throw new AppError(422, 'AMOUNT_MISMATCH', `Amount ${data.amount} does not match order total ${order.total}`);
      }
      const { rowCount } = await c.query(
        'INSERT INTO payment_events (id, order_id, type, amount) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
        [id, order.id, type, data.amount ?? null],
      );
      if (!rowCount) throw new AppError(409, 'DUPLICATE_EVENT', 'Event already processed');
      if (type !== 'payment.succeeded' || order.paid) return null;
      await c.query('UPDATE orders SET paid = true, paid_at = now() WHERE id = $1', [order.id]);
      return order.id;
    });
    if (paidOrder) await publishOrder(paidOrder, { type: 'paid', at: new Date().toISOString() });
    return { received: true, processed: Boolean(paidOrder) };
  });
}

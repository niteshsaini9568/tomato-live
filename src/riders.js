import { assertSelf, auth } from './auth.js';
import { pool } from './db.js';
import { acceptOffer, rejectOffer, surgeAt } from './dispatch.js';
import { AppError } from './errors.js';
import { getRiderLocation, recordPing } from './location.js';
import { toOrderJson } from './orders.js';

const params = {
  type: 'object',
  properties: { id: { type: 'string', format: 'uuid' }, offerId: { type: 'string', format: 'uuid' } },
};
const riderOnly = { preHandler: auth('rider', 'admin') };

export async function riderRoutes(app) {
  app.get('/api/surge', {
    preHandler: auth('rider', 'admin', 'restaurant'),
    schema: {
      tags: ['riders'],
      summary: 'Surge at a point: unassigned READY orders vs riders with room, and the dispatch radius in force',
      security: [{ bearer: [] }],
      querystring: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } },
      },
    },
  }, (req) => surgeAt(req.query.lat, req.query.lng));

  app.post('/api/riders/:id/location', {
    ...riderOnly,
    schema: {
      tags: ['riders'],
      summary: 'Location ping (every ~5s). Riders silent for 60s go offline.',
      security: [{ bearer: [] }],
      params,
      body: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } },
      },
    },
  }, async (req, reply) => {
    assertSelf(req, req.params.id);
    await recordPing(req.params.id, req.body.lat, req.body.lng);
    reply.code(202);
    return { ok: true };
  });

  app.get('/api/riders/:id', {
    ...riderOnly,
    schema: { tags: ['riders'], summary: 'Rider state: online, location, load', security: [{ bearer: [] }], params },
  }, async (req) => {
    assertSelf(req, req.params.id);
    const { rows: [r] } = await pool.query("SELECT id, name, capacity, active_count FROM users WHERE id = $1 AND role = 'rider'", [req.params.id]);
    if (!r) throw new AppError(404, 'RIDER_NOT_FOUND', 'No such rider');
    const location = await getRiderLocation(r.id);
    return { ...r, online: Boolean(location?.online), location };
  });

  app.get('/api/riders/:id/offers', {
    ...riderOnly,
    schema: { tags: ['riders'], summary: 'Live offers for this rider', security: [{ bearer: [] }], params },
  }, async (req) => {
    assertSelf(req, req.params.id);
    const { rows } = await pool.query(
      `SELECT f.id AS offer_id, f.order_id, f.expires_at, o.total,
              o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng
       FROM offers f JOIN orders o ON o.id = f.order_id
       WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
       ORDER BY f.created_at`,
      [req.params.id],
    );
    return {
      offers: rows.map((r) => ({
        offer_id: r.offer_id,
        order_id: r.order_id,
        expires_at: r.expires_at,
        total: r.total,
        pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
        dropoff: { lat: r.drop_lat, lng: r.drop_lng },
      })),
    };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    ...riderOnly,
    schema: { tags: ['riders'], summary: 'Accept an offer within 30s. 409 if expired or taken.', security: [{ bearer: [] }], params },
  }, async (req) => {
    assertSelf(req, req.params.id);
    const order = await acceptOffer(req.params.id, req.params.offerId);
    return { offer_id: req.params.offerId, status: 'ACCEPTED', order: toOrderJson(order) };
  });

  app.post('/api/riders/:id/offers/:offerId/reject', {
    ...riderOnly,
    schema: { tags: ['riders'], summary: 'Decline an offer; it moves to the next rider', security: [{ bearer: [] }], params },
  }, async (req) => {
    assertSelf(req, req.params.id);
    await rejectOffer(req.params.id, req.params.offerId);
    return { offer_id: req.params.offerId, status: 'REJECTED' };
  });
}

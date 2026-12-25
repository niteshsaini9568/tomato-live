// Live tracking over SSE. Rider pings and status changes are published on Redis
// channel order:<id>; one pattern subscription per process fans them out to local streams,
// so any instance can serve any subscriber.
import { auth } from './auth.js';
import { newRedis, pool } from './db.js';
import { etaSeconds } from './location.js';
import { loadOrderFor, orderView } from './orders.js';

const listeners = new Map(); // orderId -> Set<fn>
let sub;

function listen(orderId, fn) {
  if (!sub) {
    sub = newRedis();
    sub.psubscribe('order:*');
    sub.on('pmessage', (_p, channel, msg) => {
      const set = listeners.get(channel.slice(6));
      if (set) for (const f of set) f(JSON.parse(msg));
    });
  }
  if (!listeners.has(orderId)) listeners.set(orderId, new Set());
  listeners.get(orderId).add(fn);
  return () => {
    const set = listeners.get(orderId);
    set.delete(fn);
    if (!set.size) listeners.delete(orderId);
  };
}

export async function trackingRoutes(app) {
  app.get('/api/orders/:id/track', {
    preHandler: auth(),
    schema: {
      tags: ['orders'],
      summary: 'SSE stream: snapshot, status, assigned and location (with eta_seconds) events. EventSource may pass ?token=',
      security: [{ bearer: [] }],
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      querystring: { type: 'object', properties: { token: { type: 'string' } } },
    },
  }, async (req, reply) => {
    let order = await loadOrderFor(req.user, req.params.id);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const done = (s) => s === 'DELIVERED' || s === 'CANCELLED';

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unlisten();
      res.end();
    };

    // one promise chain: the snapshot goes first and a slow DB refresh cannot reorder events
    let chain = orderView(order).then((view) => {
      send('snapshot', view);
      if (done(order.status)) close();
    });
    const unlisten = listen(order.id, (ev) => {
      chain = chain.then(async () => {
        if (closed) return;
        if (ev.type === 'location') {
          send('location', { lat: ev.lat, lng: ev.lng, at: ev.at, status: order.status, eta_seconds: etaSeconds(order, ev) });
          return;
        }
        order = (await pool.query('SELECT * FROM orders WHERE id = $1', [order.id])).rows[0];
        send(ev.type, { ...ev, order: await orderView(order) });
        if (done(order.status)) close();
      }).catch((err) => req.log.error(err));
    });
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
    req.raw.on('close', close);
  });
}

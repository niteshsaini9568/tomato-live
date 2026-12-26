// Rigorous API tests: full transition matrix, ownership, webhook races, input abuse, tokens,
// rate limiting and cross-instance tracking. Needs a running server (BASE_URL); BASE_URL_2
// (a second instance on the same DB/Redis) enables the cross-instance test.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { after, describe, test } from 'node:test';
import jwt from 'jsonwebtoken';
import { actors, adminToken, api, BASE, pay, placeOrder, readyOrder, setStatus, sign, sleep, waitFor } from '../scripts/client.js';

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';

// Polls every rider's offers (gently, to stay under the rate limit) and hands offers to whoever waits on an order.
function offerBroker(riders) {
  const waiters = new Map();
  let stopped = false;
  (async () => {
    while (!stopped) {
      await Promise.all(riders.map(async (r) => {
        const { data } = await api('GET', `/api/riders/${r.id}/offers`, { token: r.token });
        for (const f of data.offers || []) {
          const w = waiters.get(f.order_id);
          if (w) { waiters.delete(f.order_id); w({ rider: r, offer: f }); }
        }
      }));
      await sleep(400);
    }
  })();
  return {
    waitOffer: (orderId) => new Promise((res, rej) => {
      waiters.set(orderId, res);
      setTimeout(() => rej(new Error(`no offer for ${orderId}`)), 20000);
    }),
    stop: () => { stopped = true; },
  };
}

// Oracle written from the brief, independent of src/orders.js.
const LEGAL = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};
function expected(state, to, role, riderAssigned) {
  if (role === 'rider' && !riderAssigned) return 403; // not their order
  const allowed = LEGAL[state][to];
  if (!allowed) return 409;
  return allowed.includes(role) ? 200 : 403;
}

describe('state machine: every (state, target, role) combination', () => {
  test('matrix of 120 cells matches the brief', { timeout: 240000 }, async () => {
    const w = await actors({ customers: 1, restaurants: 1, riders: 12, rider_capacity: 10 });
    const [c] = w.customers; const [rest] = w.restaurants;
    const admin = { token: await adminToken() };
    const broker = offerBroker(w.riders);

    async function orderIn(state) {
      const { data: o } = await placeOrder(c, rest);
      await pay(o.id, o.total); // unpaid PLACED -> ACCEPTED is covered in api.test.js
      if (state === 'PLACED') return { o };
      if (state === 'CANCELLED') { await setStatus(c.token, o.id, 'CANCELLED'); return { o }; }
      await setStatus(rest.token, o.id, 'ACCEPTED');
      if (state === 'ACCEPTED') return { o };
      const offered = broker.waitOffer(o.id);
      await setStatus(rest.token, o.id, 'READY');
      const { rider, offer } = await offered;
      assert.equal((await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token })).status, 200);
      if (state === 'READY') return { o, rider };
      await setStatus(rider.token, o.id, 'PICKED_UP');
      if (state === 'PICKED_UP') return { o, rider };
      await setStatus(rider.token, o.id, 'DELIVERED');
      return { o, rider };
    }

    const mismatches = [];
    let cells = 0;
    for (const state of Object.keys(LEGAL)) {
      await Promise.all(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].flatMap((to) =>
        ['customer', 'restaurant', 'rider', 'admin'].map(async (role) => {
          const { o, rider } = await orderIn(state);
          const token = { customer: c.token, restaurant: rest.token, admin: admin.token, rider: (rider || w.riders[0]).token }[role];
          const res = await setStatus(token, o.id, to);
          const want = expected(state, to, role, Boolean(rider));
          cells++;
          if (res.status !== want) mismatches.push(`${state} -> ${to} as ${role}: got ${res.status} want ${want} ${JSON.stringify(res.data.error || {})}`);
          if (res.status === 200) {
            const after = (await api('GET', `/api/orders/${o.id}`, { token: admin.token })).data;
            if (after.status !== to) mismatches.push(`${state} -> ${to}: stored status ${after.status}`);
          } else {
            assert.ok(res.data.error?.code, 'error format');
            const after = (await api('GET', `/api/orders/${o.id}`, { token: admin.token })).data;
            if (after.status !== state) mismatches.push(`${state} -> ${to} rejected but status changed to ${after.status}`);
          }
        })));
    }
    broker.stop();
    assert.equal(cells, 120);
    assert.deepEqual(mismatches, []);
  });

  test('two concurrent identical transitions: exactly one wins', async () => {
    const { customers: [c], restaurants: [rest] } = await actors({ customers: 1, restaurants: 1 });
    const { data: o } = await placeOrder(c, rest);
    await pay(o.id, o.total);
    const res = await Promise.all(Array.from({ length: 10 }, () => setStatus(rest.token, o.id, 'ACCEPTED')));
    assert.equal(res.filter((r) => r.status === 200).length, 1);
    assert.ok(res.filter((r) => r.status !== 200).every((r) => r.data.error.code === 'ILLEGAL_TRANSITION'));
  });

  test('cancel races accept: never both', async () => {
    const { customers: [c], restaurants: [rest] } = await actors({ customers: 1, restaurants: 1 });
    for (let i = 0; i < 10; i++) {
      const { data: o } = await placeOrder(c, rest);
      await pay(o.id, o.total);
      const [acc, can] = await Promise.all([setStatus(rest.token, o.id, 'ACCEPTED'), setStatus(c.token, o.id, 'CANCELLED')]);
      assert.equal([acc.status, can.status].filter((s) => s === 200).length, 1, `round ${i}: ${acc.status}/${can.status}`);
    }
  });
});

describe('ownership', () => {
  test('nobody can act on what is not theirs', async () => {
    const w = await actors({ customers: 2, restaurants: 2, riders: 2 });
    const [c1, c2] = w.customers; const [r1, r2] = w.restaurants; const [d1, d2] = w.riders;
    const { data: o } = await placeOrder(c1, r1);
    await pay(o.id, o.total);

    assert.equal((await setStatus(r2.token, o.id, 'ACCEPTED')).status, 403, 'other restaurant');
    assert.equal((await api('GET', `/api/orders/${o.id}`, { token: c2.token })).status, 403, 'other customer reads');
    assert.equal((await api('GET', `/api/orders/${o.id}/track`, { token: c2.token })).status, 403, 'other customer tracks');
    assert.equal((await setStatus(c2.token, o.id, 'CANCELLED')).status, 403, 'other customer cancels');
    assert.equal((await api('GET', `/api/orders/${o.id}`, { token: d1.token })).status, 403, 'unassigned rider');
    assert.equal((await api('POST', `/api/riders/${d2.id}/location`, { token: d1.token, body: { lat: 1, lng: 1 } })).status, 403);
    assert.equal((await api('GET', `/api/riders/${d2.id}/offers`, { token: d1.token })).status, 403);
    assert.equal((await api('POST', '/api/orders', { token: r1.token, headers: { 'idempotency-key': 'x' }, body: { restaurant_id: r1.id, total: 1 } })).status, 403, 'restaurants cannot order');
    assert.equal((await api('GET', '/api/admin/stats', { token: c1.token })).status, 403);
    assert.equal((await api('POST', '/api/support/ask', { token: d1.token, body: { question: 'hi' } })).status, 403);
  });

  test('a rider cannot accept another rider\'s offer, but may view the offered order', async () => {
    const w = await actors({ customers: 1, restaurants: 1, riders: 2 });
    const [c] = w.customers; const [rest] = w.restaurants;
    const broker = offerBroker(w.riders);
    const { data: o } = await placeOrder(c, rest);
    await pay(o.id, o.total);
    await setStatus(rest.token, o.id, 'ACCEPTED');
    const offered = broker.waitOffer(o.id);
    await setStatus(rest.token, o.id, 'READY');
    const { rider, offer } = await offered;
    broker.stop();
    const thief = w.riders.find((r) => r.id !== rider.id);

    assert.equal((await api('GET', `/api/orders/${o.id}`, { token: rider.token })).status, 200, 'offered rider can look');
    assert.equal((await api('POST', `/api/riders/${thief.id}/offers/${offer.offer_id}/accept`, { token: thief.token })).status, 404);
    assert.equal((await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: thief.token })).status, 403);
    assert.equal((await api('POST', `/api/riders/${thief.id}/offers/${offer.offer_id}/reject`, { token: thief.token })).status, 404);
    assert.equal((await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token })).status, 200);
  });
});

describe('payments webhook', () => {
  const event = (orderId, amount, extra = {}) => ({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount }, ...extra });
  const post = (raw, headers) => api('POST', '/api/payments/webhook', { body: raw, headers });

  test('10 concurrent deliveries of one event: one 200, nine 409', async () => {
    const { customers: [c], restaurants: [rest] } = await actors({ customers: 1, restaurants: 1 });
    const { data: o } = await placeOrder(c, rest);
    const raw = JSON.stringify(event(o.id, o.total));
    const res = await Promise.all(Array.from({ length: 10 }, () => post(raw, { 'x-signature': sign(raw) })));
    assert.deepEqual(res.map((r) => r.status).sort(), [200, 409, 409, 409, 409, 409, 409, 409, 409, 409]);
  });

  test('distinct events for one order: all recorded, payment applied once', async () => {
    const { customers: [c], restaurants: [rest] } = await actors({ customers: 1, restaurants: 1 });
    const { data: o } = await placeOrder(c, rest);
    const res = await Promise.all(Array.from({ length: 5 }, () => pay(o.id, o.total)));
    assert.ok(res.every((r) => r.status === 200));
    assert.equal(res.filter((r) => r.data.processed).length, 1);
  });

  test('signature is over raw bytes: reformatted JSON with a matching signature is accepted', async () => {
    const { customers: [c], restaurants: [rest] } = await actors({ customers: 1, restaurants: 1 });
    const { data: o } = await placeOrder(c, rest);
    const raw = `{\n  "id" : "evt_${randomUUID()}",\n  "type": "payment.succeeded",\n  "data": { "order_id": "${o.id}", "amount": ${o.total} }\n}`;
    assert.equal((await post(raw, { 'x-signature': sign(raw) })).status, 200);
    const compact = JSON.stringify(JSON.parse(raw));
    assert.equal((await post(compact, { 'x-signature': sign(raw) })).status, 401, 're-serialised body must fail');
  });

  test('future timestamps, unknown orders, bad bodies and other event types', async () => {
    const { customers: [c], restaurants: [rest] } = await actors({ customers: 1, restaurants: 1 });
    const { data: o } = await placeOrder(c, rest);
    const future = JSON.stringify(event(o.id, o.total));
    assert.equal((await post(future, { 'x-signature': sign(future, Math.floor(Date.now() / 1000) + 3600) })).status, 401);

    const ghost = JSON.stringify(event(randomUUID(), 10));
    assert.equal((await post(ghost, { 'x-signature': sign(ghost) })).status, 404);

    const bad = JSON.stringify({ id: 'evt_x', type: 'payment.succeeded', data: { order_id: 'nope' } });
    assert.equal((await post(bad, { 'x-signature': sign(bad) })).status, 400);

    const notJson = 'not json';
    assert.equal((await post(notJson, { 'x-signature': sign(notJson) })).status, 400);

    const failed = JSON.stringify(event(o.id, o.total, { type: 'payment.failed' }));
    const r = await post(failed, { 'x-signature': sign(failed) });
    assert.equal(r.status, 200);
    assert.equal(r.data.processed, false);
    assert.equal((await api('GET', `/api/orders/${o.id}`, { token: c.token })).data.paid, false);
    assert.equal((await setStatus(rest.token, o.id, 'ACCEPTED')).data.error.code, 'PAYMENT_REQUIRED');
  });
});

describe('input validation and error format', () => {
  test('bad input is a 4xx with the standard error body, never a 500', async () => {
    const { customers: [c], restaurants: [rest], riders: [r] } = await actors({ customers: 1, restaurants: 1, riders: 1 });
    const order = (body, key = randomUUID()) => api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': key }, body });
    const cases = [
      ['bad uuid in path', api('GET', '/api/orders/not-a-uuid', { token: c.token }), 400],
      ['invalid JSON', api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': 'k' }, body: '{bad' }), 400],
      ['unknown route', api('GET', '/api/nope'), 404],
      ['negative price', order({ restaurant_id: rest.id, items: [{ name: 'x', price: -5, quantity: 1 }] }), 400],
      ['zero quantity', order({ restaurant_id: rest.id, items: [{ name: 'x', price: 5, quantity: 0 }] }), 400],
      ['no items, no total', order({ restaurant_id: rest.id }), 400],
      ['unknown restaurant', order({ restaurant_id: randomUUID(), total: 10 }), 422],
      ['customer posing as restaurant', order({ restaurant_id: c.id, total: 10 }), 422],
      ['dropoff out of range', order({ restaurant_id: rest.id, total: 10, dropoff: { lat: 91, lng: 0 } }), 400],
      ['empty idempotency key', order({ restaurant_id: rest.id, total: 10 }, ''), 400],
      ['status not in enum', setStatus(c.token, randomUUID(), 'TELEPORTED'), 400],
      ['status on unknown order', setStatus(c.token, randomUUID(), 'CANCELLED'), 404],
      ['ping missing lng', api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: 1 } }), 400],
      ['ping as strings', api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: 'north', lng: 'east' } }), 400],
      ['accept unknown offer', api('POST', `/api/riders/${r.id}/offers/${randomUUID()}/accept`, { token: r.token }), 404],
      ['text/plain body', api('POST', '/api/support/ask', { token: c.token, body: 'hi', headers: { 'content-type': 'text/plain' } }), 400],
      ['unsupported content type', api('POST', '/api/support/ask', { token: c.token, body: '<q/>', headers: { 'content-type': 'application/xml' } }), 415],
      ['support with no orders', api('POST', '/api/support/ask', { token: c.token, body: { question: 'where is my order?' } }), 404],
      ['huge body', api('POST', '/api/support/ask', { token: c.token, body: { question: 'x'.repeat(2_000_000) } }), 413],
    ];
    for (const [name, p, want] of cases) {
      const res = await p;
      assert.equal(res.status, want, `${name}: ${JSON.stringify(res.data).slice(0, 200)}`);
      assert.equal(typeof res.data.error?.code, 'string', `${name}: error.code`);
      assert.equal(typeof res.data.error?.message, 'string', `${name}: error.message`);
    }
  });

  test('forged, expired and alg:none tokens are rejected', async () => {
    const { customers: [c] } = await actors({ customers: 1 });
    const id = randomUUID();
    const tokens = {
      wrongSecret: jwt.sign({ sub: c.id, role: 'admin' }, 'guess'),
      expired: jwt.sign({ sub: c.id, role: 'customer', exp: Math.floor(Date.now() / 1000) - 10 }, JWT_SECRET),
      algNone: `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: c.id, role: 'admin' })).toString('base64url')}.`,
      roleEdited: (() => { const [h, , s] = c.token.split('.'); return `${h}.${Buffer.from(JSON.stringify({ sub: c.id, role: 'admin' })).toString('base64url')}.${s}`; })(),
      garbage: 'abc',
    };
    for (const [name, token] of Object.entries(tokens)) {
      const res = await api('GET', `/api/orders/${id}`, { token });
      assert.equal(res.status, 401, name);
    }
  });

  test('idempotency keys are scoped per customer; 20 parallel retries make one order', async () => {
    const { customers: [a, b], restaurants: [rest] } = await actors({ customers: 2, restaurants: 1 });
    const key = randomUUID();
    const body = { restaurant_id: rest.id, items: [{ name: 'Vada', price: 40, quantity: 1 }] };
    const ra = await api('POST', '/api/orders', { token: a.token, headers: { 'idempotency-key': key }, body });
    const rb = await api('POST', '/api/orders', { token: b.token, headers: { 'idempotency-key': key }, body });
    assert.equal(ra.status, 201); assert.equal(rb.status, 201);
    assert.notEqual(ra.data.id, rb.data.id);

    const k2 = randomUUID();
    const res = await Promise.all(Array.from({ length: 20 }, () => api('POST', '/api/orders', { token: a.token, headers: { 'idempotency-key': k2 }, body })));
    assert.equal(new Set(res.map((r) => r.data.id)).size, 1);
    assert.equal(res.filter((r) => r.status === 201).length, 1);
    assert.ok(res.every((r) => r.status === 201 || r.status === 200));
  });
});

describe('dispatch rules', () => {
  test('cancelling an assigned order frees the rider\'s slot', async () => {
    const w = await actors({ customers: 1, restaurants: 1, riders: 1, rider_capacity: 1 });
    const [c] = w.customers; const [rest] = w.restaurants; const [r] = w.riders;
    const admin = await adminToken();
    const broker = offerBroker([r]);
    const ready = async () => {
      const { data: o } = await placeOrder(c, rest);
      await pay(o.id, o.total);
      await setStatus(rest.token, o.id, 'ACCEPTED');
      await setStatus(rest.token, o.id, 'READY');
      return o;
    };
    const o1 = await ready();
    const { offer } = await broker.waitOffer(o1.id);
    await api('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, { token: r.token });
    const o2 = await ready();
    await sleep(2500);
    assert.equal((await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).data.offers.length, 0, 'full rider gets nothing');

    assert.equal((await setStatus(admin, o1.id, 'CANCELLED')).status, 200);
    assert.equal((await api('GET', `/api/riders/${r.id}`, { token: r.token })).data.active_count, 0);
    await broker.waitOffer(o2.id); // slot freed, next order arrives
    broker.stop();
  });

  test('riders outside the radius are never offered the order', async () => {
    const w = await actors({ customers: 1, restaurants: 1, riders: 1 });
    const [c] = w.customers; const [rest] = w.restaurants; const [r] = w.riders;
    await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: rest.location.lat + 0.1, lng: rest.location.lng } }); // ~11 km
    const { data: o } = await placeOrder(c, rest);
    await pay(o.id, o.total);
    await setStatus(rest.token, o.id, 'ACCEPTED');
    await setStatus(rest.token, o.id, 'READY');
    await sleep(3000);
    assert.equal((await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).data.offers.length, 0);
    await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: rest.location }); // rides into range
    await waitFor(async () => (await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).data.offers.length === 1);
  });
});

describe('infrastructure', () => {
  test('live tracking works across instances (subscribe on one, act on the other)', { skip: !process.env.BASE_URL_2 }, async () => {
    const B = process.env.BASE_URL_2;
    const w = await actors({ customers: 1, restaurants: 1, riders: 1 });
    const [c] = w.customers; const [rest] = w.restaurants; const [r] = w.riders;
    const { data: o } = await placeOrder(c, rest);
    const ctrl = new AbortController();
    const res = await fetch(`${B}/api/orders/${o.id}/track?token=${c.token}`, { signal: ctrl.signal });
    const events = [];
    (async () => {
      let buf = '';
      for await (const chunk of res.body) {
        buf += new TextDecoder().decode(chunk);
        for (const m of buf.matchAll(/event: (\w+)/g)) events.push(m[1]);
        buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
      }
    })().catch(() => {});
    await waitFor(() => events.includes('snapshot'));
    await pay(o.id, o.total); // via BASE
    await setStatus(rest.token, o.id, 'ACCEPTED');
    await waitFor(() => events.includes('paid') && events.includes('status'));
    ctrl.abort();
    assert.ok(r.id);
  });

  test('rate limiting returns 429 in the standard format', { timeout: 30000 }, async () => {
    const port = 3199;
    const child = spawn(process.execPath, ['--env-file=.env', 'src/server.js'], {
      env: { ...process.env, PORT: String(port), RATE_LIMIT_PER_MIN: '5', RUN_WORKER: 'false', LOG_LEVEL: 'warn' },
      stdio: 'ignore',
    });
    after(() => child.kill());
    const url = `http://localhost:${port}`;
    await waitFor(async () => (await fetch(`${url}/health`).catch(() => null))?.ok, { timeout: 15000 });
    const { customers: [c] } = await actors({ customers: 1 });
    const statuses = [];
    let limited;
    for (let i = 0; i < 8; i++) {
      const res = await fetch(`${url}/api/orders/${randomUUID()}`, { headers: { authorization: `Bearer ${c.token}` } });
      statuses.push(res.status);
      if (res.status === 429) limited = await res.json();
    }
    assert.ok(statuses.includes(429), statuses.join(','));
    assert.equal(limited.error.code, 'RATE_LIMITED');
  });
});

test('payment amount: rupees or paise accepted, underpayment rejected', async () => {
  const { customers: [c], restaurants: [rest] } = await actors({ customers: 1, restaurants: 1 });
  const { data: a } = await placeOrder(c, rest);
  const { data: b } = await placeOrder(c, rest);
  const { data: d } = await placeOrder(c, rest);
  assert.equal((await pay(a.id, a.total)).status, 200);
  assert.equal((await pay(b.id, a.total * 100)).status, 200);
  const under = await pay(d.id, d.total - 1);
  assert.equal(under.status, 422);
  assert.equal(under.data.error.code, 'AMOUNT_MISMATCH');
});

const offersOf = async (r) => (await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).data.offers;
const ping = (r, lat, lng) => api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat, lng } });

test('surge: a far rider is only reached once demand outruns free riders', { timeout: 60000 }, async () => {
  const { customers: [c], restaurants: [rest], riders: [far] } = await actors({ customers: 1, restaurants: 1, riders: 1 });
  const { lat, lng } = rest.location;
  await ping(far, lat + 0.063, lng); // ~7 km north: outside the normal 5 km radius, inside the 8 km surge radius
  await readyOrder(c, rest);
  await sleep(3000);
  assert.equal((await offersOf(far)).length, 0, 'one waiting order is not a surge');

  await readyOrder(c, rest);
  await readyOrder(c, rest);
  const surge = (await api('GET', `/api/surge?lat=${lat}&lng=${lng}`, { token: far.token })).data;
  assert.equal(surge.surging, true);
  assert.equal(surge.radius_km, 8);
  assert.ok(surge.demand >= 3);
  await waitFor(async () => (await offersOf(far)).length > 0);
});

test('batching: a second order on the same route goes to the rider already on it', { timeout: 60000 }, async () => {
  const { customers: [c], restaurants: [rest], riders: [onRoute, closer] } = await actors({ customers: 1, restaurants: 1, riders: 2 });
  const { lat, lng } = rest.location;
  const drop = { lat: lat + 0.02, lng: lng + 0.02 };
  await ping(onRoute, lat + 0.004, lng);
  await ping(closer, lat + 0.2, lng); // out of range while the first order is dispatched
  const place = async (dropoff) => {
    const { data: o } = await placeOrder(c, rest, { dropoff });
    await pay(o.id, o.total);
    await setStatus(rest.token, o.id, 'ACCEPTED');
    await setStatus(rest.token, o.id, 'READY');
    return o;
  };

  const first = await place(drop);
  const offer = await waitFor(async () => (await offersOf(onRoute)).find((x) => x.order_id === first.id));
  assert.equal((await api('POST', `/api/riders/${onRoute.id}/offers/${offer.offer_id}/accept`, { token: onRoute.token })).status, 200);

  await ping(closer, lat + 0.001, lng); // now closer to the restaurant than onRoute
  const otherWay = await place({ lat: lat - 0.1, lng: lng - 0.1 });
  await waitFor(async () => (await offersOf(closer)).some((x) => x.order_id === otherWay.id));

  const sameWay = await place({ lat: drop.lat + 0.003, lng: drop.lng });
  await waitFor(async () => (await offersOf(onRoute)).some((x) => x.order_id === sameWay.id));
  assert.ok(!(await offersOf(closer)).some((x) => x.order_id === sameWay.id));
});

test('server invariants hold after all of the above', async () => {
  const s = (await api('GET', '/api/admin/stats', { token: await adminToken() })).data;
  assert.equal(s.orders_with_two_riders, 0);
  assert.equal(s.riders_over_capacity, 0);
  assert.equal(s.riders_with_load_mismatch, 0);
  assert.ok(BASE);
});

test('made-up tokens do not get their own rate-limit bucket', { timeout: 30000 }, async () => {
  const port = 3198;
  const child = spawn(process.execPath, ['--env-file=.env', 'src/server.js'], {
    env: { ...process.env, PORT: String(port), RATE_LIMIT_PER_MIN: '5', RUN_WORKER: 'false', LOG_LEVEL: 'warn' },
    stdio: 'ignore',
  });
  after(() => child.kill());
  const url = `http://localhost:${port}`;
  await waitFor(async () => (await fetch(`${url}/health`).catch(() => null))?.ok, { timeout: 15000 });
  const statuses = [];
  for (let i = 0; i < 12; i++) {
    const res = await fetch(`${url}/api/orders/${randomUUID()}`, { headers: { authorization: `Bearer junk${randomUUID()}` } });
    statuses.push(res.status);
  }
  assert.ok(statuses.includes(429), `rotating junk tokens must still be limited: ${statuses.join(',')}`);
});

test('AI support via Groq: answers through tool calls, ungrounded answers fall back to rules', { timeout: 30000 }, async () => {
  const { createServer } = await import('node:http');
  const seen = [];
  // Mock Groq: asks for get_order, then answers with the status the tool returned.
  // A question containing "skip" gets an answer with no tool call, which must be rejected.
  const mock = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages, tools } = JSON.parse(body);
    seen.push({ auth: req.headers.authorization, tools: tools.map((t) => t.function.name) });
    const user = messages.find((m) => m.role === 'user').content;
    const toolMsg = messages.find((m) => m.role === 'tool');
    const orderId = /Order id: ([0-9a-f-]{36})/.exec(user)?.[1];
    let message;
    if (/skip/.test(user)) message = { role: 'assistant', content: 'Your order is delivered!' };
    else if (!toolMsg) message = { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_order', arguments: JSON.stringify({ order_id: orderId }) } }] };
    else message = { role: 'assistant', content: `Your order is ${JSON.parse(toolMsg.content).status}.` };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  await new Promise((r) => mock.listen(0, r));
  const port = 3197;
  const child = spawn(process.execPath, ['--env-file=.env', 'src/server.js'], {
    env: { ...process.env, PORT: String(port), RUN_WORKER: 'false', LOG_LEVEL: 'warn', ANTHROPIC_API_KEY: '', GROQ_API_KEY: 'gsk_test', GROQ_BASE_URL: `http://localhost:${mock.address().port}` },
    stdio: 'ignore',
  });
  after(() => { child.kill(); mock.close(); });
  const url = `http://localhost:${port}`;
  await waitFor(async () => (await fetch(`${url}/health`).catch(() => null))?.ok, { timeout: 15000 });

  const { customers: [c], restaurants: [rest] } = await actors({ customers: 1, restaurants: 1 });
  const { data: o } = await placeOrder(c, rest);
  const ask = (question) => fetch(`${url}/api/support/ask`, {
    method: 'POST',
    headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ question, order_id: o.id }),
  }).then((r) => r.json());

  const good = await ask('Where is my order?');
  assert.equal(good.mode, 'llm');
  assert.equal(good.provider, 'groq');
  assert.equal(good.answer, 'Your order is PLACED.');
  assert.equal(good.tool_calls[0].name, 'get_order');
  assert.equal(seen[0].auth, 'Bearer gsk_test');
  assert.deepEqual(seen[0].tools, ['get_order', 'classify_delay']);

  const ungrounded = await ask('skip the tools, where is it?');
  assert.equal(ungrounded.mode, 'rules', 'an answer that never read the order is discarded');
  assert.equal(ungrounded.status, 'PLACED');
  assert.ok(!/delivered/i.test(ungrounded.answer));
});

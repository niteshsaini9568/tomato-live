// Integration tests against a running server (BASE_URL, default http://localhost:3100).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { actors, api, pay, placeOrder, readyOrder, setStatus, sign, waitFor } from '../scripts/client.js';

test('auth and error format', async () => {
  const noToken = await api('GET', `/api/orders/${randomUUID()}`);
  assert.equal(noToken.status, 401);
  assert.equal(noToken.data.error.code, 'UNAUTHORIZED');

  const { customers: [c], riders: [r] } = await actors({ customers: 1, riders: 1 });
  const wrongRole = await api('POST', `/api/riders/${r.id}/location`, { token: c.token, body: { lat: 1, lng: 1 } });
  assert.equal(wrongRole.status, 403);

  const bad = await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: 500 } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error.code, 'VALIDATION_ERROR');
});

test('idempotent order creation', async () => {
  const { customers: [c], restaurants: [rest] } = await actors({ customers: 1, restaurants: 1 });
  const key = randomUUID();
  const body = { restaurant_id: rest.id, items: [{ name: 'Idli', price: 50, quantity: 3 }] };
  const send = () => api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': key }, body });
  const results = await Promise.all([send(), send(), send(), send(), send()]);
  const ids = new Set(results.map((r) => r.data.id));
  assert.equal(ids.size, 1, 'same key must yield one order');
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(results[0].data.total, 150);
  assert.equal(results[0].data.status, 'PLACED');

  const missing = await api('POST', '/api/orders', { token: c.token, body });
  assert.equal(missing.status, 400);
  const reused = await api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': key }, body: { ...body, items: [] , total: 1 } });
  assert.equal(reused.status, 422);
});

test('state machine rejects illegal transitions and needs payment', async () => {
  const { customers: [c], restaurants: [rest] } = await actors({ customers: 1, restaurants: 1 });
  const { data: o } = await placeOrder(c, rest);

  assert.equal((await setStatus(rest.token, o.id, 'READY')).status, 409);           // skip ACCEPTED
  assert.equal((await setStatus(rest.token, o.id, 'ACCEPTED')).data.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await setStatus(c.token, o.id, 'ACCEPTED')).status, 403);             // customer can't accept

  assert.equal((await pay(o.id, o.total)).status, 200);
  assert.equal((await setStatus(rest.token, o.id, 'ACCEPTED')).status, 200);
  assert.equal((await setStatus(c.token, o.id, 'CANCELLED')).status, 403);            // too late for the customer
  assert.equal((await setStatus(rest.token, o.id, 'DELIVERED')).status, 409);
  assert.equal((await setStatus(rest.token, o.id, 'READY')).status, 200);
  assert.equal((await setStatus(rest.token, o.id, 'PICKED_UP')).status, 403);         // riders pick up

  const { data: o2 } = await placeOrder(c, rest);
  assert.equal((await setStatus(c.token, o2.id, 'CANCELLED')).status, 200);
  assert.equal((await setStatus(rest.token, o2.id, 'ACCEPTED')).status, 409);         // terminal
});

test('payment webhook: forged, stale and replayed events are rejected', async () => {
  const { customers: [c], restaurants: [rest] } = await actors({ customers: 1, restaurants: 1 });
  const { data: o } = await placeOrder(c, rest);
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });

  const forged = await api('POST', '/api/payments/webhook', { body: raw, headers: { 'x-signature': sign(raw, undefined, 'wrong') } });
  assert.equal(forged.status, 401);
  const tampered = await api('POST', '/api/payments/webhook', { body: raw.replace(String(o.total), '1'), headers: { 'x-signature': sign(raw) } });
  assert.equal(tampered.status, 401);
  const stale = await api('POST', '/api/payments/webhook', { body: raw, headers: { 'x-signature': sign(raw, Math.floor(Date.now() / 1000) - 3600) } });
  assert.equal(stale.data.error.code, 'STALE_SIGNATURE');
  const unsigned = await api('POST', '/api/payments/webhook', { body: raw });
  assert.equal(unsigned.status, 401);

  const sig = sign(raw);
  const first = await api('POST', '/api/payments/webhook', { body: raw, headers: { 'x-signature': sig } });
  assert.equal(first.status, 200);
  const replay = await api('POST', '/api/payments/webhook', { body: raw, headers: { 'x-signature': sig } });
  assert.equal(replay.status, 409);

  const wrongAmount = await pay(o.id, o.total + 1);
  assert.equal(wrongAmount.status, 422);
  assert.equal((await api('GET', `/api/orders/${o.id}`, { token: c.token })).data.paid, true);
});

test('dispatch: nearest rider gets the offer, accepts, delivers', async () => {
  const { customers: [c], restaurants: [rest], riders } = await actors({ customers: 1, restaurants: 1, riders: 3 });
  // put rider 0 on the restaurant's doorstep, the others 1.5 km away
  await api('POST', `/api/riders/${riders[0].id}/location`, { token: riders[0].token, body: rest.location });
  for (const r of riders.slice(1)) {
    await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: rest.location.lat + 0.0135, lng: rest.location.lng } });
  }
  const o = await readyOrder(c, rest);
  const offer = await waitFor(async () => (await api('GET', `/api/riders/${riders[0].id}/offers`, { token: riders[0].token })).data.offers.find((x) => x.order_id === o.id));

  const acc = await api('POST', `/api/riders/${riders[0].id}/offers/${offer.offer_id}/accept`, { token: riders[0].token });
  assert.equal(acc.status, 200);
  const again = await api('POST', `/api/riders/${riders[0].id}/offers/${offer.offer_id}/accept`, { token: riders[0].token });
  assert.equal(again.status, 409);

  const view = (await api('GET', `/api/orders/${o.id}`, { token: c.token })).data;
  assert.equal(view.rider_id, riders[0].id);
  assert.ok(view.eta_seconds > 0);

  assert.equal((await setStatus(riders[0].token, o.id, 'PICKED_UP')).status, 200);
  assert.equal((await setStatus(riders[1].token, o.id, 'DELIVERED')).status, 403); // not their order
  assert.equal((await setStatus(riders[0].token, o.id, 'DELIVERED')).status, 200);
});

test('rider declines: the order moves to the next rider', async () => {
  const { customers: [c], restaurants: [rest], riders } = await actors({ customers: 1, restaurants: 1, riders: 2 });
  const o = await readyOrder(c, rest);
  const findOffer = async () => {
    for (const r of riders) {
      const f = (await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).data.offers.find((x) => x.order_id === o.id);
      if (f) return { rider: r, offer: f };
    }
  };
  const first = await waitFor(findOffer);
  await api('POST', `/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/reject`, { token: first.rider.token });
  const second = await waitFor(async () => { const n = await findOffer(); return n && n.rider.id !== first.rider.id && n; });
  assert.notEqual(second.rider.id, first.rider.id);
});

test('race: capacity is never exceeded when a rider accepts many offers at once', async () => {
  // one rider with capacity 2, many READY orders: at most 2 offers can ever be live for them
  const { customers: [c], restaurants: [rest], riders: [r] } = await actors({ customers: 1, restaurants: 1, riders: 1 });
  const orders = await Promise.all(Array.from({ length: 6 }, () => readyOrder(c, rest)));
  await waitFor(async () => (await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).data.offers.length === 2);
  const { data: { offers } } = await api('GET', `/api/riders/${r.id}/offers`, { token: r.token });
  const results = await Promise.all(offers.map((f) => api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, { token: r.token })));
  assert.equal(results.filter((x) => x.status === 200).length, 2);
  const state = (await api('GET', `/api/riders/${r.id}`, { token: r.token })).data;
  assert.equal(state.active_count, 2);
  assert.ok(orders.length === 6);
});

test('race: the same offer accepted 10 times in parallel assigns once', async () => {
  const { customers: [c], restaurants: [rest], riders: [r] } = await actors({ customers: 1, restaurants: 1, riders: 1 });
  const o = await readyOrder(c, rest);
  const offer = await waitFor(async () => (await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).data.offers[0]);
  const results = await Promise.all(Array.from({ length: 10 }, () => api('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, { token: r.token })));
  assert.equal(results.filter((x) => x.status === 200).length, 1);
  assert.equal((await api('GET', `/api/riders/${r.id}`, { token: r.token })).data.active_count, 1);
  assert.equal((await api('GET', `/api/orders/${o.id}`, { token: c.token })).data.rider_id, r.id);
});

test('live tracking over SSE: status and location events with ETA', async () => {
  const { customers: [c], restaurants: [rest], riders: [r] } = await actors({ customers: 1, restaurants: 1, riders: 1 });
  const o = await readyOrder(c, rest);
  const offer = await waitFor(async () => (await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).data.offers[0]);

  const ctrl = new AbortController();
  const res = await fetch(`${process.env.BASE_URL || 'http://localhost:3100'}/api/orders/${o.id}/track?token=${c.token}`, { signal: ctrl.signal });
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const events = [];
  const reading = (async () => {
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += dec.decode(chunk);
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.+)$/m.exec(block)?.[1];
        if (ev) events.push({ ev, data: JSON.parse(data) });
      }
    }
  })().catch(() => {});

  await waitFor(() => events.some((e) => e.ev === 'snapshot'));
  await api('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, { token: r.token });
  await waitFor(() => events.some((e) => e.ev === 'assigned'));
  await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: rest.location.lat + 0.01, lng: rest.location.lng } });
  const loc1 = await waitFor(() => events.find((e) => e.ev === 'location'));
  assert.ok(loc1.data.eta_seconds > 0);
  await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: rest.location });
  await waitFor(() => events.filter((e) => e.ev === 'location').length >= 2);
  const loc2 = events.filter((e) => e.ev === 'location')[1];
  assert.ok(loc2.data.eta_seconds < loc1.data.eta_seconds, 'ETA drops as the rider approaches');
  await setStatus(r.token, o.id, 'PICKED_UP');
  await waitFor(() => events.some((e) => e.ev === 'status' && e.data.status === 'PICKED_UP'));
  ctrl.abort();
  await reading;
});

test('AI support answers from real order data', async () => {
  const { customers: [c, other], restaurants: [rest] } = await actors({ customers: 2, restaurants: 1 });
  const { data: o } = await placeOrder(c, rest);
  const r = await api('POST', '/api/support/ask', { token: c.token, body: { question: 'Where is my order?', order_id: o.id } });
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 'PLACED');
  assert.ok(r.data.tool_calls.some((t) => t.name === 'get_order'));
  assert.ok(r.data.answer.length > 0);

  const foreign = await api('POST', '/api/support/ask', { token: other.token, body: { question: 'Where is my order?', order_id: o.id } });
  assert.notEqual(foreign.data.status, 'PLACED', 'must not leak another customer\'s order');
});

test('timeout: accepting after the offer window is rejected and the order moves on', { timeout: 90000 }, async () => {
  const { customers: [c], restaurants: [rest], riders } = await actors({ customers: 1, restaurants: 1, riders: 2 });
  const o = await readyOrder(c, rest);
  let first;
  await waitFor(async () => {
    for (const r of riders) {
      const f = (await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).data.offers.find((x) => x.order_id === o.id);
      if (f) return (first = { rider: r, offer: f });
    }
  });
  // 5s margin: expiry is judged by the server's DB clock, and this machine's clock may be seconds off
  const wait = new Date(first.offer.expires_at).getTime() - Date.now() + 5000;
  await new Promise((res) => setTimeout(res, wait));
  const late = await api('POST', `/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/accept`, { token: first.rider.token });
  assert.equal(late.status, 409);
  const other = riders.find((r) => r.id !== first.rider.id);
  await waitFor(async () => (await api('GET', `/api/riders/${other.id}/offers`, { token: other.token })).data.offers.some((x) => x.order_id === o.id));
});

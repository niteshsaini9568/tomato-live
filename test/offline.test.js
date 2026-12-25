// Slow (~75s): riders silent for 60 seconds go offline and stop receiving offers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actors, api, pay, placeOrder, setStatus, sleep, waitFor } from '../scripts/client.js';

test('silent riders go offline after 60s, are skipped by dispatch, and come back on their next ping', { timeout: 150000 }, async () => {
  const w = await actors({ customers: 1, restaurants: 1, riders: 2, rider_capacity: 1 });
  const [c] = w.customers; const [rest] = w.restaurants; const [a, b] = w.riders;
  const offersOf = async (r) => (await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).data.offers;

  // rider A takes order X while online
  const { data: x } = await placeOrder(c, rest);
  await pay(x.id, x.total);
  await setStatus(rest.token, x.id, 'ACCEPTED');
  await setStatus(rest.token, x.id, 'READY');
  let holder;
  await waitFor(async () => {
    for (const r of [a, b]) {
      const f = (await offersOf(r)).find((o) => o.order_id === x.id);
      if (f) { holder = r; return api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, { token: r.token }); }
    }
  });
  const idle = holder === a ? b : a;
  assert.equal((await api('GET', `/api/riders/${idle.id}`, { token: idle.token })).data.online, true);

  // both go silent for longer than the window (+ one sweep interval)
  await sleep(67000);
  assert.equal((await api('GET', `/api/riders/${idle.id}`, { token: idle.token })).data.online, false);
  assert.equal((await api('GET', `/api/riders/${holder.id}`, { token: holder.token })).data.online, false);

  // ops and support see the stalled delivery for what it is
  const help = await api('POST', '/api/support/ask', { token: c.token, body: { question: 'why is my order late?', order_id: x.id } });
  assert.equal(help.data.delay.reason_code, 'RIDER_OFFLINE');

  // a new READY order is not offered to the offline idle rider
  const { data: y } = await placeOrder(c, rest);
  await pay(y.id, y.total);
  await setStatus(rest.token, y.id, 'ACCEPTED');
  await setStatus(rest.token, y.id, 'READY');
  await sleep(4000);
  assert.equal((await offersOf(idle)).length, 0, 'offline rider must not get offers');

  // one ping brings them back and the waiting order reaches them
  await api('POST', `/api/riders/${idle.id}/location`, { token: idle.token, body: rest.location });
  await waitFor(async () => (await offersOf(idle)).some((o) => o.order_id === y.id));
});

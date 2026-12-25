// Pure-logic tests: no server needed (importing the modules opens idle connections, hence --test-force-exit).
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';
import { etaSeconds, haversineKm } from '../src/location.js';
import { verifySignature } from '../src/payments.js';
import { classifyDelay } from '../src/support.js';

const SECRET = 'whsec_aiopen_r2_test';
const sig = (body, t, secret = SECRET) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
const code = (fn) => { try { fn(); return 'OK'; } catch (e) { return e.code; } };

describe('verifySignature', () => {
  const body = '{"id":"evt_1"}';
  const now = 1_800_000_000;
  test('valid signature passes', () => assert.equal(code(() => verifySignature(sig(body, now), body, now)), 'OK'));
  test('wrong secret', () => assert.equal(code(() => verifySignature(sig(body, now, 'x'), body, now)), 'INVALID_SIGNATURE'));
  test('one byte of body changed', () => assert.equal(code(() => verifySignature(sig(body, now), body.replace('1', '2'), now)), 'INVALID_SIGNATURE'));
  test('timestamp changed after signing', () => {
    const h = sig(body, now).replace(`t=${now}`, `t=${now + 1}`);
    assert.equal(code(() => verifySignature(h, body, now)), 'INVALID_SIGNATURE');
  });
  test('tolerance boundary: 300s ok, 301s stale, both directions', () => {
    assert.equal(code(() => verifySignature(sig(body, now - 300), body, now)), 'OK');
    assert.equal(code(() => verifySignature(sig(body, now - 301), body, now)), 'STALE_SIGNATURE');
    assert.equal(code(() => verifySignature(sig(body, now + 301), body, now)), 'STALE_SIGNATURE');
  });
  test('malformed headers never throw anything but INVALID_SIGNATURE', () => {
    const good = sig(body, now).split('v1=')[1];
    for (const h of [undefined, '', 'garbage', `t=${now}`, `v1=${good}`, `t=abc,v1=${good}`, `t=${now},v1=abc`,
      `t=${now},v1=${'z'.repeat(64)}`, `t=${now},v1=${good}00`, `t=1.5,v1=${good}`, ',,,', '=,=']) {
      assert.equal(code(() => verifySignature(h, body, now)), 'INVALID_SIGNATURE', `header: ${h}`);
    }
  });
  test('extra spaces around parts are tolerated', () => {
    const h = sig(body, now).replace(',', ' , ');
    assert.equal(code(() => verifySignature(h, body, now)), 'OK');
  });
});

describe('haversineKm', () => {
  test('zero distance', () => assert.equal(haversineKm({ lat: 12, lng: 77 }, { lat: 12, lng: 77 }), 0));
  test('Bengaluru to Mumbai is about 845 km', () => {
    const d = haversineKm({ lat: 12.9716, lng: 77.5946 }, { lat: 19.076, lng: 72.8777 });
    assert.ok(d > 835 && d < 855, String(d));
  });
  test('symmetric', () => {
    const a = { lat: 1, lng: 2 }; const b = { lat: 3, lng: 4 };
    assert.equal(haversineKm(a, b), haversineKm(b, a));
  });
});

describe('etaSeconds', () => {
  const base = { rider_id: 'r', pickup_lat: 12.97, pickup_lng: 77.59, drop_lat: 12.99, drop_lng: 77.59 };
  test('null without rider, location, or outside READY/PICKED_UP', () => {
    assert.equal(etaSeconds({ ...base, status: 'READY' }, null), null);
    assert.equal(etaSeconds({ ...base, rider_id: null, status: 'READY' }, { lat: 12.97, lng: 77.59 }), null);
    for (const status of ['PLACED', 'ACCEPTED', 'DELIVERED', 'CANCELLED']) {
      assert.equal(etaSeconds({ ...base, status }, { lat: 12.97, lng: 77.59 }), null, status);
    }
  });
  test('READY routes through the restaurant; PICKED_UP goes straight to the customer', () => {
    const atCustomer = { lat: 12.99, lng: 77.59 };
    const ready = etaSeconds({ ...base, status: 'READY' }, atCustomer);
    const picked = etaSeconds({ ...base, status: 'PICKED_UP' }, atCustomer);
    assert.equal(picked, 60); // only the handoff
    assert.ok(ready > 2 * 300, 'must go to the restaurant and back');
  });
  test('ETA falls monotonically as the rider approaches', () => {
    let prev = Infinity;
    for (let i = 10; i >= 0; i--) {
      const eta = etaSeconds({ ...base, status: 'PICKED_UP' }, { lat: 12.99 - i * 0.002, lng: 77.59 });
      assert.ok(eta <= prev);
      prev = eta;
    }
  });
  test('sensible magnitude: 2.2 km straight line at 20 km/h with road factor ≈ 9.6 min + handoff', () => {
    const eta = etaSeconds({ ...base, status: 'PICKED_UP' }, { lat: 12.97, lng: 77.59 });
    assert.ok(eta > 540 && eta < 700, String(eta));
  });
});

describe('classifyDelay', () => {
  const now = Date.parse('2026-12-25T12:00:00Z');
  const ago = (m) => new Date(now - m * 60000).toISOString();
  const order = (o) => ({ id: 'o', paid: false, rider_id: null, created_at: ago(10), ...o });
  const reason = (o, ctx) => classifyDelay(order(o), ctx, now).reason_code;

  test('each stage maps to its reason', () => {
    assert.equal(reason({ status: 'PLACED' }), 'AWAITING_PAYMENT');
    assert.equal(reason({ status: 'PLACED', created_at: ago(2) }), 'ON_TRACK');
    assert.equal(reason({ status: 'PLACED', paid: true, paid_at: ago(6) }), 'RESTAURANT_NOT_CONFIRMED');
    assert.equal(reason({ status: 'ACCEPTED', paid: true, accepted_at: ago(25) }), 'KITCHEN_DELAY');
    assert.equal(reason({ status: 'ACCEPTED', paid: true, accepted_at: ago(5) }), 'ON_TRACK');
    assert.equal(reason({ status: 'READY', ready_at: ago(5) }), 'NO_RIDER_AVAILABLE');
    assert.equal(reason({ status: 'READY', ready_at: ago(5) }, { lapsedOffers: 3 }), 'RIDERS_DECLINING');
    assert.equal(reason({ status: 'READY', rider_id: 'r', assigned_at: ago(15) }, { riderOnline: true }), 'SLOW_PICKUP');
    assert.equal(reason({ status: 'READY', rider_id: 'r', assigned_at: ago(1) }, { riderOnline: false }), 'RIDER_OFFLINE');
    assert.equal(reason({ status: 'PICKED_UP', rider_id: 'r', picked_up_at: ago(35) }, { riderOnline: true }), 'SLOW_DELIVERY');
    assert.equal(reason({ status: 'CANCELLED' }), 'CANCELLED');
  });
  test('late is measured against the 45 minute promise', () => {
    const c = classifyDelay(order({ status: 'ACCEPTED', created_at: ago(60), accepted_at: ago(30) }), {}, now);
    assert.equal(c.late, true);
    assert.equal(c.minutes_late, 15);
    assert.equal(classifyDelay(order({ status: 'DELIVERED', created_at: ago(60), delivered_at: ago(30) }), {}, now).reason_code, 'DELIVERED_ON_TIME');
    assert.equal(classifyDelay(order({ status: 'DELIVERED', created_at: ago(60), delivered_at: ago(5) }), {}, now).reason_code, 'DELIVERED_LATE');
    assert.equal(classifyDelay(order({ status: 'CANCELLED', created_at: ago(600) }), {}, now).late, false);
  });
});

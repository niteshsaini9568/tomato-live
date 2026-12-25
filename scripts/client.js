// Tiny API client shared by the tests and the simulator.
import { createHmac, randomUUID } from 'node:crypto';

export const BASE = process.env.BASE_URL || 'http://localhost:3100';
export const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
export const NEAR = { lat: 12.9716, lng: 77.5946 };

export async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

// A fresh random spot per call keeps each test's riders out of the others' dispatch radius.
export const randomNear = () => ({ lat: 10 + Math.random() * 20, lng: 70 + Math.random() * 15 });
export const actors = (counts, near = randomNear()) =>
  api('POST', '/api/eval/actors', { body: { near, rider_capacity: 2, ...counts } }).then((r) => r.data);

export async function adminToken() {
  const r = await api('POST', '/api/auth/login', {
    body: { email: process.env.ADMIN_EMAIL || 'admin@tomato.local', password: process.env.ADMIN_PASSWORD || 'admin123' },
  });
  return r.data.token;
}

export function sign(rawBody, t = Math.floor(Date.now() / 1000), secret = SECRET) {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')}`;
}

export function pay(orderId, amount, { id = `evt_${randomUUID()}`, t } = {}) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return api('POST', '/api/payments/webhook', { body: raw, headers: { 'x-signature': sign(raw, t) } });
}

export async function placeOrder(customer, restaurant, extra = {}) {
  return api('POST', '/api/orders', {
    token: customer.token,
    headers: { 'idempotency-key': randomUUID() },
    body: { restaurant_id: restaurant.id, items: [{ name: 'Masala Dosa', price: 120, quantity: 2 }], ...extra },
  });
}

export const setStatus = (token, orderId, status) => api('POST', `/api/orders/${orderId}/status`, { token, body: { status } });

// Place, pay, accept and mark READY: the order enters dispatch.
export async function readyOrder(customer, restaurant) {
  const { data: order } = await placeOrder(customer, restaurant);
  await pay(order.id, order.total);
  await setStatus(restaurant.token, order.id, 'ACCEPTED');
  await setStatus(restaurant.token, order.id, 'READY');
  return order;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 15000, every = 250 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(every);
  }
  throw new Error('waitFor timed out');
}

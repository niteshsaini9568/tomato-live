// AI support. The model (Claude with ANTHROPIC_API_KEY, else Groq with GROQ_API_KEY) only learns
// about an order through tools that read the database, and every answer carries the tool calls it
// was built from. With no key, a refusal, an error, or an answer that skipped the tools, the endpoint
// answers from the same tool output with rules.
import Anthropic from '@anthropic-ai/sdk';
import { auth } from './auth.js';
import { config } from './config.js';
import { pool } from './db.js';
import { AppError } from './errors.js';
import { getRiderLocation } from './location.js';
import { loadOrderFor, orderView } from './orders.js';

const PROMISE_MIN = 45; // delivery promise from placing the order

const REASONS = {
  ON_TRACK: 'Everything is moving normally.',
  AWAITING_PAYMENT: 'Payment has not been confirmed yet, so the restaurant cannot start.',
  RESTAURANT_NOT_CONFIRMED: 'Payment is done but the restaurant has not confirmed the order yet.',
  KITCHEN_DELAY: 'The restaurant is taking longer than usual to prepare the food.',
  NO_RIDER_AVAILABLE: 'The food is ready but no rider nearby is free yet.',
  RIDERS_DECLINING: 'The food is ready but several nearby riders let the offer lapse.',
  SLOW_PICKUP: 'A rider is assigned but has not picked the food up yet.',
  RIDER_OFFLINE: 'The assigned rider stopped sending location updates.',
  SLOW_DELIVERY: 'The rider has the food but the trip is taking longer than expected.',
  DELIVERED_ON_TIME: 'The order was delivered on time.',
  DELIVERED_LATE: 'The order was delivered after the promised time.',
  CANCELLED: 'The order was cancelled.',
};

// Deterministic delay classification from timestamps; shared by support and ops.
export function classifyDelay(o, { riderOnline = null, lapsedOffers = 0 } = {}, now = Date.now()) {
  const minsSince = (t) => (t ? (now - new Date(t).getTime()) / 60000 : 0);
  const promisedBy = new Date(new Date(o.created_at).getTime() + PROMISE_MIN * 60000);
  const end = o.delivered_at ? new Date(o.delivered_at).getTime() : now;
  const late = o.status !== 'CANCELLED' && end > promisedBy.getTime();

  let code = 'ON_TRACK';
  if (o.status === 'CANCELLED') code = 'CANCELLED';
  else if (o.status === 'DELIVERED') code = late ? 'DELIVERED_LATE' : 'DELIVERED_ON_TIME';
  else if (o.rider_id && riderOnline === false) code = 'RIDER_OFFLINE';
  else if (o.status === 'PLACED' && !o.paid && minsSince(o.created_at) > 5) code = 'AWAITING_PAYMENT';
  else if (o.status === 'PLACED' && o.paid && minsSince(o.paid_at) > 5) code = 'RESTAURANT_NOT_CONFIRMED';
  else if (o.status === 'ACCEPTED' && minsSince(o.accepted_at) > 20) code = 'KITCHEN_DELAY';
  else if (o.status === 'READY' && !o.rider_id && minsSince(o.ready_at) > 2) code = lapsedOffers >= 3 ? 'RIDERS_DECLINING' : 'NO_RIDER_AVAILABLE';
  else if (o.status === 'READY' && o.rider_id && minsSince(o.assigned_at) > 12) code = 'SLOW_PICKUP';
  else if (o.status === 'PICKED_UP' && minsSince(o.picked_up_at) > 30) code = 'SLOW_DELIVERY';

  return {
    order_id: o.id,
    status: o.status,
    late,
    minutes_late: late ? Math.round((end - promisedBy.getTime()) / 60000) : 0,
    promised_by: promisedBy.toISOString(),
    reason_code: code,
    reason: REASONS[code],
  };
}

async function delayContext(o) {
  const loc = o.rider_id ? await getRiderLocation(o.rider_id) : null;
  const { rows: [r] } = await pool.query(
    "SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status IN ('EXPIRED', 'REJECTED')",
    [o.id],
  );
  return { riderOnline: o.rider_id ? Boolean(loc?.online) : null, lapsedOffers: r.n };
}

// ---- tools: each enforces that the caller may see the order ----
async function latestOrderId(user) {
  const { rows } = await pool.query('SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1', [user.id]);
  if (!rows[0]) throw new AppError(404, 'ORDER_NOT_FOUND', 'You have no orders');
  return rows[0].id;
}

const TOOL_IMPL = {
  async get_order(user, { order_id }) {
    const o = await loadOrderFor(user, order_id || (await latestOrderId(user)));
    const v = await orderView(o);
    return {
      order_id: v.id, status: v.status, paid: v.paid, total: v.total, items: v.items,
      rider_assigned: Boolean(v.rider_id), rider_online: v.rider_location?.online ?? null,
      eta_minutes: v.eta_seconds == null ? null : Math.ceil(v.eta_seconds / 60),
      placed_at: v.created_at, paid_at: v.paid_at, accepted_at: v.accepted_at, ready_at: v.ready_at,
      assigned_at: v.assigned_at, picked_up_at: v.picked_up_at, delivered_at: v.delivered_at,
      cancelled_at: v.cancelled_at, cancel_reason: v.cancel_reason,
    };
  },
  async classify_delay(user, { order_id }) {
    const o = await loadOrderFor(user, order_id || (await latestOrderId(user)));
    return classifyDelay(o, await delayContext(o));
  },
};

const TOOLS = [
  {
    name: 'get_order',
    description: 'Read the live state of an order from the database: status, payment, rider, ETA in minutes and timestamps of each step. Omit order_id for the customer\'s latest order.',
    input_schema: { type: 'object', properties: { order_id: { type: 'string', description: 'Order UUID' } }, additionalProperties: false },
  },
  {
    name: 'classify_delay',
    description: 'Whether the order is late against its 45 minute promise, and the reason code for any delay, computed from the order timeline.',
    input_schema: { type: 'object', properties: { order_id: { type: 'string', description: 'Order UUID' } }, additionalProperties: false },
  },
];

const SYSTEM = `You are Tomato's customer support assistant for food delivery orders.
Answer only from tool results. Call get_order before describing any order, and classify_delay before explaining a delay.
Never guess or invent a status, ETA, rider detail or reason that a tool did not return. If a tool returns an error, say you could not find that information.
Reply in two or three short, friendly sentences. Use the ETA in minutes when one is given. Do not mention tool names or internal codes.`;

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;
const groqKey = process.env.GROQ_API_KEY;
const provider = client ? 'anthropic' : groqKey ? 'groq' : null;

// grounding guard: an answer that never read the order is not trusted
const grounded = (answer, calls) =>
  (answer && calls.some((c) => c.name === 'get_order' && !c.output.error) ? { answer, calls } : null);

async function runTool(user, name, input, calls) {
  let output;
  try {
    if (!TOOL_IMPL[name]) throw new Error(`Unknown tool ${name}`);
    output = await TOOL_IMPL[name](user, input || {});
  } catch (err) {
    output = { error: err.message };
  }
  calls.push({ name, input, output });
  return output;
}

async function askClaude(user, question, orderId) {
  const calls = [];
  const messages = [{ role: 'user', content: orderId ? `(Order id: ${orderId})\n${question}` : question }];
  for (let turn = 0; turn < 6; turn++) {
    const res = await client.beta.messages.create({
      model: config.supportModel,
      max_tokens: 8000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low' },
      system: SYSTEM,
      tools: TOOLS,
      messages,
    });
    if (res.stop_reason === 'refusal') return null;
    if (res.stop_reason !== 'tool_use') {
      return grounded(res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim(), calls);
    }
    messages.push({ role: 'assistant', content: res.content });
    const results = [];
    for (const block of res.content.filter((b) => b.type === 'tool_use')) {
      const output = await runTool(user, block.name, block.input, calls);
      results.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(output), is_error: Boolean(output.error) });
    }
    messages.push({ role: 'user', content: results });
  }
  return null;
}

// Groq speaks the OpenAI chat-completions format: same tools, same loop, same guard.
const GROQ_TOOLS = TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }));

async function askGroq(user, question, orderId) {
  const calls = [];
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: orderId ? `(Order id: ${orderId})\n${question}` : question },
  ];
  for (let turn = 0; turn < 6; turn++) {
    const res = await fetch(`${config.groqBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${groqKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: config.groqModel, messages, tools: GROQ_TOOLS, tool_choice: 'auto', temperature: 0 }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`Groq ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const msg = (await res.json()).choices?.[0]?.message;
    if (!msg) return null;
    if (!msg.tool_calls?.length) return grounded((msg.content || '').trim(), calls);
    messages.push(msg);
    for (const tc of msg.tool_calls) {
      let input = {};
      try { input = JSON.parse(tc.function.arguments || '{}'); } catch { /* bad JSON from the model: run with no input */ }
      const output = await runTool(user, tc.function.name, input, calls);
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(output) });
    }
  }
  return null;
}

const STATUS_TEXT = {
  PLACED: (f) => (f.paid ? 'has been paid and is waiting for the restaurant to confirm it' : 'has been placed and is waiting for payment'),
  ACCEPTED: () => 'has been confirmed and the restaurant is preparing it',
  READY: (f) => (f.rider_assigned ? 'is ready and a rider is on the way to pick it up' : 'is ready and we are finding a rider'),
  PICKED_UP: () => 'has been picked up and is on its way to you',
  DELIVERED: () => 'has been delivered',
  CANCELLED: (f) => `was cancelled${f.cancel_reason ? ` (${f.cancel_reason})` : ''}`,
};

async function rulesAnswer(user, question, orderId) {
  const calls = [];
  const order = await runTool(user, 'get_order', { order_id: orderId }, calls);
  if (order.error) throw new AppError(404, 'ORDER_NOT_FOUND', order.error);
  const delay = await runTool(user, 'classify_delay', { order_id: order.order_id }, calls);
  let answer = `Your order ${STATUS_TEXT[order.status](order)}.`;
  if (order.eta_minutes != null) answer += ` It should reach you in about ${order.eta_minutes} minutes.`;
  if (/late|delay|why|slow|long|still/i.test(question)) {
    answer += delay.late
      ? ` It is running about ${delay.minutes_late} minutes behind. ${delay.reason}`
      : ` It is not late. ${delay.reason}`;
  }
  return { answer, calls };
}

export async function supportRoutes(app) {
  app.post('/api/support/ask', {
    preHandler: auth('customer', 'admin'),
    schema: {
      tags: ['support'],
      summary: 'Ask "where is my order?" or "why is it late?"; answered from live order data via tool calls',
      security: [{ bearer: [] }],
      body: {
        type: 'object',
        required: ['question'],
        properties: {
          question: { type: 'string', minLength: 1, maxLength: 1000 },
          order_id: { type: 'string', format: 'uuid' },
        },
      },
    },
  }, async (req) => {
    const { question, order_id: orderId } = req.body;
    if (!orderId && req.user.role === 'admin') throw new AppError(400, 'VALIDATION_ERROR', 'Admins must pass order_id');
    let result = null;
    let mode = 'llm';
    if (provider) {
      try {
        result = await (provider === 'anthropic' ? askClaude : askGroq)(req.user, question, orderId);
      } catch (err) {
        req.log.warn({ err }, 'support LLM failed, using rules');
      }
    }
    if (!result) {
      mode = 'rules';
      result = await rulesAnswer(req.user, question, orderId);
    }
    const order = result.calls.find((c) => c.name === 'get_order' && !c.output.error)?.output;
    const delay = result.calls.find((c) => c.name === 'classify_delay' && !c.output.error)?.output;
    return {
      answer: result.answer,
      order_id: order?.order_id ?? orderId ?? null,
      status: order?.status ?? null,
      delay: delay ?? null,
      mode,
      provider: mode === 'llm' ? provider : null,
      tool_calls: result.calls,
    };
  });

  app.get('/api/admin/delays', {
    preHandler: auth('admin'),
    schema: { tags: ['ops'], summary: 'Active orders classified by delay reason', security: [{ bearer: [] }] },
  }, async () => {
    const { rows } = await pool.query(
      "SELECT * FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY created_at LIMIT 500",
    );
    const classified = await Promise.all(rows.map(async (o) => classifyDelay(o, await delayContext(o))));
    const summary = {};
    for (const c of classified) summary[c.reason_code] = (summary[c.reason_code] || 0) + 1;
    return { summary, orders: classified.filter((c) => c.reason_code !== 'ON_TRACK' || c.late) };
  });
}

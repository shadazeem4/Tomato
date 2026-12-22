import { fail, id, object, statuses } from './contract.js';
import { finished } from './order-tools.js';

// Small local multinomial Naive Bayes model. Labels select read-only tools.
const samples = {
  get_order: [
    'where is my order', 'track my order', 'where is the rider', 'what is the status',
    'when will it arrive', 'how far away is my delivery', 'eta arrival time',
    'where is my food', 'location update', 'has my order been delivered', 'where is it'
  ],
  classify_delay: [
    'why is it late', 'why is my order late', 'why is my food delayed',
    'what is causing the delay', 'reason for delay', 'why am i still waiting',
    'why is it taking so long', 'is my delivery overdue', 'rider stuck', 'late delivery',
    'why has my order stalled', 'why is it delayed', 'why is the rider late'
  ]
};

function words(text) {
  return text.toLowerCase().match(/[a-z]+/g) ?? [];
}

const vocabulary = new Set();
const models = Object.entries(samples).map(([tool, examples]) => {
  const counts = new Map();
  const tokens = examples.flatMap(words);
  for (const token of tokens) {
    vocabulary.add(token);
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return { tool, counts, total: tokens.length };
});

function selectTool(question) {
  const tokens = words(question).filter(token => vocabulary.has(token));
  const scores = models.map(({ tool, counts, total }) => {
    let score = 0;
    for (const token of tokens) {
      score += Math.log(((counts.get(token) ?? 0) + 1) / (total + vocabulary.size));
    }
    return { tool, score };
  });
  return scores.sort((a, b) => b.score - a.score)[0].tool;
}

function describe(order) {
  if (finished(order.status)) return 'Order status: ' + order.status + '.';
  if (!order.paid) return 'PLACED. Waiting for payment confirmation.';
  if (order.status === 'PLACED') return 'PLACED. Payment confirmed, awaiting restaurant acceptance.';
  if (order.status === 'ACCEPTED') return 'ACCEPTED. The restaurant has accepted your order.';
  if (!order.rider_id) return 'READY. Waiting for a rider to accept.';
  const stage = order.status === 'READY' ? 'READY. Rider assigned.' : 'PICKED_UP. Your order is on the way.';
  if (!order.location) return stage + ' Live rider location and ETA are unavailable.';
  const { lat, lng } = order.location;
  return stage + ' Rider at ' + lat.toFixed(5) + ', ' + lng.toFixed(5) +
    '. Estimated delivery in ' + Math.ceil(order.eta_seconds / 60) + ' min.';
}

export function registerSupport(app, onRequest, tools) {
  const security = [{ bearer: [] }];
  app.post('/api/support/ask', {
    onRequest,
    schema: {
      summary: 'Ask about an order location, ETA or delay',
      security,
      body: object({ order_id: id, question: { type: 'string', minLength: 1, maxLength: 500, pattern: '\\S' } }),
      response: { 200: object({
        order_id: id, answer: { type: 'string' }, status: { type: 'string', enum: statuses },
        eta_seconds: { type: 'integer', nullable: true },
        delay_reason: { type: 'string', nullable: true },
        tool_calls: { type: 'array', items: { type: 'string' } }
      }) }
    }
  }, request => {
    const { order_id, question } = request.body;
    const calls = [];
    function invoke(name, ...args) {
      calls.push(name);
      return tools[name](...args);
    }

    // Only the authenticated request chooses the order. The model chooses the analysis.
    const order = invoke('get_order', order_id, request.user);
    let answer = describe(order);
    let delay = null;
    if (selectTool(question) === 'classify_delay') {
      delay = invoke('classify_delay', order);
      if (!finished(order.status)) {
        const evidence = delay.flagged ? 'This stage is flagged for review.' : 'No delay threshold has been reached.';
        answer = order.status + '. ' + delay.detail + ' ' + evidence + ' No further cause is confirmed.';
      }
    }
    return {
      order_id, answer, status: order.status, eta_seconds: order.eta_seconds,
      delay_reason: delay?.reason ?? null, tool_calls: calls
    };
  });

  app.get('/api/admin/orders/:id/delay', {
    onRequest,
    schema: {
      summary: 'Inspect an order delay classification for operations',
      security, params: object({ id }),
      response: { 200: object({
        order_id: id, status: { type: 'string', enum: statuses },
        reason: { type: 'string' }, elapsed_seconds: { type: 'integer' },
        flagged: { type: 'boolean' }, detail: { type: 'string' }
      }) }
    }
  }, request => {
    if (request.user.role !== 'admin') fail(403, 'FORBIDDEN', 'Admin access required.');
    const order = tools.get_order(request.params.id, request.user);
    return { order_id: order.order_id, status: order.status, ...tools.classify_delay(order) };
  });
}

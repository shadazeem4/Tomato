import { randomUUID } from 'node:crypto';
import { transaction } from './store.js';
import { amount, fail, id, object, orderResponse, point, statuses } from './contract.js';

const transitions = {
  PLACED: { ACCEPTED: 'restaurant', CANCELLED: 'customer' },
  ACCEPTED: { READY: 'restaurant', CANCELLED: 'restaurant' },
  READY: { PICKED_UP: 'rider' },
  PICKED_UP: { DELIVERED: 'rider' },
  DELIVERED: {},
  CANCELLED: {}
};

function present(row) {
  const { request_key, paid_at, drop_lat, drop_lng, ...fields } = row;
  return { ...fields, paid: paid_at !== null, delivery_location: { lat: drop_lat, lng: drop_lng } };
}

function forbidden() {
  fail(403, 'FORBIDDEN', 'You cannot perform this action.');
}

export function registerOrders(app, onRequest) {
  const db = app.db;
  const security = [{ bearer: [] }];
  const params = object({ id });
  const response = { 200: orderResponse };
  const byId = db.prepare('SELECT * FROM orders WHERE id = ?');
  const byKey = db.prepare('SELECT * FROM orders WHERE customer_id = ? AND request_key = ?');
  const restaurant = db.prepare("SELECT id FROM actors WHERE id = ? AND role = 'restaurant'");
  const insert = db.prepare(`
    INSERT INTO orders(id, customer_id, restaurant_id, total, drop_lat, drop_lng,
                       status, created_at, updated_at, request_key)
    VALUES (?, ?, ?, ?, ?, ?, 'PLACED', ?, ?, ?)
  `);
  const update = db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?');
  const enqueue = db.prepare('INSERT INTO dispatch_jobs(order_id, due_at) VALUES (?, ?)');

  function ownedOrder({ params, user }) {
    const order = byId.get(params.id);
    if (!order) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    if (user.role !== 'admin' && order[user.role + '_id'] !== user.sub) forbidden();
    return order;
  }

  app.post('/api/orders', {
    onRequest,
    schema: {
      summary: 'Place an order as a customer. Use integer minor currency units.',
      security,
      headers: {
        type: 'object', required: ['idempotency-key'],
        properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 128, pattern: '^\\S+$' } }
      },
      body: object({ restaurant_id: id, total: amount, delivery_location: point }, ['restaurant_id', 'total']),
      response: { ...response, 201: orderResponse }
    }
  }, (request, reply) => {
    if (request.user.role !== 'customer') forbidden();
    const customer = request.user.sub;
    const key = request.headers['idempotency-key'];
    const { restaurant_id, total, delivery_location } = request.body;
    return transaction(db, () => {
      const drop = delivery_location || db.prepare('SELECT lat, lng FROM actors WHERE id = ?').get(customer);
      const existing = byKey.get(customer, key);
      if (existing) {
        if (existing.restaurant_id !== restaurant_id || existing.total !== total ||
            existing.drop_lat !== drop.lat || existing.drop_lng !== drop.lng) {
          fail(409, 'KEY_CONFLICT', 'This key belongs to a different order request.');
        }
        return present(existing);
      }
      if (!restaurant.get(restaurant_id)) fail(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found.');
      const orderId = randomUUID();
      const now = Date.now();
      insert.run(orderId, customer, restaurant_id, total, drop.lat, drop.lng, now, now, key);
      reply.code(201);
      return present(byId.get(orderId));
    });
  });

  app.get('/api/orders/:id', {
    onRequest, schema: { summary: 'Read an order as a participant or admin', security, params, response }
  }, request => present(ownedOrder(request)));

  app.post('/api/orders/:id/status', {
    onRequest,
    onSend: async (request, reply) => {
      if (reply.statusCode === 200) app.refreshTracking(request.params.id);
    },
    schema: {
      summary: 'Advance or cancel an order',
      security, params, response,
      body: object({ status: { type: 'string', enum: statuses } })
    }
  }, request => transaction(db, () => {
    const order = ownedOrder(request);
    const next = request.body.status;
    const role = transitions[order.status][next];
    if (!role) fail(409, 'ILLEGAL_TRANSITION', 'Order cannot enter that status.');
    const adminCancel = next === 'CANCELLED' && request.user.role === 'admin';
    if (!adminCancel && request.user.role !== role) forbidden();
    if (next === 'ACCEPTED' && order.paid_at === null) {
      fail(409, 'PAYMENT_REQUIRED', 'Payment must succeed before acceptance.');
    }
    const now = Date.now();
    update.run(next, now, order.id);
    if (next === 'READY') enqueue.run(order.id, now);
    return present(byId.get(order.id));
  }));
}

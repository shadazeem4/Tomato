import { createHmac, timingSafeEqual } from 'node:crypto';
import { amount, fail, id, object } from './contract.js';
import { transaction } from './store.js';

function verifySignature(header, raw, secret) {
  const match = /^t=(\d{1,12}),v1=([a-fA-F0-9]{64})$/.exec(header);
  if (!match || Math.abs(Math.floor(Date.now() / 1000) - Number(match[1])) > 300) {
    fail(401, 'INVALID_SIGNATURE', 'Invalid or expired signature.');
  }
  const expected = createHmac('sha256', secret).update(match[1] + '.').update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(match[2], 'hex'))) {
    fail(401, 'INVALID_SIGNATURE', 'Invalid or expired signature.');
  }
}

export function registerPayments(app, secret) {
  const db = app.db;
  const event = db.prepare('SELECT 1 FROM payments WHERE event_id = ?');
  const lookup = db.prepare('SELECT total, status, paid_at FROM orders WHERE id = ?');
  const record = db.prepare('INSERT INTO payments(event_id,order_id,amount,received_at) VALUES (?,?,?,?)');
  const markPaid = db.prepare('UPDATE orders SET paid_at = ?, updated_at = ? WHERE id = ?');

  app.register(async payments => {
    // Verify the original bytes before parsing, only on this route.
    payments.removeContentTypeParser('application/json');
    const parse = payments.getDefaultJsonParser('error', 'error');
    payments.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, raw, done) => {
      try {
        verifySignature(req.headers['x-signature'], raw, secret);
      } catch (error) {
        return done(error);
      }
      parse(req, raw.toString('utf8'), done);
    });

    payments.post('/api/payments/webhook', {
      onSend: async (request, reply) => {
        if (reply.statusCode === 200) app.refreshTracking(request.body.data.order_id);
      },
      schema: {
        summary: 'Record a signed payment once',
        headers: {
          type: 'object', required: ['x-signature'],
          properties: { 'x-signature': { type: 'string', description: 't=<seconds>,v1=<hex HMAC-SHA256>' } }
        },
        body: object({
          id: { type: 'string', minLength: 1, maxLength: 128 },
          type: { type: 'string', enum: ['payment.succeeded'] },
          data: object({ order_id: id, amount })
        }),
        response: { 200: object({ received: { type: 'boolean' } }) }
      }
    }, request => transaction(db, () => {
      const { id: eventId, data } = request.body;
      if (event.get(eventId)) fail(409, 'REPLAY', 'Event already processed.');
      const order = lookup.get(data.order_id);
      if (!order) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
      if (order.paid_at !== null || order.status !== 'PLACED' || order.total !== data.amount) {
        fail(409, 'PAYMENT_CONFLICT', 'Order is ineligible or amount differs.');
      }
      const now = Date.now();
      record.run(eventId, data.order_id, data.amount, now);
      markPaid.run(now, now, data.order_id);
      return { received: true };
    }));
  });
}

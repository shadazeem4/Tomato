import { id, object } from './contract.js';
import { finished } from './order-tools.js';

export function registerTracking(app, onRequest, tools) {
  const groups = new Map();
  const activeOrders = app.db.prepare(`
    SELECT id FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')
  `);

  // Share a single read per watched order, including across reconnects.
  function refresh(orderId) {
    const group = groups.get(orderId);
    if (!group) return;
    try {
      const snapshot = tools.get_order(orderId, group.user);
      const data = JSON.stringify(snapshot);
      const now = Date.now();
      for (const client of group.clients) {
        const { stream } = client;
        if (stream.writableEnded || stream.destroyed) continue;
        if (now >= client.expiry || stream.writableNeedDrain) {
          stream.destroy();
          continue;
        }
        if (data !== group.previous) stream.write('data: ' + data + '\n\n');
        else if (now - group.sent >= 15000) stream.write(': heartbeat\n\n');
        if (finished(snapshot.status)) stream.end();
      }
      if (data !== group.previous || now - group.sent >= 15000) group.sent = now;
      group.previous = data;
    } catch (error) {
      app.log.error(error);
      for (const { stream } of group.clients) stream.end();
    }
  }

  // Reconcile writes from other API instances and detect silent riders.
  const timer = setInterval(() => {
    for (const orderId of groups.keys()) refresh(orderId);
  }, 1000);
  timer.unref();
  app.addHook('preClose', async () => {
    clearInterval(timer);
    for (const group of groups.values()) {
      for (const { stream } of group.clients) stream.end();
    }
    groups.clear();
  });

  app.decorate('refreshTracking', refresh);
  app.decorate('refreshRider', riderId => {
    if (!groups.size) return;
    for (const order of activeOrders.all(riderId)) refresh(order.id);
  });
  app.get('/api/orders/:id/track', {
    onRequest,
    schema: {
      summary: 'Stream current order status, rider location and delivery ETA',
      description: 'Bearer-authenticated SSE. Each data frame contains a JSON snapshot. Reconnect for current state.',
      security: [{ bearer: [] }], params: object({ id }),
      response: { 200: { description: 'Live snapshots', content: {
        'text/event-stream': { schema: { type: 'string' } }
      } } }
    }
  }, (request, reply) => {
    const orderId = request.params.id;
    const snapshot = tools.get_order(orderId, request.user);
    const data = JSON.stringify(snapshot);
    reply.hijack();
    const stream = reply.raw;
    stream.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform, private',
      'X-Accel-Buffering': 'no'
    });
    stream.write('data: ' + data + '\n\n');
    if (finished(snapshot.status)) {
      stream.end();
      return;
    }

    const group = groups.get(orderId) ?? {
      user: request.user, clients: new Set(), previous: data, sent: Date.now()
    };
    const client = { stream, expiry: request.user.exp * 1000 };
    group.clients.add(client);
    groups.set(orderId, group);
    stream.once('close', () => {
      group.clients.delete(client);
      if (!group.clients.size) groups.delete(orderId);
    });
  });
}

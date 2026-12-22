import { fail, id, object, point } from './contract.js';
import { locationWriter, offlineMs } from './locations.js';
import { transaction } from './store.js';

export function registerRiders(app, authenticate) {
  const db = app.db;
  const write = locationWriter(db);
  const security = [{ bearer: [] }];
  const params = object({ id });
  const onRequest = [authenticate, async request => {
    if (request.user.role !== 'rider' || request.user.sub !== request.params.id) {
      fail(403, 'FORBIDDEN', 'Use your own rider account.');
    }
  }];

  app.post('/api/riders/:id/location', {
    onRequest,
    schema: {
      summary: 'Update the latest rider location every five seconds',
      security, params, body: point,
      response: { 200: object({ seen_at: { type: 'integer' } }) }
    }
  }, request => {
    const result = write(request.user.sub, request.body);
    app.refreshRider(request.user.sub);
    return result;
  });

  const list = db.prepare(`
    SELECT offer_id, order_id FROM dispatch_jobs
    WHERE rider_id = ? AND due_at > ? ORDER BY due_at
  `);
  app.get('/api/riders/:id/offers', {
    onRequest,
    schema: {
      summary: 'List current delivery offers',
      security, params,
      response: { 200: object({ offers: { type: 'array', items: object({ offer_id: id, order_id: id }) } }) }
    }
  }, request => ({ offers: list.all(request.user.sub, Date.now()) }));

  const offer = db.prepare(`
    SELECT order_id FROM dispatch_jobs WHERE offer_id = ? AND rider_id = ? AND due_at > ?
  `);
  const assign = db.prepare(`
    UPDATE orders SET rider_id = $rider, updated_at = $now
    WHERE id = $order AND status = 'READY' AND rider_id IS NULL
      AND EXISTS (SELECT 1 FROM positions WHERE rider_id = $rider AND seen_at > $cutoff)
      AND (SELECT count(*) FROM orders WHERE rider_id = $rider AND status IN ('READY','PICKED_UP'))
        < (SELECT capacity FROM actors WHERE id = $rider)
  `);
  const complete = db.prepare('DELETE FROM dispatch_jobs WHERE order_id = ?');

  app.post('/api/riders/:id/offers/:offerId/accept', {
    onRequest,
    schema: {
      summary: 'Accept an offer before its 30-second deadline',
      security, params: object({ id, offerId: id }),
      response: { 200: object({ order_id: id, rider_id: id }) }
    }
  }, request => {
    const result = transaction(db, () => acceptOffer(request));
    app.refreshTracking(result.order_id);
    return result;
  });

  function acceptOffer(request) {
    // Check expiry after acquiring the lock, even if the worker is behind.
    const now = Date.now();
    const rider = request.user.sub;
    const job = offer.get(request.params.offerId, rider, now);
    if (!job) fail(409, 'OFFER_UNAVAILABLE', 'Offer expired or is no longer available.');
    const result = assign.run({ rider, order: job.order_id, now, cutoff: now - offlineMs });
    if (!result.changes) fail(409, 'ASSIGNMENT_CONFLICT', 'Check rider availability and order status.');
    complete.run(job.order_id);
    return { order_id: job.order_id, rider_id: rider };
  }
}

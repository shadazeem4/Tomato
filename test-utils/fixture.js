import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { createDispatcher } from '../src/dispatch.js';

export const env = {
  JWT_SECRET: randomBytes(32).toString('hex'),
  WEBHOOK_SECRET: randomBytes(32).toString('hex'),
  DATABASE_PATH: ':memory:'
};
export const seed = {
  riders: 1, restaurants: 2, customers: 2,
  near: { lat: 28.6, lng: 77.2 }, rider_capacity: 2
};

export async function setup(t, options = {}, path = ':memory:') {
  const app = await buildApp({ ...env, DATABASE_PATH: path, ENABLE_EVAL: 'true' });
  t.after(() => app.close());
  const response = await app.inject({ method: 'POST', url: '/api/eval/actors', payload: { ...seed, ...options } });
  assert.equal(response.statusCode, 200, response.body);
  const { customers, restaurants, riders } = response.json();
  const customer = customers[0];
  const restaurant = restaurants[0];
  const rider = riders[0];
  assert.equal(rider.capacity, options.rider_capacity ?? seed.rider_capacity);

  async function call(code, url, actor, payload, headers = {}) {
    const result = await app.inject({
      method: payload ? 'POST' : 'GET', url, payload,
      headers: { ...headers, authorization: 'Bearer ' + actor.token }
    });
    assert.equal(result.statusCode, code, result.body);
    if (code >= 400) assert.ok(result.json().error.code);
    return result.json();
  }

  const place = (code, actor = customer, total = 550) => call(code, '/api/orders', actor,
    { restaurant_id: restaurant.id, total }, { 'Idempotency-Key': 'lunch' });
  const change = (code, order, actor, status) =>
    call(code, '/api/orders/' + order.id + '/status', actor, { status });

  function pay(code, order, options = {}) {
    const timestamp = Math.floor(Date.now() / 1000) - (options.age || 0);
    const raw = JSON.stringify({
      id: options.event || 'evt1', type: 'payment.succeeded',
      data: { order_id: order.id, amount: options.amount ?? order.total }
    }, null, 2);
    const signature = createHmac('sha256', env.WEBHOOK_SECRET).update(timestamp + '.' + raw).digest('hex');
    return call(code, '/api/payments/webhook', customer, options.tamper ? raw + ' ' : raw, {
      'content-type': 'application/json', 'X-Signature': 't=' + timestamp + ',v1=' + signature
    });
  }
  async function ready(actor = customer) {
    const order = await place(201, actor);
    await pay(200, order, { event: randomUUID() });
    await change(200, order, restaurant, 'ACCEPTED');
    return change(200, order, restaurant, 'READY');
  }
  const ping = (actor, point = seed.near) => call(200, '/api/riders/' + actor.id + '/location', actor, point);
  const offers = async actor => (await call(200, '/api/riders/' + actor.id + '/offers', actor)).offers;
  const accept = (code, actor, offer) =>
    call(code, `/api/riders/${actor.id}/offers/${offer.offer_id}/accept`, actor, {});
  return {
    app, customers, customer, restaurant, restaurants, rider, riders, call, place, change, pay,
    ready, ping, offers, accept, drain: createDispatcher(app.db)
  };
}

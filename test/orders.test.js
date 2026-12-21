import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';

const env = {
  JWT_SECRET: randomBytes(32).toString('hex'),
  WEBHOOK_SECRET: randomBytes(32).toString('hex'),
  DATABASE_PATH: ':memory:'
};
const seed = {
  riders: 1, restaurants: 2, customers: 2,
  near: { lat: 28.6, lng: 77.2 }, rider_capacity: 2
};

async function setup(t) {
  const app = await buildApp({ ...env, ENABLE_EVAL: 'true' });
  t.after(() => app.close());
  const response = await app.inject({ method: 'POST', url: '/api/eval/actors', payload: seed });
  assert.equal(response.statusCode, 200, response.body);
  const { customers, restaurants, riders } = response.json();
  const customer = customers[0];
  const restaurant = restaurants[0];
  const rider = riders[0];
  assert.equal(rider.capacity, 2);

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
  return { app, customers, customer, restaurant, restaurants, rider, call, place, change, pay };
}

test('evaluation switch defaults off and OpenAPI documents the protected endpoints', async t => {
  const app = await buildApp(env);
  t.after(() => app.close());
  const result = await app.inject({ method: 'POST', url: '/api/eval/actors', payload: seed });
  assert.equal(result.statusCode, 404);
  const spec = (await app.inject('/docs/json')).json();
  assert.ok(spec.paths['/api/orders'].post.security);
  assert.ok(spec.paths['/api/payments/webhook']);
  assert.equal((await app.inject('/docs/')).statusCode, 200);
});

test('customer-scoped keys survive parallel retries and reject changed input', async t => {
  const { place, customers, customer, restaurant, rider, call, app } = await setup(t);
  const attempts = await Promise.all(Array.from({ length: 20 }, () => app.inject({
    method: 'POST', url: '/api/orders',
    headers: { authorization: 'Bearer ' + customer.token, 'idempotency-key': 'batch' },
    payload: { restaurant_id: restaurant.id, total: 550 }
  })));
  assert.equal(attempts.filter(r => r.statusCode === 201).length, 1);
  assert.equal(attempts.filter(r => r.statusCode === 200).length, 19);
  assert.equal(new Set(attempts.map(r => r.json().id)).size, 1);
  const order = await place(201);
  assert.equal((await place(200)).id, order.id);
  await place(409, customer, 551);
  assert.notEqual((await place(201, customers[1])).id, order.id);
  await place(403, rider);
  await place(400, customer, 0);
  await call(400, '/api/orders', customer, { restaurant_id: order.restaurant_id, total: 100 });
  await call(401, '/api/orders/' + order.id, { token: 'invalid' });
  await call(403, '/api/orders/' + order.id, customers[1]);
});

test('payment uses raw bytes, rejects replays and gates restaurant acceptance', async t => {
  const { customer, restaurant, restaurants, rider, place, change, pay, call } = await setup(t);
  const order = await place(201);
  await change(409, order, restaurant, 'ACCEPTED');
  await change(409, order, restaurant, 'READY');
  await pay(401, order, { tamper: true });
  await pay(401, order, { age: 400 });
  await pay(409, order, { amount: 1 });
  assert.equal((await call(200, '/api/orders/' + order.id, customer)).paid, false);
  await pay(200, order);
  await pay(409, order);
  await pay(409, order, { event: 'evt2' });
  await change(403, order, restaurants[1], 'ACCEPTED');
  await change(403, order, customer, 'ACCEPTED');
  assert.equal((await change(200, order, restaurant, 'ACCEPTED')).paid, true);
  await change(200, order, restaurant, 'READY');
  await change(403, order, rider, 'PICKED_UP');
  await change(409, order, customer, 'CANCELLED');
});

test('only an assigned rider can finish delivery and terminal states stay closed', async t => {
  const { app, restaurant, rider, place, change, pay } = await setup(t);
  const order = await place(201);
  await pay(200, order);
  await change(200, order, restaurant, 'ACCEPTED');
  await change(200, order, restaurant, 'READY');
  // Stand in for the upcoming dispatch worker.
  app.db.prepare('UPDATE orders SET rider_id = ? WHERE id = ?').run(rider.id, order.id);
  await change(409, order, rider, 'DELIVERED');
  await change(200, order, rider, 'PICKED_UP');
  await change(200, order, rider, 'DELIVERED');
  await change(409, order, rider, 'PICKED_UP');
});

test('cancellation is final and admin access requires a registered identity', async t => {
  const { app, customer, customers, restaurant, place, change, call, pay } = await setup(t);
  const order = await place(201);
  await change(200, order, customer, 'CANCELLED');
  await pay(409, order);
  const sub = randomUUID();
  const admin = { token: app.jwt.sign({ sub, role: 'admin' }, { expiresIn: '1h' }) };
  await call(401, '/api/orders/' + order.id, admin);
  app.db.prepare("INSERT INTO actors(id,role) VALUES (?, 'admin')").run(sub);
  await call(200, '/api/orders/' + order.id, admin);
  const second = await place(201, customers[1]);
  await pay(200, second);
  await change(200, second, restaurant, 'ACCEPTED');
  await change(403, second, customers[1], 'CANCELLED');
  await change(200, second, admin, 'CANCELLED');
});

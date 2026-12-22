import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { createDispatcher } from '../src/dispatch.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const env = {
  JWT_SECRET: randomBytes(32).toString('hex'),
  WEBHOOK_SECRET: randomBytes(32).toString('hex'),
  DATABASE_PATH: ':memory:'
};
const seed = {
  riders: 1, restaurants: 2, customers: 2,
  near: { lat: 28.6, lng: 77.2 }, rider_capacity: 2
};

async function setup(t, options = {}, path = ':memory:') {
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
  const { rider, ready, ping, offers, accept, drain, change } = await setup(t);
  await ping(rider);
  const order = await ready();
  assert.deepEqual(await offers(rider), []);
  drain();
  const [offer] = await offers(rider);
  await accept(200, rider, offer);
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

test('only fresh pings within 5 km qualify and timeout rotates to the next rider', async t => {
  const { app, customer, riders, call, ready, ping, offers, accept, drain } = await setup(t, { riders: 4 });
  const [near, far, stale, outside] = riders;
  const url = '/api/riders/' + near.id + '/location';
  await call(403, url, customer, seed.near);
  await call(403, url, far, seed.near);
  await call(400, url, near, { lat: 91, lng: 0 });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await ping(stale);
  t.mock.timers.tick(60_000);
  await ping(outside, { ...seed.near, lat: 28.65 });
  await ping(far, { ...seed.near, lat: 28.62 });
  await ping(near, { ...seed.near, lat: 28.7 });
  await ping(near, { ...seed.near, lat: 28.601 });
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM nearby').get().n, 4);
  const order = await ready();
  drain();
  const [first] = await offers(near);
  assert.equal(first.order_id, order.id);
  await accept(409, far, first);
  t.mock.timers.tick(29_999);
  assert.deepEqual(await offers(near), [first]);
  t.mock.timers.tick(1);
  await accept(409, near, first);
  drain();
  const [second] = await offers(far);
  assert.equal(second.order_id, order.id);
  await accept(409, near, first);
  await accept(200, far, second);
  const assigned = await call(200, '/api/orders/' + order.id, customer);
  assert.equal(assigned.rider_id, far.id);
});

test('no nearby riders leaves a retryable job and delivery frees capacity', async t => {
  const { customers, rider, ready, ping, drain, offers, accept, change } = await setup(t, { rider_capacity: 1 });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = await ready();
  await ping(rider, { ...seed.near, lat: 29 });
  drain();
  assert.deepEqual(await offers(rider), []);
  await ping(rider);
  t.mock.timers.tick(1000);
  drain();
  const [offer] = await offers(rider);
  const second = await ready(customers[1]);
  drain();
  assert.deepEqual(await offers(rider), [offer]);
  await accept(200, rider, offer);
  await change(200, first, rider, 'PICKED_UP');
  t.mock.timers.tick(1000);
  drain();
  assert.deepEqual(await offers(rider), []);
  await change(200, first, rider, 'DELIVERED');
  t.mock.timers.tick(1000);
  drain();
  assert.equal((await offers(rider))[0].order_id, second.id);
});

test('two dispatch workers share durable jobs and racing accepts have one winner', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tomato-'));
  const path = join(directory, 'race.sqlite');
  const { app, rider, customers, ready, ping, offers } = await setup(t, { rider_capacity: 1 }, path);
  await ping(rider);
  await Promise.all(customers.map(ready));
  const peer = await buildApp({ ...env, DATABASE_PATH: path });
  t.after(async () => {
    await peer.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const urls = await Promise.all([app, peer].map(server => server.listen({ port: 0, host: '127.0.0.1' })));
  const deadline = Date.now() + 5000;
  while (!(await offers(rider)).length && Date.now() < deadline) await delay(25);
  const available = await offers(rider);
  assert.equal(available.length, 1);
  const [offer] = available;
  const endpoint = `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`;
  const results = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    const response = await fetch(urls[i % 2] + endpoint, {
      method: 'POST', headers: { authorization: 'Bearer ' + rider.token }
    });
    await response.json();
    return response.status;
  }));
  assert.equal(results.filter(code => code === 200).length, 1);
  assert.equal(results.filter(code => code === 409).length, 19);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM orders WHERE rider_id = ?').get(rider.id).n, 1);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM dispatch_jobs').get().n, 1);
});

test('100 riders handle a 300-order burst in two waves without exceeding capacity', async t => {
  const { app, customers, riders, ready, ping, offers, accept, change, drain } =
    await setup(t, { customers: 300, riders: 100 });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await Promise.all(riders.map((rider, i) => ping(rider, { ...seed.near, lat: 28.6 + i / 10000 })));
  const orders = await Promise.all(customers.map(ready));
  const assigned = new Set();
  for (const expected of [200, 100]) {
    for (let i = 0; i < Math.ceil((orders.length - assigned.size) / 25); i++) drain();
    const wave = [];
    for (const rider of riders) {
      const pending = await offers(rider);
      assert.ok(pending.length <= rider.capacity);
      for (const offer of pending) {
        assert.ok(!assigned.has(offer.order_id));
        assigned.add(offer.order_id);
        wave.push({ rider, offer });
      }
    }
    assert.equal(wave.length, expected);
    await Promise.all(wave.map(({ rider, offer }) => accept(200, rider, offer)));
    const peak = app.db.prepare(`
      SELECT max(n) AS n FROM (
        SELECT count(*) AS n FROM orders WHERE status = 'READY' GROUP BY rider_id
        HAVING rider_id IS NOT NULL
      )
    `).get();
    assert.ok(peak.n <= 2);
    await Promise.all(wave.map(async ({ rider, offer }) => {
      const order = { id: offer.order_id };
      await change(200, order, rider, 'PICKED_UP');
      await change(200, order, rider, 'DELIVERED');
    }));
    t.mock.timers.tick(1000);
  }
  assert.deepEqual(assigned, new Set(orders.map(order => order.id)));
});

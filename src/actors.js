import { randomUUID } from 'node:crypto';
import { fail, object, point, id } from './contract.js';
import { transaction } from './store.js';

export function requireUser(app) {
  const actor = app.db.prepare('SELECT role FROM actors WHERE id = ?');
  return async request => {
    try {
      await request.jwtVerify();
    } catch {
      fail(401, 'UNAUTHORIZED', 'Supply a valid bearer token.');
    }
    const { sub, role } = request.user;
    if (!sub || !role || actor.get(sub)?.role !== role) {
      fail(401, 'UNAUTHORIZED', 'Unknown actor or invalid role.');
    }
  };
}

export function registerEvaluation(app) {
  const count = { type: 'integer', minimum: 0, maximum: 1000 };
  const capacity = { type: 'integer', minimum: 1, maximum: 10 };
  const credentials = { id, token: { type: 'string' } };
  const list = properties => ({ type: 'array', items: object(properties) });
  const insert = app.db.prepare('INSERT INTO actors(id,role,lat,lng,capacity) VALUES (?,?,?,?,?)');

  app.post('/api/eval/actors', {
    schema: {
      summary: 'Create test actors and issue 24-hour JWTs',
      body: object({ riders: count, restaurants: count, customers: count, near: point, rider_capacity: capacity }),
      response: { 200: object({
        riders: list({ ...credentials, capacity }),
        restaurants: list(credentials),
        customers: list(credentials)
      }) }
    }
  }, request => transaction(app.db, () => {
    const { riders, restaurants, customers, near, rider_capacity } = request.body;

    // Seed coordinates are separate from live rider pings.
    function create(role, size) {
      return Array.from({ length: size }, () => {
        const sub = randomUUID();
        const limit = role === 'rider' ? rider_capacity : null;
        insert.run(sub, role, near.lat, near.lng, limit);
        const token = app.jwt.sign({ sub, role }, { expiresIn: '24h' });
        return limit ? { id: sub, token, capacity: limit } : { id: sub, token };
      });
    }

    return {
      riders: create('rider', riders),
      restaurants: create('restaurant', restaurants),
      customers: create('customer', customers)
    };
  }));
}

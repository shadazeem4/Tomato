import { randomUUID } from 'node:crypto';
import { transaction } from './store.js';
import { nearestRider } from './locations.js';

const offerMs = 30_000;
const retryMs = 1000;

export function createDispatcher(db, radiusKm = 5) {
  const nearest = nearestRider(db, radiusKm);
  const due = db.prepare('SELECT 1 FROM dispatch_jobs WHERE due_at <= ? LIMIT 1');
  const next = db.prepare(`
    SELECT j.order_id, r.lat, r.lng FROM dispatch_jobs j
    JOIN orders o ON o.id = j.order_id
    JOIN actors r ON r.id = o.restaurant_id
    WHERE j.due_at <= ? ORDER BY j.due_at LIMIT 1
  `);
  const schedule = db.prepare(`
    UPDATE dispatch_jobs SET offer_id = ?, rider_id = ?, due_at = ? WHERE order_id = ?
  `);
  const remember = db.prepare(`
    INSERT INTO attempts(order_id, rider_id, offered_at) VALUES (?, ?, ?)
    ON CONFLICT(order_id, rider_id) DO UPDATE SET offered_at = excluded.offered_at
  `);

  // Re-read the job under the write lock in case another worker took it.
  function processOne() {
    const now = Date.now();
    const job = next.get(now);
    if (!job) return false;
    const rider = nearest(job, now);
    if (rider) {
      const issued = Date.now();
      schedule.run(randomUUID(), rider, issued + offerMs, job.order_id);
      remember.run(job.order_id, rider, issued);
    } else {
      schedule.run(null, null, now + retryMs, job.order_id);
    }
    return true;
  }

  return function drain() {
    if (!due.get(Date.now())) return;
    for (let count = 0; count < 25; count++) {
      if (!transaction(db, processOne)) break;
    }
  };
}

export function startDispatcher(db) {
  const drain = createDispatcher(db);
  const timer = setInterval(() => {
    try {
      drain();
    } catch (error) {
      // Rollback leaves the job available on the next tick.
      console.error('Dispatch failed', error);
    }
  }, 100);
  return () => clearInterval(timer);
}

import { DatabaseSync } from 'node:sqlite';

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS actors (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK(role IN ('customer','restaurant','rider','admin')),
      lat REAL,
      lng REAL,
      capacity INTEGER
    ) STRICT;

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES actors(id),
      restaurant_id TEXT NOT NULL REFERENCES actors(id),
      rider_id TEXT REFERENCES actors(id),
      total INTEGER NOT NULL CHECK(total > 0),
      drop_lat REAL NOT NULL,
      drop_lng REAL NOT NULL,
      status TEXT NOT NULL CHECK(status IN
        ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
      paid_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      request_key TEXT NOT NULL,
      UNIQUE(customer_id, request_key)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS payments (
      event_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
      amount INTEGER NOT NULL,
      received_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS positions (
      position_id INTEGER PRIMARY KEY,
      rider_id TEXT UNIQUE NOT NULL REFERENCES actors(id),
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      seen_at INTEGER NOT NULL
    ) STRICT;
    CREATE VIRTUAL TABLE IF NOT EXISTS nearby USING rtree(
      position_id, min_x, max_x, min_y, max_y, min_z, max_z
    );

    -- One job per unassigned order. A pending offer sleeps until its deadline.
    CREATE TABLE IF NOT EXISTS dispatch_jobs (
      order_id TEXT PRIMARY KEY REFERENCES orders(id),
      due_at INTEGER NOT NULL,
      offer_id TEXT UNIQUE,
      rider_id TEXT REFERENCES actors(id),
      CHECK ((offer_id IS NULL) = (rider_id IS NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS jobs_due ON dispatch_jobs(due_at);
    CREATE INDEX IF NOT EXISTS reservations ON dispatch_jobs(rider_id, due_at);
    CREATE INDEX IF NOT EXISTS rider_load ON orders(rider_id, status);
    CREATE TABLE IF NOT EXISTS attempts (
      order_id TEXT NOT NULL REFERENCES dispatch_jobs(order_id) ON DELETE CASCADE,
      rider_id TEXT NOT NULL REFERENCES actors(id),
      offered_at INTEGER NOT NULL,
      PRIMARY KEY(order_id, rider_id)
    ) STRICT;

    -- Recover unassigned READY orders from databases created before dispatch.
    INSERT OR IGNORE INTO dispatch_jobs(order_id, due_at)
      SELECT id, updated_at FROM orders WHERE status = 'READY' AND rider_id IS NULL;
  `);
  return db;
}

// Keep reads and writes together. Callbacks must be synchronous.
export function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

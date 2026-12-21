import { DatabaseSync } from 'node:sqlite';

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 3000;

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

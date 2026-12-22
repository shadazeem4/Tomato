import { transaction } from './store.js';

export const offlineMs = 60_000;
const earthKm = 6371;
const radians = Math.PI / 180;

// Unit sphere coordinates keep the search box continuous across longitude ±180.
function xyz(lat, lng) {
  const horizontal = Math.cos(lat * radians);
  return [
    horizontal * Math.cos(lng * radians),
    horizontal * Math.sin(lng * radians),
    Math.sin(lat * radians)
  ];
}

export function distanceKm(from, to) {
  const [x, y, z] = xyz(from.lat, from.lng);
  const [tx, ty, tz] = xyz(to.lat, to.lng);
  const chord = Math.hypot(x - tx, y - ty, z - tz);
  return 2 * earthKm * Math.asin(Math.min(chord / 2, 1));
}

export function locationWriter(db) {
  const upsert = db.prepare(`
    INSERT INTO positions(rider_id, lat, lng, seen_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(rider_id) DO UPDATE SET
      lat = excluded.lat, lng = excluded.lng, seen_at = excluded.seen_at
    RETURNING position_id
  `);
  const index = db.prepare('INSERT OR REPLACE INTO nearby VALUES (?, ?, ?, ?, ?, ?, ?)');
  return (riderId, { lat, lng }) => transaction(db, () => {
    const now = Date.now();
    const { position_id } = upsert.get(riderId, lat, lng, now);
    const [x, y, z] = xyz(lat, lng);
    index.run(position_id, x, x, y, y, z, z);
    return { seen_at: now };
  });
}

export function nearestRider(db, radiusKm) {
  const chord = 2 * Math.sin(radiusKm / (2 * earthKm));
  const candidates = db.prepare(`
    SELECT p.rider_id, p.lat, p.lng, a.offered_at
    FROM nearby n CROSS JOIN positions p ON p.position_id = n.position_id
    JOIN actors r ON r.id = p.rider_id
    LEFT JOIN attempts a ON a.order_id = $order AND a.rider_id = p.rider_id
    WHERE n.min_x <= $x + $span AND n.max_x >= $x - $span
      AND n.min_y <= $y + $span AND n.max_y >= $y - $span
      AND n.min_z <= $z + $span AND n.max_z >= $z - $span
      AND p.seen_at > $cutoff
      AND r.capacity > (
        SELECT count(*) FROM orders WHERE rider_id = p.rider_id AND status IN ('READY','PICKED_UP')
      ) + (
        SELECT count(*) FROM dispatch_jobs WHERE rider_id = p.rider_id AND due_at > $now
      )
  `);

  return (job, now) => {
    const [x, y, z] = xyz(job.lat, job.lng);
    const rows = candidates.iterate({
      x, y, z, span: chord, order: job.order_id, now, cutoff: now - offlineMs
    });
    let best;
    for (const row of rows) {
      // Exact chord distance preserves great-circle ordering inside the index box.
      const [rx, ry, rz] = xyz(row.lat, row.lng);
      const distance = Math.hypot(rx - x, ry - y, rz - z);
      if (distance > chord) continue;
      const last = row.offered_at ?? -1;
      if (!best || last < best.last || (last === best.last && distance < best.distance)) {
        best = { rider: row.rider_id, distance, last };
      }
    }
    return best?.rider;
  };
}

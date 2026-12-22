import { fail } from './contract.js';
import { distanceKm, offlineMs } from './locations.js';

export function finished(status) {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

// Before pickup, include the trip to the kitchen and a two-minute handoff.
function deliverySeconds(row, position) {
  if (row.status === 'DELIVERED') return 0;
  if (!position) return null;
  const restaurant = { lat: row.restaurant_lat, lng: row.restaurant_lng };
  const drop = { lat: row.drop_lat, lng: row.drop_lng };
  const collected = row.status === 'PICKED_UP';
  const km = collected ? distanceKm(position, drop)
    : distanceKm(position, restaurant) + distanceKm(restaurant, drop);
  const travel = Math.ceil(km * 1.25 / 20 * 3600);
  return Math.max(60, travel + (collected ? 0 : 120));
}

export function createOrderTools(db) {
  // Read one consistent snapshot even if a rider pings during the request.
  const lookup = db.prepare(`
    SELECT o.id, o.status, o.customer_id, o.paid_at, o.rider_id, o.updated_at,
           o.drop_lat, o.drop_lng, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
           p.lat, p.lng, p.seen_at
    FROM orders o JOIN actors r ON r.id = o.restaurant_id
    LEFT JOIN positions p ON p.rider_id = o.rider_id
    WHERE o.id = ?
  `);

  function getOrder(orderId, user) {
    const row = lookup.get(orderId);
    if (!row) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    if (user.role !== 'admin' && (user.role !== 'customer' || user.sub !== row.customer_id)) {
      fail(403, 'FORBIDDEN', 'Only the customer or an admin may access this order.');
    }
    const live = !finished(row.status) && row.seen_at !== null && row.seen_at > Date.now() - offlineMs;
    const location = live ? { lat: row.lat, lng: row.lng, seen_at: row.seen_at } : null;
    return {
      order_id: row.id, status: row.status, paid: row.paid_at !== null,
      updated_at: row.updated_at, rider_id: row.rider_id, location,
      eta_seconds: deliverySeconds(row, location)
    };
  }

  return { get_order: getOrder, classify_delay: classifyDelay };
}

// Report observable stages and stale telemetry. Outside causes require evidence.
function classifyDelay(order) {
  const elapsed = Math.max(0, Math.floor((Date.now() - order.updated_at) / 1000));
  function stage(reason, threshold, detail) {
    return { reason, elapsed_seconds: elapsed, flagged: elapsed >= threshold, detail };
  }
  if (finished(order.status)) return stage('CLOSED', Infinity, 'The order is closed.');
  if (!order.paid) return stage('PAYMENT_PENDING', 300, 'Payment confirmation is pending.');
  if (order.status === 'PLACED') return stage('RESTAURANT_PENDING', 300, 'Restaurant acceptance is pending.');
  if (order.status === 'ACCEPTED') return stage('PREPARATION', 1200, 'The restaurant has yet to mark the food ready.');
  if (!order.rider_id) return stage('DISPATCH', 30, 'The order is ready and awaiting a rider.');
  if (!order.location) return stage('RIDER_OFFLINE', 0, 'A fresh rider location is unavailable.');
  if (order.status === 'READY') return stage('PICKUP', 600, 'A rider is assigned and pickup is pending.');
  return stage('IN_TRANSIT', 1800, 'The rider has picked up the order.');
}

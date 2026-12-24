package live.tomato;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import java.time.Clock;

@Service
class OrderTools {
    private final JdbcTemplate db;
    private final Clock clock;

    OrderTools(JdbcTemplate db, Clock clock) {
        this.db = db;
        this.clock = clock;
    }

    record Location(double lat, double lng, long seen_at) {}
    record Snapshot(String order_id, String status, boolean paid, long updated_at, String rider_id,
                    Location location, Long eta_seconds, Point pickup, Point delivery_location) {
        boolean finished() {
            return status.equals("DELIVERED") || status.equals("CANCELLED");
        }
    }

    // A single join keeps the displayed location and ETA consistent.
    Snapshot getOrder(String id, Actor actor) {
        long cutoff = clock.millis() - Riders.OFFLINE_MS;
        return db.query("""
                SELECT o.*,r.lat AS restaurant_lat,r.lng AS restaurant_lng,p.lat,p.lng,p.seen_at,
                       prior.drop_lat AS via_lat,prior.drop_lng AS via_lng
                FROM orders o JOIN actors r ON r.id=o.restaurant_id
                LEFT JOIN positions p ON p.rider_id=o.rider_id
                LEFT JOIN route_stops stop ON stop.order_id=o.id AND stop.sequence=2
                LEFT JOIN route_stops first ON first.route_id=stop.route_id AND first.sequence=1
                LEFT JOIN orders prior ON prior.id=first.order_id AND prior.status IN ('READY','PICKED_UP')
                WHERE o.id=?
                """, (rs, i) -> {
            if (!actor.role().equals("admin") && !(actor.role().equals("customer")
                    && actor.id().equals(rs.getString("customer_id")))) throw ApiError.forbidden();
            String status = rs.getString("status");
            Location location = null;
            Long eta = null;
            Point restaurant = new Point(rs.getDouble("restaurant_lat"), rs.getDouble("restaurant_lng"));
            Point drop = new Point(rs.getDouble("drop_lat"), rs.getDouble("drop_lng"));
            if (status.equals("DELIVERED")) {
                eta = 0L;
            } else if (!status.equals("CANCELLED") && rs.getLong("seen_at") > cutoff) {
                location = new Location(rs.getDouble("lat"), rs.getDouble("lng"), rs.getLong("seen_at"));
                Point via = rs.getObject("via_lat") == null ? null :
                        new Point(rs.getDouble("via_lat"), rs.getDouble("via_lng"));
                eta = deliverySeconds(new Point(location.lat, location.lng), restaurant, drop, via, status);
            }
            return new Snapshot(id, status, rs.getObject("paid_at") != null, rs.getLong("updated_at"),
                    rs.getString("rider_id"), location, eta, restaurant, drop);
        }, id).stream().findFirst().orElseThrow(() -> new ApiError(404, "ORDER_NOT_FOUND", "Order not found."));
    }

    private long deliverySeconds(Point rider, Point kitchen, Point drop, Point via, String status) {
        boolean collected = status.equals("PICKED_UP");
        Point start = collected ? rider : kitchen;
        double km = via == null ? start.distanceKm(drop) : start.distanceKm(via) + via.distanceKm(drop);
        if (!collected) km += rider.distanceKm(kitchen);
        // Approximate road distance at 20 km/h plus a two-minute handoff.
        long travel = (long) Math.ceil(km * 1.25 / 20 * 3600);
        return Math.max(60, travel + (collected ? 0 : 120) + (via == null ? 0 : 60));
    }

    record Delay(String order_id, String status, String reason, long elapsed_seconds, boolean flagged, String detail) {}

    Delay classifyDelay(Snapshot order) {
        long elapsed = Math.max(0, (clock.millis() - order.updated_at) / 1000);
        Stage stage = stage(order);
        return new Delay(order.order_id, order.status, stage.name(), elapsed, elapsed >= stage.threshold, stage.detail);
    }

    private enum Stage {
        CLOSED(Long.MAX_VALUE, "The order is closed."),
        PAYMENT_PENDING(300, "Payment confirmation is pending."),
        RESTAURANT_PENDING(300, "Restaurant acceptance is pending."),
        PREPARATION(1200, "The restaurant has yet to mark the food ready."),
        DISPATCH(30, "The order is ready and awaiting a rider."),
        RIDER_OFFLINE(0, "A fresh rider location is unavailable."),
        PICKUP(600, "A rider is assigned and pickup is pending."),
        IN_TRANSIT(1800, "The rider has picked up the order.");

        final long threshold;
        final String detail;

        Stage(long threshold, String detail) {
            this.threshold = threshold;
            this.detail = detail;
        }
    }

    private Stage stage(Snapshot order) {
        if (order.finished()) return Stage.CLOSED;
        if (!order.paid) return Stage.PAYMENT_PENDING;
        if (order.status.equals("PLACED")) return Stage.RESTAURANT_PENDING;
        if (order.status.equals("ACCEPTED")) return Stage.PREPARATION;
        if (order.rider_id == null) return Stage.DISPATCH;
        if (order.location == null) return Stage.RIDER_OFFLINE;
        return order.status.equals("READY") ? Stage.PICKUP : Stage.IN_TRANSIT;
    }
}

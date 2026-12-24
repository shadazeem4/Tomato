package live.tomato;

import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.Comparator;
import java.util.UUID;

@Component
@Profile("!admin")
class Dispatch {
    private final JdbcTemplate db;
    private final TransactionTemplate transactions;
    private final Clock clock;

    Dispatch(JdbcTemplate db, TransactionTemplate transactions, Clock clock) {
        this.db = db;
        this.transactions = transactions;
        this.clock = clock;
    }

    record Job(String order, String restaurantId, Point restaurant, long readyAt) {}
    record Candidate(String rider, long previous, double distance) {}

    // Expand only for backed-up kitchens or a job waiting at least one minute.
    private double radiusKm(Job job, long now) {
        if (now - job.readyAt >= 60_000) return 8;
        int waiting = db.queryForObject("""
                SELECT count(*) FROM (
                    SELECT 1 FROM orders o JOIN dispatch_jobs j ON j.order_id=o.id
                    WHERE o.restaurant_id=? AND o.status='READY' AND o.rider_id IS NULL
                      AND (j.rider_id IS NULL OR j.due_at<=?) LIMIT 3
                )
                """, Integer.class, job.restaurantId, now);
        return waiting >= 3 ? 8 : 5;
    }

    // The R-tree narrows the box. Exact chord distance filters its corners.
    private Candidate nearest(Job job, long now) {
        var center = job.restaurant.vector();
        double span = 2 * Math.sin(radiusKm(job, now) / (2 * Point.EARTH_KM));
        var candidates = db.query("""
                SELECT p.rider_id,p.lat,p.lng,coalesce(a.offered_at,-1) AS previous
                FROM nearby n CROSS JOIN positions p ON p.position_id=n.position_id
                JOIN actors r ON r.id=p.rider_id
                LEFT JOIN attempts a ON a.order_id=? AND a.rider_id=p.rider_id
                WHERE n.min_x<=? AND n.max_x>=? AND n.min_y<=? AND n.max_y>=?
                  AND n.min_z<=? AND n.max_z>=? AND p.seen_at>?
                  AND r.capacity > (
                    SELECT count(*) FROM orders WHERE rider_id=p.rider_id AND status IN ('READY','PICKED_UP')
                  ) + (
                    SELECT count(*) FROM dispatch_jobs WHERE rider_id=p.rider_id AND due_at>?
                  )
                """, (rs, index) -> {
            Point point = new Point(rs.getDouble("lat"), rs.getDouble("lng"));
            return new Candidate(rs.getString("rider_id"), rs.getLong("previous"), center.chord(point.vector()));
        }, job.order, center.x() + span, center.x() - span, center.y() + span, center.y() - span,
                center.z() + span, center.z() - span, now - Riders.OFFLINE_MS, now);
        return candidates.stream().filter(c -> c.distance <= span)
                .min(Comparator.comparingLong(Candidate::previous).thenComparingDouble(Candidate::distance))
                .orElse(null);
    }

    // Always select the next job again under the lock when workers compete.
    private boolean processOne() {
        long now = clock.millis();
        var jobs = db.query("""
                SELECT j.order_id,r.id,r.lat,r.lng,o.updated_at FROM dispatch_jobs j
                JOIN orders o ON o.id=j.order_id JOIN actors r ON r.id=o.restaurant_id
                WHERE j.due_at<=? ORDER BY j.due_at LIMIT 1
                """, (rs, i) -> new Job(rs.getString(1), rs.getString(2),
                        new Point(rs.getDouble(3), rs.getDouble(4)), rs.getLong(5)), now);
        if (jobs.isEmpty()) return false;
        Job job = jobs.get(0);
        Candidate candidate = nearest(job, now);
        if (candidate == null) {
            db.update("UPDATE dispatch_jobs SET offer_id=NULL,rider_id=NULL,due_at=? WHERE order_id=?",
                    now + 1000, job.order);
        } else {
            long issued = clock.millis();
            db.update("UPDATE dispatch_jobs SET offer_id=?,rider_id=?,due_at=? WHERE order_id=?",
                    UUID.randomUUID().toString(), candidate.rider, issued + 30_000, job.order);
            db.update("""
                    INSERT INTO attempts(order_id,rider_id,offered_at) VALUES (?,?,?)
                    ON CONFLICT(order_id,rider_id) DO UPDATE SET offered_at=excluded.offered_at
                    """, job.order, candidate.rider, issued);
        }
        return true;
    }

    @Scheduled(fixedDelay = 100, initialDelayString = "${dispatch.initial-delay:0}")
    void drain() {
        if (!db.queryForObject("SELECT EXISTS(SELECT 1 FROM dispatch_jobs WHERE due_at<=?)",
                Boolean.class, clock.millis())) return;
        for (int i = 0; i < 25; i++) {
            if (!Boolean.TRUE.equals(transactions.execute(tx -> processOne()))) break;
        }
    }
}

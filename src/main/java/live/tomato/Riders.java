package live.tomato;

import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import jakarta.validation.Valid;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;

record RiderMoved(String id) {}

@RestController
@RequestMapping("/api/riders/{id}")
@SecurityRequirement(name = "bearer")
class Riders {
    static final long OFFLINE_MS = 60_000;
    private final JdbcTemplate db;
    private final Clock clock;
    private final ApplicationEventPublisher events;
    private final Routes routes;

    Riders(JdbcTemplate db, Clock clock, ApplicationEventPublisher events, Routes routes) {
        this.db = db;
        this.clock = clock;
        this.events = events;
        this.routes = routes;
    }

    @PostMapping("/location")
    @Transactional
    public Map<String, Long> ping(@RequestAttribute Actor actor, @PathVariable UUID id,
                                  @Valid @RequestBody Point point) {
        actor.requireRider(id);
        long now = clock.millis();
        Long key = db.queryForObject("""
                INSERT INTO positions(rider_id,lat,lng,seen_at) VALUES (?,?,?,?)
                ON CONFLICT(rider_id) DO UPDATE SET
                  lat=excluded.lat,lng=excluded.lng,seen_at=excluded.seen_at
                RETURNING position_id
                """, Long.class, actor.id(), point.lat(), point.lng(), now);
        var v = point.vector();
        db.update("INSERT OR REPLACE INTO nearby VALUES (?,?,?,?,?,?,?)",
                key, v.x(), v.x(), v.y(), v.y(), v.z(), v.z());
        events.publishEvent(new RiderMoved(actor.id()));
        return Map.of("seen_at", now);
    }

    record Offer(String offer_id, String order_id) {}

    @GetMapping("/offers")
    public Map<String, List<Offer>> list(@RequestAttribute Actor actor, @PathVariable UUID id) {
        actor.requireRider(id);
        var offers = db.query("""
                SELECT offer_id,order_id FROM dispatch_jobs
                WHERE rider_id=? AND due_at>? ORDER BY due_at
                """, (rs, i) -> new Offer(rs.getString(1), rs.getString(2)), actor.id(), clock.millis());
        return Map.of("offers", offers);
    }

    @PostMapping("/offers/{offerId}/accept")
    @Transactional
    public Map<String, String> accept(@RequestAttribute Actor actor, @PathVariable UUID id,
                                       @PathVariable UUID offerId) {
        actor.requireRider(id);
        // IMMEDIATE takes the writer lock before the deadline check.
        long now = clock.millis();
        String rider = actor.id();
        String order = db.queryForList("""
                SELECT order_id FROM dispatch_jobs WHERE offer_id=? AND rider_id=? AND due_at>?
                """, String.class, offerId.toString(), rider, now).stream().findFirst()
                .orElseThrow(() -> ApiError.conflict("OFFER_UNAVAILABLE", "Offer expired or no longer available."));
        int updated = db.update("""
                UPDATE orders SET rider_id=?,updated_at=?
                WHERE id=? AND status='READY' AND rider_id IS NULL
                  AND EXISTS (SELECT 1 FROM positions WHERE rider_id=? AND seen_at>?)
                  AND (SELECT count(*) FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP'))
                    < (SELECT capacity FROM actors WHERE id=?)
                """, rider, now, order, rider, now - OFFLINE_MS, rider, rider);
        if (updated != 1) throw ApiError.conflict("ASSIGNMENT_CONFLICT", "Check rider availability and order status.");
        db.update("DELETE FROM dispatch_jobs WHERE order_id=?", order);
        routes.pair(order, rider).ifPresent(partner -> events.publishEvent(new OrderChanged(partner)));
        events.publishEvent(new OrderChanged(order));
        return Map.of("order_id", order, "rider_id", rider);
    }
}

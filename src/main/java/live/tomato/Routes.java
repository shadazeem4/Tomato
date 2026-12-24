package live.tomato;

import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.*;

import java.util.*;

@RestController
@SecurityRequirement(name = "bearer")
class Routes {
    private final JdbcTemplate db;

    Routes(JdbcTemplate db) {
        this.db = db;
    }

    record Stop(String order_id, String status, Point delivery_location) {}
    record Route(String route_id, Point pickup, List<Stop> stops) {}
    private record Delivery(String id, Point drop, Point pickup) {}

    // Called inside the acceptance transaction. The shorter of the two routes
    // visits the drop closest to the shared kitchen first.
    Optional<String> pair(String order, String rider) {
        var candidates = db.query("""
                SELECT o.id,o.drop_lat,o.drop_lng,r.lat,r.lng
                FROM orders o JOIN actors r ON r.id=o.restaurant_id
                WHERE o.rider_id=? AND o.status='READY'
                  AND o.restaurant_id=(SELECT restaurant_id FROM orders WHERE id=?)
                  AND NOT EXISTS (SELECT 1 FROM route_stops s WHERE s.order_id=o.id)
                ORDER BY o.id=? DESC, o.updated_at
                """, (rs, i) -> new Delivery(rs.getString(1), new Point(rs.getDouble(2), rs.getDouble(3)),
                new Point(rs.getDouble(4), rs.getDouble(5))), rider, order, order);
        if (candidates.size() < 2) return Optional.empty();
        Delivery current = candidates.get(0);
        Delivery partner = candidates.stream().skip(1)
                .min(Comparator.comparingDouble(d -> current.drop.distanceKm(d.drop))).orElseThrow();
        if (current.drop.distanceKm(partner.drop) > 1.5) return Optional.empty();

        int sequence = current.pickup.distanceKm(current.drop) < partner.pickup.distanceKm(partner.drop) ? 1 : 2;
        String route = UUID.randomUUID().toString();
        db.update("INSERT INTO route_stops(order_id,route_id,sequence) VALUES (?,?,?),(?,?,?)",
                order, route, sequence, partner.id, route, 3 - sequence);
        return Optional.of(partner.id);
    }

    @GetMapping("/api/riders/{id}/route")
    public Map<String, Collection<Route>> active(@RequestAttribute Actor actor, @PathVariable UUID id) {
        actor.requireRider(id);
        Map<String, Route> routes = new LinkedHashMap<>();
        db.query("""
                SELECT coalesce(s.route_id,o.id) AS route, o.id,o.status,o.drop_lat,o.drop_lng,r.lat,r.lng
                FROM orders o JOIN actors r ON r.id=o.restaurant_id
                LEFT JOIN route_stops s ON s.order_id=o.id
                WHERE o.rider_id=? AND o.status IN ('READY','PICKED_UP')
                ORDER BY route,s.sequence
                """, rs -> {
            String route = rs.getString("route");
            Point pickup = new Point(rs.getDouble("lat"), rs.getDouble("lng"));
            Point drop = new Point(rs.getDouble("drop_lat"), rs.getDouble("drop_lng"));
            routes.computeIfAbsent(route, key -> new Route(key, pickup, new ArrayList<>()))
                    .stops.add(new Stop(rs.getString("id"), rs.getString("status"), drop));
        }, actor.id());
        return Map.of("routes", routes.values());
    }
}

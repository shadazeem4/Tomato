package live.tomato;

import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;

import java.time.Clock;
import java.util.UUID;

record OrderChanged(String id) {}

@RestController
@RequestMapping("/api/orders")
@SecurityRequirement(name = "bearer")
class Orders {
    private final JdbcTemplate db;
    private final Clock clock;
    private final ApplicationEventPublisher events;

    Orders(JdbcTemplate db, Clock clock, ApplicationEventPublisher events) {
        this.db = db;
        this.clock = clock;
        this.events = events;
    }

    enum Status { PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED }
    record Create(@NotNull UUID restaurant_id, @NotNull @Positive @Max(9007199254740991L) Long total,
                  @Valid Point delivery_location) {}
    record Change(@NotNull Status status) {}
    record Order(String id, String customer_id, String restaurant_id, String rider_id, Status status,
                 long total, boolean paid, Point delivery_location, long created_at, long updated_at) {}

    private static final RowMapper<Order> ROW = (rs, i) -> new Order(
            rs.getString("id"), rs.getString("customer_id"), rs.getString("restaurant_id"),
            rs.getString("rider_id"), Status.valueOf(rs.getString("status")), rs.getLong("total"),
            rs.getObject("paid_at") != null, new Point(rs.getDouble("drop_lat"), rs.getDouble("drop_lng")),
            rs.getLong("created_at"), rs.getLong("updated_at"));

    private Order load(String id) {
        return db.query("SELECT * FROM orders WHERE id=?", ROW, id).stream().findFirst()
                .orElseThrow(() -> new ApiError(404, "ORDER_NOT_FOUND", "Order not found."));
    }

    @PostMapping
    @Transactional
    public ResponseEntity<Order> place(@RequestAttribute Actor actor, @Valid @RequestBody Create body,
                                       @RequestHeader("Idempotency-Key") String key) {
        actor.require("customer");
        if (!key.matches("\\S{1,128}")) throw ApiError.invalid();
        String restaurant = body.restaurant_id.toString();
        Point drop = body.delivery_location;
        if (drop == null) {
            drop = db.queryForObject("SELECT lat,lng FROM actors WHERE id=?",
                    (rs, i) -> new Point(rs.getDouble(1), rs.getDouble(2)), actor.id());
        }

        var matches = db.query("SELECT * FROM orders WHERE customer_id=? AND request_key=?", ROW, actor.id(), key);
        if (!matches.isEmpty()) {
            Order previous = matches.get(0);
            if (!previous.restaurant_id.equals(restaurant) || previous.total != body.total
                    || !previous.delivery_location.equals(drop)) {
                throw ApiError.conflict("KEY_CONFLICT", "This key belongs to a different order request.");
            }
            return ResponseEntity.ok(previous);
        }
        if (!db.queryForObject("SELECT EXISTS(SELECT 1 FROM actors WHERE id=? AND role='restaurant')",
                Boolean.class, restaurant)) {
            throw new ApiError(404, "RESTAURANT_NOT_FOUND", "Restaurant not found.");
        }
        String id = UUID.randomUUID().toString();
        long now = clock.millis();
        db.update("""
                INSERT INTO orders(id,customer_id,restaurant_id,total,drop_lat,drop_lng,
                                   status,created_at,updated_at,request_key)
                VALUES (?,?,?,?,?,?,'PLACED',?,?,?)
                """, id, actor.id(), restaurant, body.total, drop.lat(), drop.lng(), now, now, key);
        return ResponseEntity.status(201).body(load(id));
    }

    @GetMapping("/{id}")
    public Order read(@RequestAttribute Actor actor, @PathVariable UUID id) {
        Order order = load(id.toString());
        boolean allowed = switch (actor.role()) {
            case "customer" -> actor.id().equals(order.customer_id);
            case "restaurant" -> actor.id().equals(order.restaurant_id);
            case "rider" -> actor.id().equals(order.rider_id);
            case "admin" -> true;
            default -> false;
        };
        if (!allowed) throw ApiError.forbidden();
        return order;
    }

    @PostMapping("/{id}/status")
    @Transactional
    public Order transition(@RequestAttribute Actor actor, @PathVariable UUID id,
                            @Valid @RequestBody Change change) {
        Order order = read(actor, id);
        Status next = change.status;
        String role = switch (order.status) {
            case PLACED -> switch (next) {
                case ACCEPTED -> "restaurant";
                case CANCELLED -> "customer";
                default -> null;
            };
            case ACCEPTED -> next == Status.READY || next == Status.CANCELLED ? "restaurant" : null;
            case READY -> next == Status.PICKED_UP ? "rider" : null;
            case PICKED_UP -> next == Status.DELIVERED ? "rider" : null;
            default -> null;
        };
        if (role == null) throw ApiError.conflict("ILLEGAL_TRANSITION", "Order cannot enter that status.");
        if (next != Status.CANCELLED || !actor.role().equals("admin")) actor.require(role);
        if (next == Status.ACCEPTED && !order.paid) {
            throw ApiError.conflict("PAYMENT_REQUIRED", "Payment must succeed before acceptance.");
        }

        // Commit the READY transition and durable queue entry together.
        long now = clock.millis();
        db.update("UPDATE orders SET status=?,updated_at=? WHERE id=?", next.name(), now, order.id);
        if (next == Status.READY) {
            db.update("INSERT INTO dispatch_jobs(order_id,due_at) VALUES (?,?)", order.id, now);
        }
        events.publishEvent(new OrderChanged(order.id));
        return load(order.id);
    }
}

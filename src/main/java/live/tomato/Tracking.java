package live.tomato;

import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import jakarta.annotation.PreDestroy;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.context.annotation.Profile;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.io.IOException;
import java.time.Clock;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

@RestController
@Profile("!admin")
@SecurityRequirement(name = "bearer")
class Tracking {
    private final OrderTools tools;
    private final JdbcTemplate db;
    private final Clock clock;
    private final ConcurrentHashMap<String, Set<Client>> streams = new ConcurrentHashMap<>();

    Tracking(OrderTools tools, JdbcTemplate db, Clock clock) {
        this.tools = tools;
        this.db = db;
        this.clock = clock;
    }

    private static class Client {
        final Actor actor;
        final SseEmitter emitter = new SseEmitter(0L);
        OrderTools.Snapshot last;
        long sentAt;

        Client(Actor actor) {
            this.actor = actor;
        }

        void send(OrderTools.Snapshot snapshot, long now) {
            try {
                if (now >= actor.expiresAt()) {
                    emitter.complete();
                    return;
                }
                if (!snapshot.equals(last)) {
                    emitter.send(SseEmitter.event().data(snapshot, MediaType.APPLICATION_JSON));
                    last = snapshot;
                } else if (now - sentAt >= 15_000) {
                    emitter.send(SseEmitter.event().comment("heartbeat"));
                } else {
                    return;
                }
                sentAt = now;
                if (snapshot.finished()) emitter.complete();
            } catch (IOException | IllegalStateException disconnected) {
                emitter.completeWithError(disconnected);
            }
        }
    }

    @GetMapping(value = "/api/orders/{id}/track", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter subscribe(@RequestAttribute Actor actor, @PathVariable UUID id,
                                HttpServletResponse response) {
        String key = id.toString();
        var snapshot = tools.getOrder(key, actor);
        response.setHeader("Cache-Control", "no-cache, no-transform, private");
        response.setHeader("X-Accel-Buffering", "no");
        Client client = new Client(actor);
        client.emitter.onCompletion(() -> streams.computeIfPresent(key, (order, clients) -> {
            clients.remove(client);
            return clients.isEmpty() ? null : clients;
        }));
        client.send(snapshot, clock.millis());
        if (!snapshot.finished()) {
            streams.compute(key, (order, clients) -> {
                if (clients == null) clients = ConcurrentHashMap.newKeySet();
                clients.add(client);
                return clients;
            });
        }
        return client.emitter;
    }

    @TransactionalEventListener
    public void changed(OrderChanged event) {
        refresh(event.id());
    }

    @TransactionalEventListener
    public void moved(RiderMoved event) {
        if (streams.isEmpty()) return;
        db.queryForList("SELECT id FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')",
                String.class, event.id()).forEach(this::refresh);
    }

    // Reconcile other API instances and detect stale pings.
    @Scheduled(fixedDelay = 1000)
    void reconcile() {
        streams.keySet().forEach(this::refresh);
    }

    private void refresh(String id) {
        var clients = streams.get(id);
        if (clients == null) return;
        // Never hold the group monitor while waiting for a database connection.
        var first = clients.stream().findFirst();
        if (first.isEmpty()) return;
        var snapshot = tools.getOrder(id, first.get().actor);
        synchronized (clients) {
            long now = clock.millis();
            clients.forEach(client -> client.send(snapshot, now));
        }
    }

    @PreDestroy
    void close() {
        streams.values().forEach(group -> group.forEach(client -> client.emitter.complete()));
    }
}

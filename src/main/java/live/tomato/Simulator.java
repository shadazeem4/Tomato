package live.tomato;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.net.URI;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.time.Duration;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;

// Black-box client: the simulator uses the same HTTP contract as mobile clients.
class Simulator {
    private static final Point KITCHEN = new Point(28.6, 77.2);
    private final HttpClient http = HttpClient.newHttpClient();
    private final ObjectMapper json = new ObjectMapper();
    private final ExecutorService pool = Executors.newFixedThreadPool(12);
    private final ScheduledExecutorService orders = Executors.newScheduledThreadPool(8);
    private final Map<String, JsonNode> customers = new ConcurrentHashMap<>();
    private final Set<String> accepted = ConcurrentHashMap.newKeySet();
    private final AtomicInteger delivered = new AtomicInteger();
    private final AtomicInteger batches = new AtomicInteger();
    private final URI server;
    private final SecretKeySpec key;

    private Simulator(String base, String secret) {
        server = URI.create(base);
        key = new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256");
    }

    static void run(String[] args) throws Exception {
        Properties config = new Properties();
        if (Files.exists(Path.of(".env"))) {
            try (var file = Files.newBufferedReader(Path.of(".env"))) {
                config.load(file);
            }
        }
        String secret = System.getenv().getOrDefault("WEBHOOK_SECRET", config.getProperty("WEBHOOK_SECRET", ""));
        if (secret.isBlank()) throw new IllegalArgumentException("Set WEBHOOK_SECRET for the simulator.");
        String port = System.getenv().getOrDefault("PORT", config.getProperty("PORT", "3000"));
        String base = "http://127.0.0.1:" + port;
        int count = 200;
        for (String arg : args) {
            if (arg.startsWith("--base-url=")) base = arg.substring("--base-url=".length());
            if (arg.startsWith("--orders=")) count = Integer.parseInt(arg.substring("--orders=".length()));
        }
        if (count < 1 || count > 1000) throw new IllegalArgumentException("Use 1 to 1000 orders.");
        var simulation = new Simulator(base, secret);
        try {
            simulation.exercise(count, List.of(args).contains("--paced"));
        } finally {
            simulation.orders.shutdownNow();
            simulation.pool.shutdownNow();
        }
    }

    private JsonNode call(String path, JsonNode actor, Object payload) throws Exception {
        var builder = HttpRequest.newBuilder(server.resolve("/api/" + path)).timeout(Duration.ofSeconds(15));
        if (actor != null) builder.header("Authorization", "Bearer " + actor.path("token").asText());
        if (payload != null) {
            String raw = json.writeValueAsString(payload);
            if (path.equals("orders")) builder.header("Idempotency-Key", UUID.randomUUID().toString());
            if (path.equals("payments/webhook")) {
                long now = Instant.now().getEpochSecond();
                Mac mac = Mac.getInstance("HmacSHA256");
                mac.init(key);
                byte[] signed = mac.doFinal((now + "." + raw).getBytes(StandardCharsets.UTF_8));
                builder.header("X-Signature", "t=" + now + ",v1=" + HexFormat.of().formatHex(signed));
            }
            builder.header("Content-Type", "application/json").POST(HttpRequest.BodyPublishers.ofString(raw));
        }
        var response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() / 100 != 2) {
            throw new IllegalStateException(path + " returned HTTP " + response.statusCode() + " " + response.body());
        }
        return json.readTree(response.body());
    }

    private void status(String order, JsonNode actor, String status) throws Exception {
        call("orders/" + order + "/status", actor, Map.of("status", status));
    }

    private void create(JsonNode buyer, JsonNode kitchen, int index) throws Exception {
        Point drop = new Point(28.602 + index % 10 * 0.0004, 77.202 + index % 7 * 0.0004);
        String order = call("orders", buyer, Map.of("restaurant_id", kitchen.get("id"), "total", 550,
                "delivery_location", drop)).get("id").asText();
        if (customers.putIfAbsent(order, buyer) != null) throw new IllegalStateException("Duplicate order");
        call("payments/webhook", null, Map.of("id", UUID.randomUUID(), "type", "payment.succeeded",
                "data", Map.of("order_id", order, "amount", 550)));
        status(order, kitchen, "ACCEPTED");
        status(order, kitchen, "READY");
    }

    private class Courier {
        final JsonNode rider;
        final String path;
        final Deque<JsonNode> stops = new ArrayDeque<>();
        Point position;
        boolean approaching;

        Courier(JsonNode rider, int index) {
            this.rider = rider;
            path = "riders/" + rider.get("id").asText();
            position = new Point(28.58 + index * 0.0001, 77.195);
        }

        void ping() throws Exception {
            call(path + "/location", rider, position);
        }

        // Five-second ticks represent travel to pickup and each delivery stop.
        void move() throws Exception {
            if (stops.isEmpty()) {
                for (var offer : call(path + "/offers", rider, null).get("offers")) {
                    String order = offer.get("order_id").asText();
                    if (!customers.containsKey(order)) continue;
                    var result = call(path + "/offers/" + offer.get("offer_id").asText() + "/accept", rider, Map.of());
                    if (!accepted.add(order) || !order.equals(result.path("order_id").asText())) {
                        throw new IllegalStateException("Duplicate or incorrect assignment");
                    }
                }
                for (var route : call(path + "/route", rider, null).get("routes")) {
                    if (route.get("stops").size() == 2) batches.incrementAndGet();
                    route.get("stops").forEach(stops::add);
                }
                if (stops.size() > rider.get("capacity").asInt()) throw new IllegalStateException("Over capacity");
                approaching = !stops.isEmpty();
            }
            if (stops.isEmpty()) {
                position = new Point(position.lat(), position.lng() + 0.0001);
                ping();
            } else if (approaching) {
                position = KITCHEN;
                ping();
                for (var stop : stops) status(stop.get("order_id").asText(), rider, "PICKED_UP");
                approaching = false;
            } else {
                var stop = stops.removeFirst();
                String order = stop.get("order_id").asText();
                position = json.treeToValue(stop.get("delivery_location"), Point.class);
                ping();
                status(order, rider, "DELIVERED");
                JsonNode result = call("orders/" + order, customers.get(order), null);
                if (!result.path("rider_id").equals(rider.get("id")) || !result.path("status").asText().equals("DELIVERED")) {
                    throw new IllegalStateException("Unexpected delivery owner or state");
                }
                delivered.incrementAndGet();
            }
        }
    }

    private void exercise(int count, boolean paced) throws Exception {
        Instant start = Instant.now();
        Instant deadline = start.plusSeconds(120);
        var actors = call("eval/actors", null, Map.of("customers", count, "riders", 100,
                "restaurants", 1, "near", KITCHEN, "rider_capacity", 2));
        List<Courier> fleet = new ArrayList<>();
        for (JsonNode rider : actors.get("riders")) fleet.add(new Courier(rider, fleet.size()));
        List<Future<?>> initial = new ArrayList<>();
        for (var rider : fleet) initial.add(pool.submit(() -> { rider.ping(); return null; }));
        for (var task : initial) task.get();

        List<Future<?>> creation = new ArrayList<>();
        for (int i = 0; i < count; i++) {
            int index = i;
            // Leave the last 30 seconds for pickup and delivery in paced runs.
            long delay = paced ? index * 90_000L / count : 0;
            creation.add(orders.schedule(() -> {
                create(actors.get("customers").get(index), actors.at("/restaurants/0"), index);
                return null;
            }, delay, TimeUnit.MILLISECONDS));
        }
        long nextTick = System.currentTimeMillis() + 5000;
        while (delivered.get() < count) {
            Thread.sleep(Math.max(0, nextTick - System.currentTimeMillis()));
            long tick = System.currentTimeMillis();
            nextTick = tick + 5000;
            if (Instant.now().isAfter(deadline)) throw new TimeoutException("Two-minute limit exceeded");
            for (var task : creation) if (task.isDone()) task.get();
            List<Future<?>> moves = new ArrayList<>();
            for (var rider : fleet) moves.add(pool.submit(() -> { rider.move(); return null; }));
            for (var move : moves) move.get();
            System.out.printf("Orders %d / accepted %d / delivered %d / shared routes %d%n",
                    customers.size(), accepted.size(), delivered.get(), batches.get());
        }
        for (var task : creation) task.get();
        if (Instant.now().isAfter(deadline)) throw new TimeoutException("Two-minute limit exceeded");
        if (accepted.size() != count || !accepted.equals(customers.keySet())) {
            throw new IllegalStateException("Missing assignments");
        }
        System.out.printf("Verified %d orders with 100 riders in %d ms.%n", count,
                Duration.between(start, Instant.now()).toMillis());
    }
}

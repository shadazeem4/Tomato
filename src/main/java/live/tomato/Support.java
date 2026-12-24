package live.tomato;

import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import org.springframework.web.bind.annotation.*;

import java.util.*;

@RestController
@SecurityRequirement(name = "bearer")
class Support {
    private final OrderTools tools;

    Support(OrderTools tools) {
        this.tools = tools;
    }

    // Multinomial Naive Bayes with equal priors and Laplace smoothing.
    private static final Model LOCATION = new Model("""
            where is my order track my order where is the rider what is the status
            when will it arrive how far away is my delivery eta arrival time
            where is my food location update has my order been delivered where is it
            """);
    private static final Model DELAY = new Model("""
            why is it late why is my order late why is my food delayed
            what is causing the delay reason for delay why am i still waiting
            why is it taking so long is my delivery overdue rider stuck late delivery
            why has my order stalled why is it delayed why is the rider late
            """);
    private static final long VOCABULARY = java.util.stream.Stream.concat(
            LOCATION.counts.keySet().stream(), DELAY.counts.keySet().stream()).distinct().count();

    private static class Model {
        final Map<String, Integer> counts = new HashMap<>();
        final int total;

        Model(String text) {
            String[] words = text.trim().split("\\s+");
            total = words.length;
            for (String word : words) counts.merge(word, 1, Integer::sum);
        }

        double score(String[] words) {
            double result = 0;
            for (String word : words) {
                if (LOCATION.counts.containsKey(word) || DELAY.counts.containsKey(word)) {
                    result += Math.log((counts.getOrDefault(word, 0) + 1.0) / (total + VOCABULARY));
                }
            }
            return result;
        }
    }

    record Question(@NotNull UUID order_id, @NotBlank @Size(max = 500) String question) {}
    record Answer(String order_id, String answer, String status, Long eta_seconds, String delay_reason,
                  List<String> tool_calls) {}

    @PostMapping("/api/support/ask")
    public Answer ask(@RequestAttribute Actor actor, @Valid @RequestBody Question input) {
        var calls = new ArrayList<String>();
        var order = tools.getOrder(input.order_id.toString(), actor);
        calls.add("get_order");
        String answer = describe(order);
        String reason = null;
        String[] words = input.question.toLowerCase(Locale.ROOT).split("[^a-z]+");
        if (DELAY.score(words) > LOCATION.score(words)) {
            var delay = tools.classifyDelay(order);
            calls.add("classify_delay");
            reason = delay.reason();
            if (!order.finished()) {
                String evidence = delay.flagged() ? "This stage is flagged for review."
                        : "No delay threshold has been reached.";
                answer = order.status() + ". " + delay.detail() + " " + evidence + " No further cause is confirmed.";
            }
        }
        return new Answer(order.order_id(), answer, order.status(), order.eta_seconds(), reason, calls);
    }

    private String describe(OrderTools.Snapshot order) {
        if (order.finished()) return "Order status: " + order.status() + ".";
        if (!order.paid()) return "PLACED. Waiting for payment confirmation.";
        if (order.status().equals("PLACED")) return "PLACED. Payment confirmed, awaiting restaurant acceptance.";
        if (order.status().equals("ACCEPTED")) return "ACCEPTED. The restaurant has accepted your order.";
        if (order.rider_id() == null) return "READY. Waiting for a rider to accept.";
        String stage = order.status().equals("READY") ? "READY. Rider assigned." : "PICKED_UP. Your order is on the way.";
        var point = order.location();
        if (point == null) return stage + " Live rider location and ETA are unavailable.";
        return String.format(Locale.ROOT, "%s Rider at %.5f, %.5f. Estimated delivery in %d min.",
                stage, point.lat(), point.lng(), (order.eta_seconds() + 59) / 60);
    }

    @GetMapping("/api/admin/orders/{id}/delay")
    public OrderTools.Delay inspect(@RequestAttribute Actor actor, @PathVariable UUID id) {
        actor.require("admin");
        return tools.classifyDelay(tools.getOrder(id.toString(), actor));
    }
}

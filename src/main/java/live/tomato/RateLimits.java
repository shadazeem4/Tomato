package live.tomato;

import jakarta.servlet.DispatcherType;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;
import org.springframework.web.servlet.HandlerMapping;

import java.time.Clock;
import java.util.concurrent.ConcurrentHashMap;

@Component
class RateLimits implements WebMvcConfigurer, HandlerInterceptor {
    private final Clock clock;
    private final ConcurrentHashMap<String, Bucket> buckets = new ConcurrentHashMap<>();

    RateLimits(Clock clock) {
        this.clock = clock;
    }

    private record Bucket(double remaining, long updated) {}

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(this).addPathPatterns("/api/**").order(1);
    }

    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        if (request.getDispatcherType() != DispatcherType.REQUEST) return true;
        Actor actor = (Actor) request.getAttribute("actor");
        String path = String.valueOf(request.getAttribute(HandlerMapping.BEST_MATCHING_PATTERN_ATTRIBUTE));
        String scope = switch (path) {
            case "/api/eval/actors" -> "eval";
            case "/api/support/ask" -> "support";
            case "/api/payments/webhook" -> "payments";
            default -> "api";
        };
        int limit = switch (scope) {
            case "eval" -> 60;
            case "support" -> 20;
            case "payments" -> 3000;
            default -> 1200;
        };
        String key = scope + "/" + (actor == null ? request.getRemoteAddr() : actor.id());
        long now = clock.millis();

        // Atomic refill and debit per principal. Each bucket holds one minute of traffic.
        buckets.compute(key, (ignored, old) -> {
            double tokens = old == null ? limit :
                    Math.min(limit, old.remaining + Math.max(0, now - old.updated) * limit / 60_000.0);
            if (tokens < 1) {
                long retry = (long) Math.ceil((1 - tokens) * 60 / limit);
                response.setHeader("Retry-After", Long.toString(retry));
                throw new ApiError(429, "RATE_LIMITED", "Please retry after " + retry + " seconds.");
            }
            return new Bucket(tokens - 1, now);
        });
        return true;
    }

    @Scheduled(fixedDelay = 60_000)
    void expire() {
        long cutoff = clock.millis() - 60_000;
        buckets.values().removeIf(bucket -> bucket.updated < cutoff);
    }
}

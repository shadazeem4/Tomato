package live.tomato;

import com.auth0.jwt.JWT;
import com.auth0.jwt.algorithms.Algorithm;
import com.auth0.jwt.exceptions.JWTVerificationException;
import com.fasterxml.jackson.annotation.JsonInclude;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

record Actor(String id, String role, long expiresAt) {
    void require(String expected) {
        if (!role.equals(expected)) throw ApiError.forbidden();
    }

    void requireRider(UUID rider) {
        require("rider");
        if (!id.equals(rider.toString())) throw ApiError.forbidden();
    }
}

@Service
class Actors implements HandlerInterceptor, WebMvcConfigurer {
    private final JdbcTemplate db;
    private final Algorithm algorithm;

    Actors(JdbcTemplate db, @Value("${JWT_SECRET:}") String secret,
           @Value("${WEBHOOK_SECRET:}") String webhook) {
        if (secret.length() < 32 || webhook.isBlank() || secret.equals(webhook)) {
            throw new IllegalArgumentException("Set JWT_SECRET (32+ characters) and a separate WEBHOOK_SECRET.");
        }
        this.db = db;
        algorithm = Algorithm.HMAC256(secret);
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(this).addPathPatterns("/api/**")
                .excludePathPatterns("/api/eval/actors", "/api/payments/webhook");
    }

    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        String header = request.getHeader("Authorization");
        ApiError denied = new ApiError(401, "UNAUTHORIZED", "Supply a valid bearer token.");
        if (header == null || !header.regionMatches(true, 0, "Bearer ", 0, 7)) throw denied;
        try {
            var jwt = JWT.require(algorithm).withClaimPresence("exp").build().verify(header.substring(7));
            String role = jwt.getClaim("role").asString();
            String id = jwt.getSubject();
            if (jwt.getExpiresAt() == null || !db.queryForObject(
                    "SELECT EXISTS(SELECT 1 FROM actors WHERE id=? AND role=?)", Boolean.class, id, role)) {
                throw denied;
            }
            request.setAttribute("actor", new Actor(id, role, jwt.getExpiresAt().getTime()));
            return true;
        } catch (JWTVerificationException e) {
            throw denied;
        }
    }

    private String token(String id, String role, int hours) {
        Instant now = Instant.now();
        return JWT.create().withSubject(id).withClaim("role", role).withIssuedAt(now)
                .withExpiresAt(now.plusSeconds(hours * 3600L)).sign(algorithm);
    }

    @Transactional
    public String adminToken() {
        String id = UUID.randomUUID().toString();
        db.update("INSERT INTO actors(id,role) VALUES (?, 'admin')", id);
        return token(id, "admin", 1);
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    record Credentials(String id, String token, Integer capacity) {}

    List<Credentials> create(String role, int count, Point near, Integer capacity) {
        var result = new ArrayList<Credentials>();
        for (int i = 0; i < count; i++) {
            String id = UUID.randomUUID().toString();
            db.update("INSERT INTO actors(id,role,lat,lng,capacity) VALUES (?,?,?,?,?)",
                    id, role, near.lat(), near.lng(), capacity);
            result.add(new Credentials(id, token(id, role, 24), capacity));
        }
        return result;
    }
}

@RestController
@ConditionalOnProperty(name = "ENABLE_EVAL", havingValue = "true")
class Evaluation {
    private final Actors actors;

    Evaluation(Actors actors) {
        this.actors = actors;
    }

    record Seed(@NotNull @Min(0) @Max(1000) Integer riders,
                @NotNull @Min(0) @Max(1000) Integer restaurants,
                @NotNull @Min(0) @Max(1000) Integer customers,
                @NotNull @Valid Point near, @NotNull @Min(1) @Max(10) Integer rider_capacity) {}
    record Accounts(List<Actors.Credentials> riders, List<Actors.Credentials> restaurants,
                    List<Actors.Credentials> customers) {}

    @PostMapping("/api/eval/actors")
    @Transactional
    public Accounts seed(@Valid @RequestBody Seed seed) {
        return new Accounts(actors.create("rider", seed.riders, seed.near, seed.rider_capacity),
                actors.create("restaurant", seed.restaurants, seed.near, null),
                actors.create("customer", seed.customers, seed.near, null));
    }
}

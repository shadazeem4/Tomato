package live.tomato;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.swagger.v3.oas.annotations.media.Content;
import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.Valid;
import jakarta.validation.Validator;
import jakarta.validation.constraints.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.bind.annotation.*;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.time.Clock;
import java.util.HexFormat;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

@RestController
class Payments {
    private static final Pattern SIGNATURE = Pattern.compile("t=([0-9]{1,12}),v1=([0-9a-fA-F]{64})");
    private final JdbcTemplate db;
    private final TransactionTemplate transactions;
    private final Clock clock;
    private final ObjectMapper json;
    private final Validator validator;
    private final ApplicationEventPublisher events;
    private final SecretKeySpec key;

    Payments(JdbcTemplate db, TransactionTemplate transactions, Clock clock, ObjectMapper json,
             Validator validator, ApplicationEventPublisher events, @Value("${WEBHOOK_SECRET}") String secret) {
        this.db = db;
        this.transactions = transactions;
        this.clock = clock;
        this.json = json;
        this.validator = validator;
        this.events = events;
        key = new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256");
    }

    record Data(@NotNull UUID order_id, @NotNull @Positive @Max(9007199254740991L) Long amount) {}
    record Event(@NotBlank @Size(max = 128) String id, @NotNull @jakarta.validation.constraints.Pattern(
            regexp = "payment[.]succeeded") String type, @Valid @NotNull Data data) {}

    @PostMapping(value = "/api/payments/webhook", consumes = MediaType.APPLICATION_JSON_VALUE)
    @io.swagger.v3.oas.annotations.parameters.RequestBody(content = @Content(schema = @Schema(implementation = Event.class)))
    public Map<String, Boolean> receive(@RequestHeader(value = "X-Signature", defaultValue = "") String header,
                                        @RequestBody byte[] raw) throws GeneralSecurityException {
        // Sign the original bytes, including whitespace, before JSON decoding.
        var match = SIGNATURE.matcher(header);
        var denied = new ApiError(401, "INVALID_SIGNATURE", "Invalid or expired signature.");
        if (!match.matches() || Math.abs(clock.millis() / 1000 - Long.parseLong(match.group(1))) > 300) {
            throw denied;
        }
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(key);
        mac.update((match.group(1) + ".").getBytes(StandardCharsets.US_ASCII));
        if (!MessageDigest.isEqual(mac.doFinal(raw), HexFormat.of().parseHex(match.group(2)))) throw denied;
        try {
            Event event = json.readValue(raw, Event.class);
            if (event == null || !validator.validate(event).isEmpty()) throw ApiError.invalid();
            transactions.executeWithoutResult(tx -> recordPayment(event));
            return Map.of("received", true);
        } catch (IOException e) {
            throw ApiError.invalid();
        }
    }

    private void recordPayment(Event event) {
        if (db.queryForObject("SELECT EXISTS(SELECT 1 FROM payments WHERE event_id=?)", Boolean.class, event.id)) {
            throw ApiError.conflict("REPLAY", "Event already processed.");
        }
        String id = event.data.order_id.toString();
        long now = clock.millis();
        int changed = db.update("""
                UPDATE orders SET paid_at=?,updated_at=?
                WHERE id=? AND status='PLACED' AND paid_at IS NULL AND total=?
                """, now, now, id, event.data.amount);
        if (changed == 0) {
            if (!db.queryForObject("SELECT EXISTS(SELECT 1 FROM orders WHERE id=?)", Boolean.class, id)) {
                throw new ApiError(404, "ORDER_NOT_FOUND", "Order not found.");
            }
            throw ApiError.conflict("PAYMENT_CONFLICT", "Order is ineligible or amount differs.");
        }
        db.update("INSERT INTO payments(event_id,order_id,amount,received_at) VALUES (?,?,?,?)",
                event.id, id, event.data.amount, now);
        events.publishEvent(new OrderChanged(id));
    }
}

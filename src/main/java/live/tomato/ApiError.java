package live.tomato;

import org.springframework.http.ResponseEntity;
import org.springframework.web.ErrorResponse;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.servlet.resource.NoResourceFoundException;

import java.util.Map;

class ApiError extends RuntimeException {
    final int status;
    final String code;

    ApiError(int status, String code, String message) {
        super(message);
        this.status = status;
        this.code = code;
    }

    static ApiError forbidden() {
        return new ApiError(403, "FORBIDDEN", "You cannot perform this action.");
    }

    static ApiError invalid() {
        return new ApiError(400, "VALIDATION", "Check the request fields and types.");
    }

    static ApiError conflict(String code, String message) {
        return new ApiError(409, code, message);
    }
}

@RestControllerAdvice
class Errors {
    @ExceptionHandler(Exception.class)
    ResponseEntity<?> handle(Exception exception) {
        ApiError error;
        if (exception instanceof ApiError api) {
            error = api;
        } else if (exception instanceof NoResourceFoundException) {
            error = new ApiError(404, "NOT_FOUND", "Route not found.");
        } else if (exception instanceof ErrorResponse response && response.getStatusCode().is4xxClientError()) {
            error = new ApiError(response.getStatusCode().value(), "VALIDATION", "Invalid request.");
        } else if (exception instanceof org.springframework.beans.TypeMismatchException) {
            error = ApiError.invalid();
        } else {
            org.slf4j.LoggerFactory.getLogger(Errors.class).error("Request failed", exception);
            error = new ApiError(500, "INTERNAL", "Internal server error.");
        }
        return ResponseEntity.status(error.status).body(Map.of("error",
                Map.of("code", error.code, "message", error.getMessage())));
    }
}

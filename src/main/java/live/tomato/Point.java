package live.tomato;

import jakarta.validation.constraints.*;

record Point(@NotNull @DecimalMin("-90") @DecimalMax("90") Double lat,
             @NotNull @DecimalMin("-180") @DecimalMax("180") Double lng) {
    static final double EARTH_KM = 6371;

    // Unit sphere coordinates avoid a discontinuity across longitude ±180.
    record Vector(double x, double y, double z) {
        double chord(Vector other) {
            double dx = x - other.x, dy = y - other.y, dz = z - other.z;
            return Math.sqrt(dx * dx + dy * dy + dz * dz);
        }
    }

    Vector vector() {
        double horizontal = Math.cos(Math.toRadians(lat));
        return new Vector(horizontal * Math.cos(Math.toRadians(lng)),
                horizontal * Math.sin(Math.toRadians(lng)), Math.sin(Math.toRadians(lat)));
    }

    double distanceKm(Point other) {
        return 2 * EARTH_KM * Math.asin(Math.min(1, vector().chord(other.vector()) / 2));
    }
}

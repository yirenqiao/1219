package pulsewatch.store;

/** 一次检查的结果。 */
public record CheckResult(long monitorId, long ts, int status, int latencyMs, int code, int certDays, String message) {
    public static final int UP = 0;
    public static final int DOWN = 1;
    public static final int DEGRADED = 2;

    public static String statusName(int s) {
        return switch (s) {
            case UP -> "up";
            case DOWN -> "down";
            case DEGRADED -> "degraded";
            default -> "unknown";
        };
    }

    public boolean isDown() { return status == DOWN; }
}

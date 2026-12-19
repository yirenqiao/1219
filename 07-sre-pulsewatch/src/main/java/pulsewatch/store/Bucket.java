package pulsewatch.store;

/**
 * 一个汇总桶（1 分钟或 1 小时）。
 * count 为检查次数，up 为可用次数（含 degraded），latN 为参与耗时统计的样本数（只统计非 down 的检查）。
 */
public record Bucket(long ts, int count, int up, int degraded, int latN, int min, int max, long sum, int p95) {
    public double avg() { return latN == 0 ? 0 : (double) sum / latN; }
    public double uptime() { return count == 0 ? Double.NaN : (double) up / count; }
}

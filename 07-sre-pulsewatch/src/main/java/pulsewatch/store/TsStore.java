package pulsewatch.store;

import java.io.Closeable;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 检查结果的时间序列存储。
 *
 * 三个分段日志：raw（原始结果）、m1（1 分钟汇总）、h1（1 小时汇总）。
 * 汇总由 compact() 从 raw 计算，写完一批后追加一条"提交标记"记录水位；
 * 崩溃后从最后一个提交标记重新计算，读取时同一桶取最后写入的那条，所以重复计算是幂等的。
 */
public final class TsStore implements Closeable {
    public static final long MINUTE = 60_000L;
    public static final long HOUR = 3_600_000L;
    public static final long DAY = 86_400_000L;
    private static final long MARKER_ID = -1L;
    private static final int RING_HOURS = 92 * 24;
    private static final int RECENT_MAX = 100;

    /** 每个监控一份的小时级可用率环形缓存（约 92 天），用于快速计算可用率和 90 天色条。 */
    private static final class HourRing {
        final long[] hour = new long[RING_HOURS];
        final int[] count = new int[RING_HOURS];
        final int[] up = new int[RING_HOURS];
        HourRing() { Arrays.fill(hour, Long.MIN_VALUE); }

        int slot(long h) {
            int i = (int) Math.floorMod(h, (long) RING_HOURS);
            if (hour[i] != h) { hour[i] = h; count[i] = 0; up[i] = 0; }
            return i;
        }
        synchronized void add(long h, int c, int u) { int i = slot(h); count[i] += c; up[i] += u; }
        synchronized void set(long h, int c, int u) { int i = slot(h); count[i] = c; up[i] = u; }
        synchronized void sum(long fromH, long toH, long[] out) {
            for (int i = 0; i < RING_HOURS; i++) {
                if (hour[i] >= fromH && hour[i] < toH) { out[0] += count[i]; out[1] += up[i]; }
            }
        }
        // 与 sum 的边界一致，两个端点所在的小时都参与统计。
        synchronized void windows(long endHour, long[][] out) {
            long checks = 0, available = 0;
            int window = 0;
            for (int age = 0; age <= 30 * 24; age++) {
                long h = endHour - age;
                int i = (int) Math.floorMod(h, (long) RING_HOURS);
                if (hour[i] == h) {
                    checks += count[i];
                    available += up[i];
                }
                if (age == 24 || age == 7 * 24 || age == 30 * 24) {
                    out[window][0] = checks;
                    out[window][1] = available;
                    window++;
                }
            }
        }
        synchronized long[] at(long h) {
            int i = (int) Math.floorMod(h, (long) RING_HOURS);
            return hour[i] == h ? new long[] {count[i], up[i]} : null;
        }
    }

    private final SegmentLog raw;
    private final SegmentLog m1;
    private final SegmentLog h1;
    private final Map<Long, HourRing> rings = new ConcurrentHashMap<>();
    private final Map<Long, ArrayDeque<CheckResult>> recent = new ConcurrentHashMap<>();
    private long m1Mark = Long.MIN_VALUE;
    private long h1Mark = Long.MIN_VALUE;
    private volatile long graceMs = 5_000;

    public TsStore(Path dir, long now) throws IOException {
        this(dir, now, 8L << 20);
    }

    public TsStore(Path dir, long now, long segmentBytes) throws IOException {
        raw = new SegmentLog(dir.resolve("raw"), "raw", segmentBytes);
        m1 = new SegmentLog(dir.resolve("m1"), "m1", segmentBytes);
        h1 = new SegmentLog(dir.resolve("h1"), "h1", segmentBytes);
        recover(now);
    }

    /** 启动恢复：找回汇总水位，重建内存缓存。 */
    private void recover(long now) throws IOException {
        long[] mark = {Long.MIN_VALUE};
        m1.scan(Long.MIN_VALUE, Long.MAX_VALUE, (ts, p) -> {
            if (p.getLong(0) == MARKER_ID && ts > mark[0]) mark[0] = ts;
        });
        m1Mark = mark[0];
        mark[0] = Long.MIN_VALUE;
        // 先找到小时水位，再只把水位之前的小时桶装入缓存（水位之后的由 raw 重建）
        h1.scan(Long.MIN_VALUE, Long.MAX_VALUE, (ts, p) -> {
            if (p.getLong(0) == MARKER_ID && ts > mark[0]) mark[0] = ts;
        });
        h1Mark = mark[0];
        // 还没有任何提交标记时（全新或刚回填的库），已有的小时桶全部装入缓存
        final long hm = h1Mark == Long.MIN_VALUE ? Long.MAX_VALUE : h1Mark;
        long ringFrom = now - (RING_HOURS - 2) * HOUR;
        h1.scan(ringFrom, Long.MAX_VALUE, (ts, p) -> {
            long id = p.getLong(0);
            if (id == MARKER_ID || ts >= hm) return;
            ring(id).set(ts / HOUR, p.getInt(8), p.getInt(12));
        });
        long rawFrom = h1Mark == Long.MIN_VALUE ? Long.MIN_VALUE : h1Mark;
        long recentFrom = now - 6 * HOUR;
        raw.scan(Math.min(rawFrom, recentFrom), Long.MAX_VALUE, (ts, p) -> {
            CheckResult r = decodeRaw(ts, p);
            if (ts >= rawFrom) ring(r.monitorId()).add(ts / HOUR, 1, r.isDown() ? 0 : 1);
            if (ts >= recentFrom) remember(r);
        });
    }

    private HourRing ring(long id) { return rings.computeIfAbsent(id, k -> new HourRing()); }

    private void remember(CheckResult r) {
        ArrayDeque<CheckResult> q = recent.computeIfAbsent(r.monitorId(), k -> new ArrayDeque<>());
        synchronized (q) {
            q.addLast(r);
            while (q.size() > RECENT_MAX) q.removeFirst();
        }
    }

    public void setGraceMs(long g) { this.graceMs = g; }

    // ---------- 写入 ----------

    public void append(CheckResult r) throws IOException {
        byte[] msg = truncateUtf8(r.message() == null ? "" : r.message(), 160);
        ByteBuffer b = ByteBuffer.allocate(8 + 1 + 4 + 2 + 2 + 1 + msg.length);
        b.putLong(r.monitorId()).put((byte) r.status()).putInt(r.latencyMs())
                .putShort((short) Math.max(-1, Math.min(r.code(), Short.MAX_VALUE)))
                .putShort((short) Math.max(-1, Math.min(r.certDays(), Short.MAX_VALUE)))
                .put((byte) msg.length).put(msg);
        raw.append(r.ts(), b.array());
        ring(r.monitorId()).add(Math.floorDiv(r.ts(), HOUR), 1, r.isDown() ? 0 : 1);
        remember(r);
    }

    private static byte[] truncateUtf8(String s, int max) {
        byte[] b = s.getBytes(StandardCharsets.UTF_8);
        if (b.length <= max) return b;
        int n = max;
        // 不在多字节字符中间截断
        while (n > 0 && (b[n] & 0xC0) == 0x80) n--;
        return Arrays.copyOf(b, n);
    }

    private static CheckResult decodeRaw(long ts, ByteBuffer p) {
        long id = p.getLong();
        int status = p.get();
        int lat = p.getInt();
        int code = p.getShort();
        int cert = p.getShort();
        int ml = p.get() & 0xff;
        byte[] m = new byte[Math.min(ml, p.remaining())];
        p.get(m);
        return new CheckResult(id, ts, status, lat, code, cert, new String(m, StandardCharsets.UTF_8));
    }

    private static byte[] encodeBucket(long id, Bucket b) {
        ByteBuffer bb = ByteBuffer.allocate(8 + 4 * 6 + 8 + 4);
        bb.putLong(id).putInt(b.count()).putInt(b.up()).putInt(b.degraded()).putInt(b.latN())
                .putInt(b.min()).putInt(b.max()).putLong(b.sum()).putInt(b.p95());
        return bb.array();
    }

    private static Bucket decodeBucket(long ts, ByteBuffer p) {
        return new Bucket(ts, p.getInt(8), p.getInt(12), p.getInt(16), p.getInt(20), p.getInt(24), p.getInt(28),
                p.getLong(32), p.getInt(40));
    }

    /** 直接写入汇总桶（用于演示数据回填）。 */
    public synchronized void writeBucket(boolean hourly, long monitorId, Bucket b) throws IOException {
        (hourly ? h1 : m1).append(b.ts(), encodeBucket(monitorId, b));
        if (hourly) ring(monitorId).set(b.ts() / HOUR, b.count(), b.up());
    }

    /** 手动设置汇总水位（用于演示数据回填）。 */
    public synchronized void commitMarks(long minuteMark, long hourMark) throws IOException {
        marker(m1, minuteMark);
        marker(h1, hourMark);
        m1Mark = minuteMark;
        h1Mark = hourMark;
    }

    private static void marker(SegmentLog log, long ts) throws IOException {
        log.append(ts, ByteBuffer.allocate(8).putLong(MARKER_ID).array());
    }

    // ---------- 汇总 ----------

    private static final class Acc {
        int count, up, degraded;
        int[] lat = new int[8];
        int n;
        void add(CheckResult r) {
            count++;
            if (!r.isDown()) {
                up++;
                if (r.status() == CheckResult.DEGRADED) degraded++;
                if (n == lat.length) lat = Arrays.copyOf(lat, n * 2);
                lat[n++] = Math.max(0, r.latencyMs());
            }
        }
        Bucket toBucket(long ts) {
            if (n == 0) return new Bucket(ts, count, up, degraded, 0, 0, 0, 0, 0);
            int[] s = Arrays.copyOf(lat, n);
            Arrays.sort(s);
            long sum = 0;
            for (int v : s) sum += v;
            return new Bucket(ts, count, up, degraded, n, s[0], s[n - 1], sum, percentile(s, 0.95));
        }
    }

    /** 已排序数组的分位数（最近秩法）。 */
    public static int percentile(int[] sorted, double q) {
        if (sorted.length == 0) return 0;
        int idx = (int) Math.ceil(q * sorted.length) - 1;
        return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
    }

    /** 把已结束的分钟 / 小时桶从 raw 汇总出来。可以反复调用。 */
    public synchronized void compact(long now) throws IOException {
        long closedM = Math.floorDiv(now - graceMs, MINUTE) * MINUTE;
        long closedH = Math.floorDiv(now - graceMs, HOUR) * HOUR;
        long rawMin = raw.minTs();
        m1Mark = rollup(m1, m1Mark, closedM, MINUTE, rawMin);
        h1Mark = rollup(h1, h1Mark, closedH, HOUR, rawMin);
    }

    private long rollup(SegmentLog out, long mark, long closed, long width, long rawMin) throws IOException {
        long from = mark;
        if (from == Long.MIN_VALUE) {
            from = rawMin == Long.MAX_VALUE ? closed : Math.min(closed, Math.floorDiv(rawMin, width) * width);
        }
        if (from >= closed) return mark == Long.MIN_VALUE ? from : mark;
        // 没有数据的区间直接跳过，不必逐块扫描
        if (rawMin != Long.MAX_VALUE && rawMin > from) from = Math.min(closed, Math.floorDiv(rawMin, width) * width);
        if (rawMin == Long.MAX_VALUE) from = closed;
        while (from < closed) {
            long to = Math.min(closed, (Math.floorDiv(from, HOUR) + 1) * HOUR);
            TreeMap<Long, Map<Long, Acc>> buckets = new TreeMap<>();
            raw.scan(from, to, (ts, p) -> {
                CheckResult r = decodeRaw(ts, p);
                buckets.computeIfAbsent(Math.floorDiv(ts, width) * width, k -> new HashMap<>())
                        .computeIfAbsent(r.monitorId(), k -> new Acc()).add(r);
            });
            for (Map.Entry<Long, Map<Long, Acc>> e : buckets.entrySet()) {
                for (Map.Entry<Long, Acc> a : e.getValue().entrySet()) {
                    out.append(e.getKey(), encodeBucket(a.getKey(), a.getValue().toBucket(e.getKey())));
                }
            }
            from = to;
        }
        marker(out, closed);
        out.flush();
        return closed;
    }

    /** 按保留期删除旧段。raw 不会删到尚未汇总的数据。 */
    public synchronized int retain(long now, int rawDays, int m1Days, int h1Days) throws IOException {
        long rawCut = now - Math.max(1, rawDays) * DAY;
        int n = 0;
        // 还没做过汇总（水位未知）时一条 raw 都不删，否则会丢掉尚未汇总的数据
        if (m1Mark != Long.MIN_VALUE && h1Mark != Long.MIN_VALUE) {
            n = raw.deleteBefore(Math.min(rawCut, Math.min(m1Mark, h1Mark)));
        }
        n += m1.deleteBefore(now - Math.max(1, m1Days) * DAY);
        n += h1.deleteBefore(now - Math.max(1, h1Days) * DAY);
        return n;
    }

    // ---------- 查询 ----------

    /** 某监控在 [from, to) 内的原始结果，按时间升序，最多保留最新的 limit 条。 */
    public List<CheckResult> queryRaw(long monitorId, long from, long to, int limit) throws IOException {
        ArrayDeque<CheckResult> q = new ArrayDeque<>();
        raw.scan(from, to, (ts, p) -> {
            if (p.getLong(0) != monitorId) return;
            q.addLast(decodeRaw(ts, p));
            if (q.size() > limit) q.removeFirst();
        });
        List<CheckResult> l = new ArrayList<>(q);
        l.sort((a, b) -> Long.compare(a.ts(), b.ts()));
        return l;
    }

    /** 某监控在 [from, to) 内的汇总桶，按时间升序；同一桶多次写入时取最后一条。 */
    public List<Bucket> queryRollup(boolean hourly, long monitorId, long from, long to) throws IOException {
        TreeMap<Long, Bucket> m = new TreeMap<>();
        (hourly ? h1 : m1).scan(from, to, (ts, p) -> {
            if (p.getLong(0) != monitorId) return;
            m.put(ts, decodeBucket(ts, p));
        });
        return new ArrayList<>(m.values());
    }

    /** 内存中的最近检查（新的在前）。 */
    public List<CheckResult> recent(long monitorId, int limit) {
        ArrayDeque<CheckResult> q = recent.get(monitorId);
        List<CheckResult> out = new ArrayList<>();
        if (q == null) return out;
        synchronized (q) {
            var it = q.descendingIterator();
            while (it.hasNext() && out.size() < limit) out.add(it.next());
        }
        return out;
    }

    /** [from, to) 内的可用率（按小时粒度对齐）；没有数据时返回 NaN。 */
    public double uptime(long monitorId, long from, long to) {
        long[] s = uptimeCounts(monitorId, from, to);
        return s[0] == 0 ? Double.NaN : (double) s[1] / s[0];
    }

    /** 同一快照下最近 24 小时、7 天、30 天各自的 {检查次数, 可用次数}。 */
    public long[][] uptimeWindows(long monitorId, long now) {
        long[][] out = new long[3][2];
        HourRing r = rings.get(monitorId);
        if (r != null) r.windows(Math.floorDiv(now, HOUR), out);
        return out;
    }

    /** 返回 {检查次数, 可用次数}。 */
    public long[] uptimeCounts(long monitorId, long from, long to) {
        long[] s = new long[2];
        HourRing r = rings.get(monitorId);
        if (r != null) r.sum(Math.floorDiv(from, HOUR), Math.floorDiv(to - 1, HOUR) + 1, s);
        return s;
    }

    /** 最近 days 天（UTC 自然日，含今天）的每日 {日起始毫秒, 检查次数, 可用次数}，按时间升序。 */
    public List<long[]> daily(long monitorId, int days, long now) {
        List<long[]> out = new ArrayList<>();
        HourRing r = rings.get(monitorId);
        long today = Math.floorDiv(now, DAY);
        for (long d = today - days + 1; d <= today; d++) {
            long c = 0, u = 0;
            if (r != null) {
                for (long h = d * 24; h < d * 24 + 24; h++) {
                    long[] v = r.at(h);
                    if (v != null) { c += v[0]; u += v[1]; }
                }
            }
            out.add(new long[] {d * DAY, c, u});
        }
        return out;
    }

    public void forget(long monitorId) {
        rings.remove(monitorId);
        recent.remove(monitorId);
    }

    public void flush() throws IOException { raw.flush(); m1.flush(); h1.flush(); }

    public void sync() throws IOException { raw.sync(); m1.sync(); h1.sync(); }

    /** 存储统计，供设置页和 /metrics 使用。 */
    public Map<String, Object> stats() {
        Map<String, Object> m = new java.util.LinkedHashMap<>();
        m.put("rawBytes", raw.totalBytes());
        m.put("rawRecords", raw.recordCount());
        m.put("rawSegments", raw.segmentCount());
        m.put("m1Bytes", m1.totalBytes());
        m.put("h1Bytes", h1.totalBytes());
        m.put("truncatedBytes", raw.truncatedBytes() + m1.truncatedBytes() + h1.truncatedBytes());
        m.put("corruptBytes", raw.corruptBytes() + m1.corruptBytes() + h1.corruptBytes());
        return m;
    }

    public long minuteMark() { return m1Mark; }
    public long hourMark() { return h1Mark; }

    @Override
    public synchronized void close() throws IOException {
        raw.close();
        m1.close();
        h1.close();
    }
}

package pulsewatch.test;

import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import pulsewatch.core.App;
import pulsewatch.store.AuditLog;
import pulsewatch.store.Bucket;
import pulsewatch.store.CheckResult;
import pulsewatch.store.DocStore;
import pulsewatch.store.SegmentLog;
import pulsewatch.store.TsStore;
import pulsewatch.util.Json;

/** 存储层：分段日志、时间序列汇总、文档库，包括撕裂写入和损坏恢复。 */
public final class StoreTest {
    private StoreTest() {}

    private static List<String> readAll(SegmentLog log) throws IOException {
        List<String> out = new ArrayList<>();
        log.scan(Long.MIN_VALUE, Long.MAX_VALUE, (ts, p) -> {
            byte[] b = new byte[p.remaining()];
            p.get(b);
            out.add(ts + ":" + new String(b, StandardCharsets.UTF_8));
        });
        return out;
    }

    private static Path onlySegment(Path dir) throws IOException {
        try (var st = Files.list(dir)) {
            return st.filter(p -> p.toString().endsWith(".seg")).sorted().reduce((a, b) -> b).orElseThrow();
        }
    }

    public static void testSegmentAppendScanReopen() throws IOException {
        Path d = T.tmp("seg");
        try (SegmentLog log = new SegmentLog(d, "x", 1 << 20)) {
            for (int i = 0; i < 100; i++) log.append(1000 + i, ("r" + i).getBytes(StandardCharsets.UTF_8));
            T.eq(100, readAll(log).size(), "scan sees buffered records");
            List<String> part = new ArrayList<>();
            log.scan(1010, 1020, (ts, p) -> part.add("" + ts));
            T.eq(10, part.size(), "range is [from, to)");
        }
        try (SegmentLog log = new SegmentLog(d, "x", 1 << 20)) {
            List<String> all = readAll(log);
            T.eq(100, all.size(), "all records after reopen");
            T.eq("1000:r0", all.get(0), "first");
            T.eq(0L, log.truncatedBytes(), "clean file has no torn tail");
            log.append(5000, "more".getBytes(StandardCharsets.UTF_8));
            T.eq(101, readAll(log).size(), "append after reopen");
        }
    }

    public static void testSegmentRotationAndRetention() throws IOException {
        Path d = T.tmp("segrot");
        try (SegmentLog log = new SegmentLog(d, "x", 4096)) {
            byte[] payload = new byte[200];
            for (int i = 0; i < 200; i++) log.append(i * 1000L, payload);
            T.check(log.segmentCount() > 5, "rotated into several segments: " + log.segmentCount());
            T.eq(200L, log.recordCount(), "count");
            int deleted = log.deleteBefore(100_000);
            T.check(deleted > 0, "old segments deleted");
            List<Long> left = new ArrayList<>();
            log.scan(Long.MIN_VALUE, Long.MAX_VALUE, (ts, p) -> left.add(ts));
            T.check(left.stream().anyMatch(t -> t >= 100_000), "newer data kept");
            T.check(left.stream().filter(t -> t >= 100_000).count() == 100, "nothing at or after the cutoff was lost");
        }
        // 重新打开时已封闭的段通过 .idx 快速加载，结果必须一致
        try (SegmentLog log = new SegmentLog(d, "x", 4096)) {
            long n = log.recordCount();
            T.check(n >= 100 && n < 200, "count after reopen " + n);
        }
    }

    public static void testTornTailIsTruncated() throws IOException {
        Path d = T.tmp("torn");
        try (SegmentLog log = new SegmentLog(d, "x", 1 << 20)) {
            for (int i = 0; i < 50; i++) log.append(i, ("payload-" + i).getBytes(StandardCharsets.UTF_8));
        }
        Path seg = onlySegment(d);
        long full = Files.size(seg);
        // 在最后一条记录中间截断，模拟写到一半断电
        for (int cut : new int[] {1, 5, 13, 20}) {
            try (RandomAccessFile raf = new RandomAccessFile(seg.toFile(), "rw")) {
                raf.setLength(full - cut);
            }
            try (SegmentLog log = new SegmentLog(d, "x", 1 << 20)) {
                List<String> all = readAll(log);
                T.eq(49, all.size(), "torn record dropped, others intact (cut " + cut + ")");
                T.check(log.truncatedBytes() > 0, "truncation reported");
                log.append(999, "after".getBytes(StandardCharsets.UTF_8));
            }
            try (SegmentLog log = new SegmentLog(d, "x", 1 << 20)) {
                List<String> all = readAll(log);
                T.eq(50, all.size(), "append after recovery is readable");
                T.eq("999:after", all.get(49), "new record follows the valid prefix");
                T.eq(0L, log.truncatedBytes(), "second open is clean");
            }
            full = Files.size(seg);
        }
    }

    public static void testGarbageTailIsTruncated() throws IOException {
        Path d = T.tmp("garbage");
        try (SegmentLog log = new SegmentLog(d, "x", 1 << 20)) {
            for (int i = 0; i < 10; i++) log.append(i, new byte[] {1, 2, 3});
        }
        Path seg = onlySegment(d);
        try (RandomAccessFile raf = new RandomAccessFile(seg.toFile(), "rw")) {
            raf.seek(raf.length());
            byte[] junk = new byte[300];
            new java.util.Random(7).nextBytes(junk);
            junk[0] = (byte) 0xA5; junk[1] = 0x5A; // 伪造一个同步标记，校验和必然对不上
            raf.write(junk);
        }
        try (SegmentLog log = new SegmentLog(d, "x", 1 << 20)) {
            T.eq(10, readAll(log).size(), "valid records survive");
            T.eq(300L, log.truncatedBytes(), "junk removed");
        }
    }

    public static void testMidFileCorruptionSkipsOnlyDamagedRecords() throws IOException {
        Path d = T.tmp("mid");
        try (SegmentLog log = new SegmentLog(d, "x", 1 << 20)) {
            for (int i = 0; i < 100; i++) log.append(i, ("payload-number-" + i).getBytes(StandardCharsets.UTF_8));
        }
        Path seg = onlySegment(d);
        byte[] data = Files.readAllBytes(seg);
        int pos = data.length / 2;
        for (int i = 0; i < 6; i++) data[pos + i] ^= 0x5f; // 位翻转
        Files.write(seg, data);
        try (SegmentLog log = new SegmentLog(d, "x", 1 << 20)) {
            List<String> all = readAll(log);
            T.check(all.size() >= 98 && all.size() < 100, "only the damaged record(s) lost: " + all.size());
            T.eq("99:payload-number-99", all.get(all.size() - 1), "records after the damage still readable");
            T.check(log.corruptBytes() > 0, "corruption reported");
            T.eq(0L, log.truncatedBytes(), "file with valid tail is not truncated");
        }
    }

    public static void testCorruptHeaderIsQuarantined() throws IOException {
        Path d = T.tmp("hdr");
        try (SegmentLog log = new SegmentLog(d, "x", 1 << 20)) {
            log.append(1, new byte[] {1});
        }
        Path seg = onlySegment(d);
        byte[] data = Files.readAllBytes(seg);
        data[0] = 'Z';
        Files.write(seg, data);
        try (SegmentLog log = new SegmentLog(d, "x", 1 << 20)) {
            T.eq(0, readAll(log).size(), "damaged segment not read");
            log.append(2, new byte[] {2});
            T.eq(1, readAll(log).size(), "store still usable");
        }
        try (var st = Files.list(d)) {
            T.check(st.anyMatch(p -> p.toString().endsWith(".corrupt")), "damaged file kept for inspection");
        }
        // 空文件（刚创建就崩溃）也能恢复
        Path d2 = T.tmp("hdr0");
        Files.write(d2.resolve("x-0000000001.seg"), new byte[3]);
        try (SegmentLog log = new SegmentLog(d2, "x", 1 << 20)) {
            log.append(1, new byte[] {1});
            T.eq(1, readAll(log).size(), "recovered from partial header");
        }
    }

    public static void testOversizedPayloadRejected() throws IOException {
        Path d = T.tmp("big");
        try (SegmentLog log = new SegmentLog(d, "x", 1 << 20)) {
            T.throwsEx(IOException.class, () -> log.append(1, new byte[70_000]), "payload limit");
        }
    }

    private static CheckResult r(long id, long ts, int status, int lat) {
        return new CheckResult(id, ts, status, lat, 200, -1, status == CheckResult.DOWN ? "timeout" : "ok");
    }

    public static void testRollupMath() throws IOException {
        Path d = T.tmp("ts");
        long base = 1_800_000_000_000L - (1_800_000_000_000L % TsStore.HOUR); // 整点
        try (TsStore ts = new TsStore(d, base)) {
            ts.setGraceMs(0);
            // 第一分钟：延迟 10..100（10 个样本），其中一个失败
            for (int i = 1; i <= 10; i++) ts.append(r(1, base + i * 1000, CheckResult.UP, i * 10));
            ts.append(r(1, base + 20_000, CheckResult.DOWN, 5000));
            ts.append(r(1, base + 21_000, CheckResult.DEGRADED, 500));
            // 第二分钟：另一个监控
            ts.append(r(2, base + 61_000, CheckResult.UP, 7));
            ts.compact(base + 2 * TsStore.MINUTE);
            List<Bucket> m = ts.queryRollup(false, 1, base, base + TsStore.HOUR);
            T.eq(1, m.size(), "one minute bucket for monitor 1");
            Bucket b = m.get(0);
            T.eq(base, b.ts(), "bucket start");
            T.eq(12, b.count(), "count");
            T.eq(11, b.up(), "up includes degraded");
            T.eq(1, b.degraded(), "degraded");
            T.eq(11, b.latN(), "latency samples exclude failures");
            T.eq(10, b.min(), "min");
            T.eq(500, b.max(), "max");
            T.near((550 + 500) / 11.0, b.avg(), 0.001, "avg");
            T.eq(500, b.p95(), "p95 nearest rank of 11 samples is the 11th");
            T.near(11 / 12.0, b.uptime(), 1e-9, "uptime");
            T.eq(1, ts.queryRollup(false, 2, base, base + TsStore.HOUR).size(), "monitor 2 bucket");
            T.eq(0, ts.queryRollup(true, 1, base, base + TsStore.HOUR).size(), "hour not closed yet");
            ts.compact(base + TsStore.HOUR + 1);
            List<Bucket> h = ts.queryRollup(true, 1, base, base + TsStore.HOUR);
            T.eq(1, h.size(), "hour bucket");
            T.eq(12, h.get(0).count(), "hour count");
            T.eq(500, h.get(0).p95(), "hour p95 from raw samples");
            // 重复汇总不产生重复桶
            ts.compact(base + TsStore.HOUR + 2);
            T.eq(1, ts.queryRollup(true, 1, base, base + TsStore.HOUR).size(), "idempotent");
        }
    }

    public static void testPercentile() {
        T.eq(0, TsStore.percentile(new int[0], 0.95), "empty");
        T.eq(5, TsStore.percentile(new int[] {5}, 0.95), "single");
        int[] hundred = new int[100];
        for (int i = 0; i < 100; i++) hundred[i] = i + 1;
        T.eq(95, TsStore.percentile(hundred, 0.95), "p95 of 1..100");
        T.eq(50, TsStore.percentile(hundred, 0.50), "median of 1..100");
        T.eq(100, TsStore.percentile(hundred, 1.0), "max");
    }

    public static void testUptimeWindowsMatchIndividualQueries() throws IOException {
        long now = 1_800_000_000_000L + 1234;
        try (TsStore ts = new TsStore(T.tmp("windows"), now)) {
            for (int h : new int[]{721, 720, 169, 168, 25, 24, 0}) {
                ts.append(r(1, now - h * TsStore.HOUR, h % 2 == 0 ? CheckResult.UP : CheckResult.DOWN, 5));
            }
            long[] days = {1, 7, 30};
            for (long id : new long[]{1, 99}) {
                long[][] counts = ts.uptimeWindows(id, now);
                for (int i = 0; i < days.length; i++) {
                    long[] expected = ts.uptimeCounts(id, now - days[i] * TsStore.DAY, now + 1);
                    T.check(java.util.Arrays.equals(counts[i], expected), "window " + days[i]);
                }
            }
        }
    }

    public static void testUptimeCacheSurvivesRestartAndCrash() throws IOException {
        Path d = T.tmp("tsr");
        long base = 1_800_000_000_000L - (1_800_000_000_000L % TsStore.DAY);
        try (TsStore ts = new TsStore(d, base)) {
            ts.setGraceMs(0);
            // 昨天：100 次里 10 次失败；今天（未汇总）：4 次里 1 次失败
            for (int i = 0; i < 100; i++) ts.append(r(1, base - TsStore.DAY + i * 60_000L, i < 10 ? CheckResult.DOWN : CheckResult.UP, 20));
            ts.compact(base);
            for (int i = 0; i < 4; i++) ts.append(r(1, base + i * 1000L, i == 0 ? CheckResult.DOWN : CheckResult.UP, 20));
            T.near(0.9, ts.uptime(1, base - TsStore.DAY, base), 1e-9, "yesterday");
            T.near(93 / 104.0, ts.uptime(1, base - TsStore.DAY, base + TsStore.HOUR), 1e-9, "both days");
            T.check(Double.isNaN(ts.uptime(99, base - TsStore.DAY, base)), "unknown monitor has no uptime");
            ts.sync();
        }
        long now = base + 10_000;
        try (TsStore ts = new TsStore(d, now)) {
            T.near(0.9, ts.uptime(1, base - TsStore.DAY, base), 1e-9, "yesterday after restart (from hour rollups)");
            T.near(93 / 104.0, ts.uptime(1, base - TsStore.DAY, base + TsStore.HOUR), 1e-9, "open hour rebuilt from raw, no double counting");
            List<long[]> days = ts.daily(1, 3, now);
            T.eq(3, days.size(), "three days");
            T.eq(100L, days.get(1)[1], "yesterday checks");
            T.eq(90L, days.get(1)[2], "yesterday up");
            T.eq(4L, days.get(2)[1], "today checks");
            T.eq(0L, days.get(0)[1], "day before has no data");
            T.eq(4, ts.recent(1, 10).size(), "recent checks reloaded");
            T.eq(base + 3000, ts.recent(1, 10).get(0).ts(), "newest first");
        }
        // 撕裂 raw 尾部后仍能打开，且只丢最后一条
        Path seg = onlySegment(d.resolve("raw"));
        try (RandomAccessFile raf = new RandomAccessFile(seg.toFile(), "rw")) {
            raf.setLength(raf.length() - 7);
        }
        try (TsStore ts = new TsStore(d, now)) {
            T.eq(3, ts.queryRaw(1, base, base + TsStore.HOUR, 100).size(), "one raw record lost to the torn tail");
            T.check(((Number) ts.stats().get("truncatedBytes")).longValue() > 0, "reported in stats");
        }
    }

    public static void testCrashBetweenRollupAndMarkerRecomputesWithoutDuplicates() throws IOException {
        Path d = T.tmp("tsc");
        long base = 1_800_000_000_000L - (1_800_000_000_000L % TsStore.HOUR);
        try (TsStore ts = new TsStore(d, base)) {
            ts.setGraceMs(0);
            for (int i = 0; i < 30; i++) ts.append(r(1, base + i * 1000L, CheckResult.UP, 10 + i));
            ts.compact(base + TsStore.MINUTE);
            ts.sync();
        }
        // 把 m1 段尾部的提交标记砍掉，模拟"桶写了但标记没写完"就崩溃
        Path seg = onlySegment(d.resolve("m1"));
        try (RandomAccessFile raf = new RandomAccessFile(seg.toFile(), "rw")) {
            raf.setLength(raf.length() - 24);
        }
        try (TsStore ts = new TsStore(d, base + 2 * TsStore.MINUTE)) {
            ts.setGraceMs(0);
            ts.compact(base + 2 * TsStore.MINUTE);
            List<Bucket> m = ts.queryRollup(false, 1, base, base + TsStore.HOUR);
            T.eq(1, m.size(), "bucket appears exactly once after recompute");
            T.eq(30, m.get(0).count(), "same content");
        }
    }

    public static void testRetentionKeepsUnrolledRaw() throws IOException {
        Path d = T.tmp("tsret");
        long day = TsStore.DAY;
        long base = 1_800_000_000_000L - (1_800_000_000_000L % day);
        try (TsStore ts = new TsStore(d, base, 4096)) {
            ts.setGraceMs(0);
            for (int i = 0; i < 2000; i++) ts.append(r(1, base + i * 60_000L, CheckResult.UP, 10));
            long end = base + 2000 * 60_000L;
            long rawBefore = ((Number) ts.stats().get("rawSegments")).longValue();
            T.check(rawBefore > 5, "several raw segments");
            // 还没汇总：即使保留期只有 1 天且数据"很旧"，也不能删
            T.eq(0, ts.retain(end + 30 * day, 1, 30, 400), "nothing deleted before rollup");
            ts.compact(end + 30 * day);
            int deleted = ts.retain(end + 30 * day, 1, 60, 400);
            T.check(deleted > 0, "raw segments deleted after rollup");
            T.check(ts.queryRollup(true, 1, base, end).size() >= 33, "hourly rollups survive raw deletion");
            T.near(1.0, ts.uptime(1, base, end), 1e-9, "uptime still known");
        }
    }

    public static void testLongMessageTruncatedSafely() throws IOException {
        Path d = T.tmp("tsmsg");
        try (TsStore ts = new TsStore(d, 1_800_000_000_000L)) {
            String msg = "错误".repeat(200);
            ts.append(new CheckResult(1, 1_800_000_000_000L, CheckResult.DOWN, 1, 70000, 99999, msg));
            CheckResult back = ts.queryRaw(1, 0, Long.MAX_VALUE, 10).get(0);
            T.check(back.message().length() > 10 && back.message().length() < 100, "message truncated");
            T.check(msg.startsWith(back.message()), "truncated on a character boundary");
            T.eq(Short.MAX_VALUE + 0, back.code(), "code clamped");
        }
    }

    // ---------- DocStore ----------

    public static void testDocStoreBasics() throws IOException {
        Path f = T.tmp("doc").resolve("meta.json");
        DocStore s = new DocStore(f, 2, App.META_MIGRATIONS);
        Map<String, Object> a = s.put("monitors", Json.obj("name", "a"));
        T.eq(1L, a.get("id"), "id assigned");
        T.eq(1L, a.get("version"), "version starts at 1");
        a.put("name", "changed locally");
        T.eq("a", s.get("monitors", 1).get("name"), "returned objects are copies");
        Map<String, Object> b = s.put("monitors", Json.obj("id", 1L, "version", 1L, "name", "b"));
        T.eq(2L, b.get("version"), "version bumped");
        T.throwsEx(DocStore.ConflictException.class, () -> s.put("monitors", Json.obj("id", 1L, "version", 1L, "name", "stale")), "stale version rejected");
        T.eq("b", s.get("monitors", 1).get("name"), "stale write did not land");
        s.setSection("settings", Json.obj("k", "v"));
        DocStore s2 = new DocStore(f, 2, App.META_MIGRATIONS);
        T.eq("b", s2.get("monitors", 1).get("name"), "persisted");
        T.eq("v", s2.section("settings").get("k"), "section persisted");
        T.eq(2L, s2.put("monitors", Json.obj("name", "c")).get("id"), "id sequence continues after reload");
        T.check(s2.delete("monitors", 1), "delete");
        T.check(!s2.delete("monitors", 1), "delete twice is false");
        T.check(!Files.exists(f.resolveSibling("meta.json.tmp")), "no temp file left behind");
    }

    public static void testDocStoreLeftoverTmpIgnored() throws IOException {
        Path f = T.tmp("doctmp").resolve("meta.json");
        DocStore s = new DocStore(f, 2, App.META_MIGRATIONS);
        s.put("monitors", Json.obj("name", "kept"));
        // 模拟写临时文件写到一半时崩溃
        Files.writeString(f.resolveSibling("meta.json.tmp"), "{\"format\":\"pulsewatch-doc\",\"collec");
        DocStore s2 = new DocStore(f, 2, App.META_MIGRATIONS);
        T.eq("kept", s2.get("monitors", 1).get("name"), "old version intact");
        T.check(!Files.exists(f.resolveSibling("meta.json.tmp")), "stale temp file removed");
    }

    public static void testDocStoreCorruptFallsBackToBackup() throws IOException {
        Path f = T.tmp("doccor").resolve("meta.json");
        DocStore s = new DocStore(f, 2, App.META_MIGRATIONS);
        s.put("monitors", Json.obj("name", "one"));
        new DocStore(f, 2, App.META_MIGRATIONS); // 成功打开一次会留下 .bak
        Files.writeString(f, Files.readString(f).substring(0, 40)); // 截断正式文件
        DocStore s2 = new DocStore(f, 2, App.META_MIGRATIONS);
        T.check(s2.recoveredFromBackup(), "recovered from backup");
        T.eq("one", s2.get("monitors", 1).get("name"), "data from backup");
        T.check(Files.exists(f.resolveSibling("meta.json.corrupt")), "corrupt file preserved");
        // 没有备份时拒绝启动，而不是悄悄清空
        Path g = T.tmp("doccor2").resolve("meta.json");
        Files.writeString(g, "not json at all");
        T.throwsEx(DocStore.StoreException.class, () -> new DocStore(g, 2, App.META_MIGRATIONS), "corrupt without backup must fail loudly");
        T.eq("not json at all", Files.readString(g), "corrupt file left untouched");
    }

    public static void testDocStoreMigration() throws IOException {
        Path f = T.tmp("docmig").resolve("meta.json");
        Files.writeString(f, "{\"format\":\"pulsewatch-doc\",\"schemaVersion\":1,\"seq\":3,\"collections\":{\"monitors\":["
                + "{\"id\":3,\"name\":\"old\",\"maxRetries\":4}]},\"sections\":{}}");
        DocStore s = new DocStore(f, 2, App.META_MIGRATIONS);
        Map<String, Object> m = s.get("monitors", 3);
        T.eq(4L, m.get("retries"), "field renamed by migration");
        T.check(!m.containsKey("maxRetries"), "old field gone");
        T.check(m.get("tags") instanceof List, "tags defaulted");
        T.contains(Files.readString(f), "\"schemaVersion\":2", "file rewritten at new version");
        Path g = T.tmp("docmig2").resolve("meta.json");
        Files.writeString(g, "{\"format\":\"pulsewatch-doc\",\"schemaVersion\":99,\"collections\":{},\"sections\":{}}");
        DocStore.StoreException e = T.throwsEx(DocStore.StoreException.class, () -> new DocStore(g, 2, App.META_MIGRATIONS), "newer schema refused");
        T.contains(e.getMessage(), "99", "message names the version");
    }

    public static void testDocStoreAtomicUpdateUnderContention() throws Exception {
        Path f = T.tmp("docupd").resolve("ops.json");
        DocStore s = new DocStore(f, 1, List.of());
        s.setAutoSave(false);
        s.put("c", Json.obj("n", 0L));
        Thread[] ts = new Thread[8];
        for (int i = 0; i < ts.length; i++) {
            ts[i] = new Thread(() -> {
                for (int k = 0; k < 500; k++) {
                    try {
                        s.update("c", 1, x -> x.put("n", Json.lng(x, "n", 0) + 1), false);
                    } catch (IOException e) {
                        throw new RuntimeException(e);
                    }
                }
            });
            ts[i].start();
        }
        for (Thread t : ts) t.join();
        T.eq(4000L, s.get("c", 1).get("n"), "no lost updates");
        s.flush();
        T.eq(4000L, new DocStore(f, 1, List.of()).get("c", 1).get("n"), "flushed");
    }

    public static void testAuditLogTailAndCorruptLines() throws IOException {
        Path f = T.tmp("audit").resolve("audit.log");
        AuditLog a = new AuditLog(f, 2000);
        for (int i = 0; i < 5; i++) a.append(i, "u", "act" + i, "t", "line\nbreak", "ip");
        Files.writeString(f, "garbage line\n", java.nio.file.StandardOpenOption.APPEND);
        a.append(9, "u", "last", "t", "", "ip");
        List<Map<String, Object>> tail = a.tail(3);
        T.eq(3, tail.size(), "limit");
        T.eq("last", tail.get(0).get("action"), "newest first");
        T.eq("act4", tail.get(1).get("action"), "garbage skipped");
        for (int i = 0; i < 100; i++) a.append(i, "u", "fill", "t", "x".repeat(50), "ip");
        T.check(Files.exists(f.resolveSibling("audit.log.1")), "rotated");
        long cur = Files.readAllLines(f).size(), old = Files.readAllLines(f.resolveSibling("audit.log.1")).size();
        T.check(cur > 0 && old > 0, "both files have entries");
        T.eq((int) (cur + old), a.tail(1000).size(), "tail spans the rotated file");
    }
}

package pulsewatch.core;

import java.io.IOException;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.channels.OverlappingFileLockException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import pulsewatch.alert.AlertEngine;
import pulsewatch.alert.Notifier;
import pulsewatch.store.AuditLog;
import pulsewatch.store.DocStore;
import pulsewatch.store.TsStore;
import pulsewatch.util.Json;
import pulsewatch.util.Log;
import pulsewatch.util.TimeSource;

/**
 * 应用核心：打开数据目录（带独占锁）、装配存储 / 引擎 / 告警，并运行后台维护任务。
 * 服务端和离线命令行共用这个类。
 */
public final class App implements AutoCloseable {
    /** 元数据文件的 schema 版本。 */
    public static final int META_VERSION = 2;
    public static final int OPS_VERSION = 1;

    /** v1 → v2：监控的 maxRetries 字段改名为 retries；补上缺失的 tags。 */
    public static final List<DocStore.Migration> META_MIGRATIONS = List.of(doc -> {
        Map<String, Object> cs = Json.map(doc, "collections");
        if (cs != null) {
            for (Object o : Json.list(cs, "monitors")) {
                if (!(o instanceof Map)) continue;
                Map<String, Object> m = Json.asMap(o);
                if (m.containsKey("maxRetries") && !m.containsKey("retries")) m.put("retries", m.remove("maxRetries"));
                m.putIfAbsent("tags", new java.util.ArrayList<>());
            }
        }
        doc.put("schemaVersion", 2);
        return doc;
    });

    /** 数据目录已被另一个进程占用。 */
    public static final class LockedException extends IOException {
        private static final long serialVersionUID = 1L;
        public LockedException(String m) { super(m); }
    }

    public final Config cfg;
    public final TimeSource clock;
    public final DocStore meta;
    public final DocStore ops;
    public final TsStore ts;
    public final AuditLog audit;
    public final NetPolicy policy;
    public final Checkers checkers;
    public final Notifier notifier;
    public final AlertEngine alerts;
    public final Engine engine;
    public final EventBus bus = new EventBus();
    public final long startedAt;
    private final FileChannel lockChannel;
    private final FileLock lock;
    private Thread housekeeper;
    private volatile boolean running;
    private boolean closed;

    public App(Config cfg, TimeSource clock) throws IOException {
        this.cfg = cfg;
        this.clock = clock;
        this.startedAt = clock.now();
        Files.createDirectories(cfg.dataDir);
        lockChannel = FileChannel.open(cfg.dataDir.resolve(".lock"), StandardOpenOption.CREATE, StandardOpenOption.WRITE);
        FileLock l;
        try {
            l = lockChannel.tryLock();
        } catch (OverlappingFileLockException e) {
            l = null;
        }
        if (l == null) {
            lockChannel.close();
            throw new LockedException(cfg.dataDir.toString());
        }
        lock = l;
        try {
            meta = new DocStore(cfg.dataDir.resolve("meta.json"), META_VERSION, META_MIGRATIONS);
            ops = new DocStore(cfg.dataDir.resolve("ops.json"), OPS_VERSION, List.of());
            ops.setAutoSave(false);
            if (meta.section("settings").isEmpty()) meta.setSection("settings", Validate.defaultSettings());
            ts = new TsStore(cfg.dataDir.resolve("ts"), clock.now());
            audit = new AuditLog(cfg.dataDir.resolve("audit.log"), 5L << 20);
            policy = new NetPolicy(cfg.denyPrivateTargets);
            checkers = new Checkers(policy, cfg.maxBodyBytes);
            notifier = new Notifier(meta, ops, clock, policy, cfg.dataDir.resolve("notify"));
            alerts = new AlertEngine(meta, ops, notifier);
            engine = new Engine(meta, ops, ts, checkers, alerts, bus, clock, cfg.maxConcurrency);
        } catch (IOException | RuntimeException e) {
            lock.release();
            lockChannel.close();
            throw e;
        }
    }

    public Map<String, Object> settings() {
        Map<String, Object> s = Validate.defaultSettings();
        s.putAll(meta.section("settings"));
        return s;
    }

    public Set<Long> ids(String coll) {
        Set<Long> s = new HashSet<>();
        for (Map<String, Object> m : meta.list(coll)) s.add(Json.lng(m, "id", 0));
        return s;
    }

    /** 启动调度、通知投递和后台维护。 */
    public synchronized void start() {
        if (running) return;
        running = true;
        engine.start();
        notifier.start();
        housekeeper = Thread.ofPlatform().daemon().name("pw-housekeeper").start(() -> {
            long n = 0;
            while (running) {
                try {
                    Thread.sleep(1000);
                } catch (InterruptedException e) {
                    return;
                }
                n++;
                try {
                    housekeep(n);
                } catch (IOException | RuntimeException e) {
                    Log.error("housekeeping error", e);
                }
            }
        });
    }

    /** 周期性维护：刷盘、汇总、保留期清理、状态持久化、重复提醒。 */
    public void housekeep(long n) throws IOException {
        long now = clock.now();
        if (n % 2 == 0) ts.sync();
        if (n % 5 == 0) engine.tickAlerts(now);
        if (n % 10 == 0) ts.compact(now);
        if (n % 15 == 0) {
            engine.persistStates();
            alerts.persist(now);
            ops.flush();
        }
        if (n % 600 == 5) {
            Map<String, Object> s = settings();
            int deleted = ts.retain(now, Json.integer(s, "rawDays", 7), Json.integer(s, "m1Days", 30), Json.integer(s, "h1Days", 400));
            if (deleted > 0) Log.info("retention removed " + deleted + " segment(s)");
        }
    }

    /** 优雅关闭：停调度，等在途检查，汇总并把所有存储刷到磁盘。 */
    @Override
    public synchronized void close() {
        if (closed) return;
        closed = true;
        running = false;
        if (housekeeper != null) housekeeper.interrupt();
        try { engine.stop(); } catch (RuntimeException e) { Log.error("engine stop", e); }
        notifier.stop();
        checkers.close();
        try {
            engine.persistStates();
            alerts.persist(clock.now());
            ops.flush();
            meta.flush();
        } catch (IOException | RuntimeException e) {
            Log.error("flush on shutdown failed", e);
        }
        try { ts.compact(clock.now()); } catch (IOException | RuntimeException e) { Log.error("compact on shutdown failed", e); }
        try { ts.close(); } catch (IOException e) { Log.error("ts close failed", e); }
        try {
            lock.release();
            lockChannel.close();
        } catch (IOException e) {
            // 进程退出时锁会自动释放
        }
    }
}

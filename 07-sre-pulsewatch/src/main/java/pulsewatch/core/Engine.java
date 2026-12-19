package pulsewatch.core;

import java.io.IOException;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.PriorityQueue;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Semaphore;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;
import pulsewatch.alert.AlertEngine;
import pulsewatch.store.CheckResult;
import pulsewatch.store.DocStore;
import pulsewatch.store.TsStore;
import pulsewatch.util.Json;
import pulsewatch.util.Log;
import pulsewatch.util.TimeSource;

/**
 * 调度与处理引擎。
 *
 * 一个调度线程按到期时间（单调时钟，不受墙上时钟跳变影响）从优先队列取任务，
 * 每次检查在一个虚拟线程里执行，并发数由信号量限制；同一监控上一次检查没结束时跳过本轮（不重叠）。
 * 首次调度带随机抖动，避免所有监控同时发起请求。
 */
public final class Engine {
    private record Task(long dueNanos, long id, int gen) {}

    private final DocStore meta;
    private final DocStore ops;
    private final TsStore ts;
    private final Checkers checkers;
    private final AlertEngine alerts;
    private final EventBus bus;
    private final TimeSource clock;
    private final Map<Long, MonitorDef> defs = new ConcurrentHashMap<>();
    private final Map<Long, MonitorState> states = new ConcurrentHashMap<>();
    private final Map<String, Long> pushTokens = new ConcurrentHashMap<>();
    private final Map<Long, Integer> gens = new ConcurrentHashMap<>();
    private final Set<Long> running = ConcurrentHashMap.newKeySet();
    private final PriorityQueue<Task> queue = new PriorityQueue<>((a, b) -> Long.compare(a.dueNanos, b.dueNanos));
    private final ReentrantLock qlock = new ReentrantLock();
    private final Condition qcond = qlock.newCondition();
    private final Semaphore permits;
    private volatile boolean runningFlag;
    private Thread scheduler;

    // 指标
    public final AtomicLong checksTotal = new AtomicLong();
    public final AtomicLong checksFailed = new AtomicLong();
    public final AtomicLong skippedOverlap = new AtomicLong();
    public final AtomicLong lagSumMs = new AtomicLong();
    public final AtomicLong lagCount = new AtomicLong();
    public final AtomicLong lagMaxMs = new AtomicLong();

    public Engine(DocStore meta, DocStore ops, TsStore ts, Checkers checkers, AlertEngine alerts, EventBus bus,
            TimeSource clock, int maxConcurrency) {
        this.meta = meta;
        this.ops = ops;
        this.ts = ts;
        this.checkers = checkers;
        this.alerts = alerts;
        this.bus = bus;
        this.clock = clock;
        this.permits = new Semaphore(Math.max(1, maxConcurrency));
        Map<String, Object> saved = ops.section("states");
        for (Map.Entry<String, Object> e : saved.entrySet()) {
            try {
                if (e.getValue() instanceof Map) states.put(Long.parseLong(e.getKey()), MonitorState.fromMap(Json.asMap(e.getValue())));
            } catch (NumberFormatException ex) {
                // 忽略坏键
            }
        }
        reconcileIncidents();
        sync();
    }

    /** 启动时对齐"状态里记的进行中事件"和事件表，修复崩溃留下的不一致。 */
    private void reconcileIncidents() {
        Set<Long> open = new HashSet<>();
        for (Map<String, Object> inc : ops.list("incidents")) {
            if (!"open".equals(Json.str(inc, "status", ""))) continue;
            long mid = Json.lng(inc, "monitorId", 0);
            long id = Json.lng(inc, "id", 0);
            MonitorState st = states.get(mid);
            if (st != null && st.openIncidentId == id && meta.get("monitors", mid) != null) {
                open.add(id);
            } else {
                closeIncident(inc, Math.max(Json.lng(inc, "startedAt", 0), clock.now()), "orphaned");
            }
        }
        for (MonitorState st : states.values()) {
            if (st.openIncidentId != 0 && !open.contains(st.openIncidentId)) st.openIncidentId = 0;
        }
    }

    public synchronized void start() {
        if (runningFlag) return;
        runningFlag = true;
        scheduler = Thread.ofPlatform().daemon().name("pw-scheduler").start(this::loop);
    }

    public synchronized void stop() {
        runningFlag = false;
        qlock.lock();
        try { qcond.signalAll(); } finally { qlock.unlock(); }
        if (scheduler != null) {
            try { scheduler.join(2000); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        }
        // 等正在执行的检查结束（最多几秒），以便它们的结果落盘
        long deadline = System.nanoTime() + 3_000_000_000L;
        while (!running.isEmpty() && System.nanoTime() < deadline) {
            try { Thread.sleep(20); } catch (InterruptedException e) { Thread.currentThread().interrupt(); break; }
        }
    }

    public MonitorDef def(long id) { return defs.get(id); }
    public MonitorState state(long id) { return states.get(id); }
    public int monitorCount() { return defs.size(); }
    public List<MonitorDef> allDefs() { return new ArrayList<>(defs.values()); }

    /** 从存储重新加载全部监控定义，按变化增删调度。配置改动后调用。 */
    public synchronized void sync() {
        long now = clock.now();
        Set<Long> seen = new HashSet<>();
        pushTokens.clear();
        for (Map<String, Object> mm : meta.list("monitors")) {
            MonitorDef d = new MonitorDef(mm);
            seen.add(d.id);
            MonitorDef old = defs.put(d.id, d);
            MonitorState st = states.computeIfAbsent(d.id, k -> new MonitorState());
            if (d.type.equals("push")) pushTokens.put(d.token, d.id);
            boolean reschedule = old == null || old.intervalSec != d.intervalSec || old.paused != d.paused;
            synchronized (st) {
                if (d.paused && !st.status.equals("paused")) {
                    st.status = "paused";
                    st.since = now;
                    st.failures = 0;
                    st.slowSince = 0;
                    if (st.openIncidentId != 0) {
                        Map<String, Object> inc = ops.get("incidents", st.openIncidentId);
                        if (inc != null) closeIncident(inc, now, "paused");
                        st.openIncidentId = 0;
                    }
                } else if (!d.paused && st.status.equals("paused")) {
                    st.status = "unknown";
                    st.since = now;
                    st.failures = 0;
                    st.lastHeartbeatAt = 0;
                    st.transitions.clear();
                    st.flapping = false;
                }
            }
            if (reschedule) {
                int gen = gens.merge(d.id, 1, Integer::sum);
                if (!d.paused) {
                    long period = periodNanos(d);
                    long jitter = ThreadLocalRandom.current().nextLong(Math.min(period, 5_000_000_000L) + 1);
                    enqueue(new Task(System.nanoTime() + (old == null && runningFlag ? Math.min(jitter, 1_000_000_000L) : jitter), d.id, gen));
                }
            }
        }
        for (Long id : new ArrayList<>(defs.keySet())) {
            if (seen.contains(id)) continue;
            defs.remove(id);
            gens.merge(id, 1, Integer::sum);
            MonitorState st = states.remove(id);
            if (st != null) {
                synchronized (st) {
                    if (st.openIncidentId != 0) {
                        Map<String, Object> inc = ops.get("incidents", st.openIncidentId);
                        if (inc != null) closeIncident(inc, now, "deleted");
                        st.openIncidentId = 0;
                    }
                }
            }
            ts.forget(id);
        }
    }

    private static long periodNanos(MonitorDef d) {
        // push 监控没有主动检查，只需要定期判断心跳是否超期
        long sec = d.type.equals("push") ? Math.max(1, Math.min(d.intervalSec, 10)) : d.intervalSec;
        return sec * 1_000_000_000L;
    }

    private void enqueue(Task t) {
        qlock.lock();
        try {
            queue.add(t);
            qcond.signalAll();
        } finally {
            qlock.unlock();
        }
    }

    private void loop() {
        while (runningFlag) {
            Task t = null;
            qlock.lock();
            try {
                Task head = queue.peek();
                if (head == null) {
                    qcond.awaitNanos(500_000_000L);
                } else {
                    long wait = head.dueNanos - System.nanoTime();
                    if (wait > 0) qcond.awaitNanos(Math.min(wait, 500_000_000L));
                    else t = queue.poll();
                }
            } catch (InterruptedException e) {
                return;
            } finally {
                qlock.unlock();
            }
            if (t != null) {
                try {
                    dispatch(t);
                } catch (RuntimeException e) {
                    Log.error("dispatch error", e);
                }
            }
        }
    }

    private void dispatch(Task t) {
        MonitorDef d = defs.get(t.id);
        if (d == null || d.paused || gens.getOrDefault(t.id, 0) != t.gen) return;
        long now = System.nanoTime();
        long period = periodNanos(d);
        long next = t.dueNanos + period;
        if (next < now) next = now + period; // 落后太多就不追赶，直接从现在重新排
        enqueue(new Task(next, t.id, t.gen));
        if (d.type.equals("push")) {
            evaluatePush(d);
            return;
        }
        if (!running.add(d.id)) {
            skippedOverlap.incrementAndGet();
            return;
        }
        final long due = t.dueNanos;
        Thread.startVirtualThread(() -> {
            try {
                permits.acquire();
                try {
                    long lag = Math.max(0, (System.nanoTime() - due) / 1_000_000);
                    lagSumMs.addAndGet(lag);
                    lagCount.incrementAndGet();
                    lagMaxMs.accumulateAndGet(lag, Math::max);
                    Checkers.Outcome o = checkers.run(d);
                    process(d, o.toResult(d.id, clock.now()), o.certNotAfter());
                } finally {
                    permits.release();
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } catch (RuntimeException e) {
                Log.error("check failed for monitor " + d.id, e);
            } finally {
                running.remove(d.id);
            }
        });
    }

    /** 立即执行一次检查（同步），返回结果；该监控正在检查时返回 null。 */
    public CheckResult checkNow(long id) {
        MonitorDef d = defs.get(id);
        if (d == null || d.paused || d.type.equals("push")) return null;
        if (!running.add(id)) return null;
        try {
            Checkers.Outcome o = checkers.run(d);
            CheckResult r = o.toResult(id, clock.now());
            process(d, r, o.certNotAfter());
            return r;
        } finally {
            running.remove(id);
        }
    }

    /** 判断一个心跳监控是否超期（调度线程定期调用；公开以便测试用假时钟驱动）。 */
    public void evaluatePush(MonitorDef d) {
        MonitorState st = states.get(d.id);
        if (st == null) return;
        long now = clock.now();
        boolean miss;
        synchronized (st) {
            long base = Math.max(st.lastHeartbeatAt, d.resumedAt);
            long limit = (d.intervalSec + (long) d.graceSec) * 1000L;
            if (base > now) base = now; // 时钟回拨
            miss = now - base > limit && (now - st.lastMissAt >= d.intervalSec * 1000L || now < st.lastMissAt);
            if (miss) st.lastMissAt = now;
        }
        if (miss) process(d, new CheckResult(d.id, now, CheckResult.DOWN, 0, -1, -1, "heartbeat_missed"), 0);
    }

    /** 记录一次心跳。返回 null 表示令牌不存在，否则返回监控当前状态。 */
    public String heartbeat(String token) {
        Long id = token == null ? null : pushTokens.get(token);
        if (id == null) return null;
        MonitorDef d = defs.get(id);
        if (d == null) return null;
        if (d.paused) return "paused";
        long now = clock.now();
        MonitorState st = states.get(id);
        if (st == null) return null;
        synchronized (st) { st.lastHeartbeatAt = now; }
        process(d, new CheckResult(id, now, CheckResult.UP, 0, -1, -1, "heartbeat"), 0);
        return "up";
    }

    /** 处理一条检查结果：状态机 → 存储 → 事件开闭 → 告警 → 推送界面更新。 */
    public void process(MonitorDef d, CheckResult r, long certNotAfter) {
        MonitorState st = states.get(d.id);
        if (st == null) return;
        Map<String, Object> settings = meta.section("settings");
        int flapThreshold = Json.integer(settings, "flapThreshold", 6);
        long flapWindow = Json.lng(settings, "flapWindowSec", 600) * 1000L;
        boolean changed;
        synchronized (st) {
            MonitorDef cur = defs.get(d.id);
            if (cur == null || cur.paused || st.status.equals("paused")) return; // 检查期间被删除或暂停
            long now = r.ts();
            String before = st.status;
            if (r.certDays() >= 0) { st.certDays = r.certDays(); st.certNotAfter = certNotAfter; }
            else if (!d.type.equals("http") || !d.url.startsWith("https")) { st.certDays = -1; st.certNotAfter = 0; }
            EnumSet<StateMachine.Event> ev = StateMachine.apply(st, r, d.retries, flapThreshold, flapWindow);
            boolean slowNow = r.status() == CheckResult.DEGRADED && r.message() != null && r.message().startsWith("slow");
            if (slowNow) { if (st.slowSince == 0 || st.slowSince > now) st.slowSince = now; } else st.slowSince = 0;
            checksTotal.incrementAndGet();
            if (r.isDown()) checksFailed.incrementAndGet();
            try {
                ts.append(r);
            } catch (IOException e) {
                Log.error("cannot store check result", e);
            }
            try {
                if (ev.contains(StateMachine.Event.WENT_DOWN)) {
                    Map<String, Object> inc = st.openIncidentId == 0 ? null : ops.get("incidents", st.openIncidentId);
                    if (inc == null) {
                        inc = new LinkedHashMap<>();
                        inc.put("monitorId", d.id);
                        inc.put("monitorName", d.name);
                        inc.put("startedAt", st.firstFailureAt > 0 && st.firstFailureAt <= now ? st.firstFailureAt : now);
                        inc.put("endedAt", 0);
                        inc.put("durationMs", 0);
                        inc.put("status", "open");
                        inc.put("cause", st.lastMessage);
                        inc.put("ackBy", "");
                        inc.put("ackAt", 0);
                        inc.put("notes", new ArrayList<>());
                        inc = ops.put("incidents", inc);
                        st.openIncidentId = Json.lng(inc, "id", 0);
                        bus.publish("incident", Json.obj("id", inc.get("id"), "monitorId", d.id, "status", "open"));
                    }
                    alerts.onDown(d, st, inc, now, st.flapping);
                } else if (ev.contains(StateMachine.Event.FLAP_END) && st.status.equals("down") && st.openIncidentId != 0) {
                    // 抖动期间被抑制的宕机通知，在抖动结束且仍然宕机时补发
                    alerts.onDown(d, st, ops.get("incidents", st.openIncidentId), now, false);
                }
                if (!st.status.equals("down") && st.openIncidentId != 0) {
                    Map<String, Object> inc = ops.get("incidents", st.openIncidentId);
                    if (st.flapping) {
                        // 抖动中：不关闭事件，避免一次故障被切成一串短事件
                        if (ev.contains(StateMachine.Event.RECOVERED)) alerts.onRecovery(d, st, inc, now, true);
                    } else {
                        st.openIncidentId = 0;
                        if (inc != null) {
                            inc = closeIncident(inc, now, null);
                            alerts.onRecovery(d, st, inc, now, false);
                        }
                    }
                }
                alerts.onResult(d, st, now);
            } catch (IOException | RuntimeException e) {
                Log.error("incident/alert handling failed for monitor " + d.id, e);
            }
            changed = !before.equals(st.status);
        }
        bus.publish("monitor", Json.obj("id", d.id, "status", st.status, "latency", r.latencyMs(), "ts", r.ts(),
                "changed", changed));
    }

    private Map<String, Object> closeIncident(Map<String, Object> inc, long now, String resolution) {
        long id = Json.lng(inc, "id", 0);
        try {
            Map<String, Object> saved = ops.update("incidents", id, x -> {
                long started = Json.lng(x, "startedAt", now);
                long end = Math.max(started, now); // 时钟回拨时不产生负的持续时间
                x.put("endedAt", end);
                x.put("durationMs", end - started);
                x.put("status", "closed");
                if (resolution != null) x.put("resolution", resolution);
            }, true);
            if (saved == null) return inc;
            ops.trim("incidents", 5000, x -> "closed".equals(Json.str(x, "status", "")));
            bus.publish("incident", Json.obj("id", saved.get("id"), "monitorId", saved.get("monitorId"), "status", "closed"));
            return saved;
        } catch (IOException e) {
            Log.error("cannot close incident", e);
            return inc;
        }
    }

    /** 把运行时状态写入存储分区（非强制落盘，由调用方 flush）。 */
    public void persistStates() throws IOException {
        Map<String, Object> out = new LinkedHashMap<>();
        for (Map.Entry<Long, MonitorState> e : states.entrySet()) out.put(String.valueOf(e.getKey()), e.getValue().toMap());
        ops.setSection("states", out, false);
    }

    public void tickAlerts(long now) {
        alerts.tick(now, defs::get, states::get);
    }

    public int runningChecks() { return running.size(); }
}

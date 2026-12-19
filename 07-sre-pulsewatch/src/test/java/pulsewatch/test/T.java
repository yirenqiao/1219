package pulsewatch.test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Comparator;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import java.util.stream.Stream;

/** 测试辅助：断言、临时目录、等待条件。 */
public final class T {
    private T() {}

    /** 断言失败。 */
    public static final class Fail extends AssertionError {
        private static final long serialVersionUID = 1L;
        public Fail(String m) { super(m); }
    }

    private static final AtomicInteger SEQ = new AtomicInteger();

    public static void check(boolean cond, String msg) {
        if (!cond) throw new Fail(msg);
    }

    public static void eq(Object expected, Object actual, String msg) {
        // 整数按数值比较，避免 Integer / Long 混用造成的假失败
        if (expected instanceof Number a && actual instanceof Number b && !(expected instanceof Double) && !(actual instanceof Double)
                && a.longValue() == b.longValue()) return;
        if (!Objects.equals(expected, actual)) throw new Fail(msg + ": expected <" + expected + "> but was <" + actual + ">");
    }

    public static void near(double expected, double actual, double eps, String msg) {
        if (Math.abs(expected - actual) > eps) throw new Fail(msg + ": expected " + expected + " but was " + actual);
    }

    public static void contains(String haystack, String needle, String msg) {
        if (haystack == null || !haystack.contains(needle)) throw new Fail(msg + ": <" + needle + "> not found in <" + abbreviate(haystack) + ">");
    }

    public static void notContains(String haystack, String needle, String msg) {
        if (haystack != null && haystack.contains(needle)) throw new Fail(msg + ": <" + needle + "> unexpectedly found");
    }

    private static String abbreviate(String s) {
        return s == null ? "null" : s.length() > 400 ? s.substring(0, 400) + "…" : s;
    }

    /** 期望代码块抛出指定类型的异常。 */
    public interface Block { void run() throws Exception; }

    public static <X extends Throwable> X throwsEx(Class<X> type, Block b, String msg) {
        try {
            b.run();
        } catch (Throwable e) {
            if (type.isInstance(e)) return type.cast(e);
            throw new Fail(msg + ": expected " + type.getSimpleName() + " but got " + e);
        }
        throw new Fail(msg + ": expected " + type.getSimpleName() + " but nothing was thrown");
    }

    /** 在构建目录下创建一个新的临时目录。 */
    public static Path tmp(String name) throws IOException {
        Path base = Path.of(System.getProperty("pulsewatch.test.tmp", "build/test-tmp"));
        Path p = base.resolve(name + "-" + SEQ.incrementAndGet() + "-" + System.nanoTime() % 100000);
        Files.createDirectories(p);
        return p;
    }

    public static void deleteTree(Path p) throws IOException {
        if (!Files.exists(p)) return;
        try (Stream<Path> st = Files.walk(p)) {
            for (Path x : st.sorted(Comparator.reverseOrder()).toList()) Files.deleteIfExists(x);
        }
    }

    /** 轮询直到条件成立或超时。 */
    public static void await(BooleanSupplier cond, long timeoutMs, String msg) {
        long end = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < end) {
            if (cond.getAsBoolean()) return;
            try { Thread.sleep(20); } catch (InterruptedException e) { Thread.currentThread().interrupt(); break; }
        }
        if (!cond.getAsBoolean()) throw new Fail("timed out waiting: " + msg);
    }
}

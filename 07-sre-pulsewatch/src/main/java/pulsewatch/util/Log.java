package pulsewatch.util;

import java.io.PrintStream;
import java.time.Instant;

/** 很小的日志工具：输出到标准错误，带时间戳和级别。 */
public final class Log {
    private Log() {}

    private static volatile PrintStream out = System.err;
    private static volatile boolean quiet = Boolean.getBoolean("pulsewatch.quiet");

    public static void setQuiet(boolean q) { quiet = q; }
    public static void setOut(PrintStream p) { out = p; }

    public static void info(String msg) { if (!quiet) emit("INFO", msg); }
    public static void warn(String msg) { emit("WARN", msg); }
    public static void error(String msg, Throwable t) {
        emit("ERROR", msg + (t == null ? "" : ": " + t));
        if (t != null && Boolean.getBoolean("pulsewatch.debug")) t.printStackTrace(out);
    }

    private static void emit(String level, String msg) {
        // 去掉换行，避免日志注入
        String clean = msg.replace('\n', ' ').replace('\r', ' ');
        out.println(Instant.now() + " " + level + " " + clean);
    }
}

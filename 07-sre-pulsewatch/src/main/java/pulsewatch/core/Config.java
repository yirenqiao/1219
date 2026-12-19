package pulsewatch.core;

import java.nio.file.Path;
import java.util.Map;

/** 运行配置：命令行参数优先于环境变量，环境变量优先于默认值。 */
public final class Config {
    public String host = "127.0.0.1";
    public int port = 3800;
    public Path dataDir = Path.of("data");
    public boolean denyPrivateTargets = false;
    public int maxConcurrency = 64;
    public boolean secureCookie = false;
    public boolean trustProxy = false;
    /** 访问日志：stdout / off / 文件路径。 */
    public String accessLog = "stdout";
    public int minIntervalSec = 5;
    public boolean demo = false;
    public int demoPort = 3801;
    public int maxMonitors = 2000;
    /** 检查响应体最多读取的字节数。 */
    public int maxBodyBytes = 1 << 20;
    public int sessionHours = 12;

    public static Config fromEnv(Map<String, String> env) {
        Config c = new Config();
        c.host = env.getOrDefault("PULSEWATCH_HOST", c.host);
        c.port = intOf(env.get("PULSEWATCH_PORT"), c.port);
        c.dataDir = Path.of(env.getOrDefault("PULSEWATCH_DATA_DIR", "data"));
        c.denyPrivateTargets = boolOf(env.get("PULSEWATCH_DENY_PRIVATE_TARGETS"), false);
        c.maxConcurrency = intOf(env.get("PULSEWATCH_MAX_CONCURRENCY"), c.maxConcurrency);
        c.secureCookie = boolOf(env.get("PULSEWATCH_SECURE_COOKIE"), false);
        c.trustProxy = boolOf(env.get("PULSEWATCH_TRUST_PROXY"), false);
        c.accessLog = env.getOrDefault("PULSEWATCH_ACCESS_LOG", c.accessLog);
        c.minIntervalSec = intOf(env.get("PULSEWATCH_MIN_INTERVAL_SEC"), c.minIntervalSec);
        c.demoPort = intOf(env.get("PULSEWATCH_DEMO_PORT"), c.demoPort);
        c.maxMonitors = intOf(env.get("PULSEWATCH_MAX_MONITORS"), c.maxMonitors);
        return c;
    }

    /** 应用形如 --port 3800 的命令行选项；未知选项返回 false。 */
    public boolean applyFlag(String name, String value) {
        switch (name) {
            case "host": host = value; return true;
            case "port": port = intOf(value, -1); return port > 0 && port < 65536;
            case "data": dataDir = Path.of(value); return true;
            case "deny-private-targets": denyPrivateTargets = boolOf(value, true); return true;
            case "max-concurrency": maxConcurrency = intOf(value, -1); return maxConcurrency > 0;
            case "secure-cookie": secureCookie = boolOf(value, true); return true;
            case "trust-proxy": trustProxy = boolOf(value, true); return true;
            case "access-log": accessLog = value; return true;
            case "min-interval": minIntervalSec = intOf(value, -1); return minIntervalSec > 0;
            case "demo": demo = boolOf(value, true); return true;
            case "demo-port": demoPort = intOf(value, -1); return demoPort > 0 && demoPort < 65536;
            default: return false;
        }
    }

    /** 这些选项是开关，不带值。 */
    public static boolean isSwitch(String name) {
        return name.equals("deny-private-targets") || name.equals("secure-cookie") || name.equals("trust-proxy")
                || name.equals("demo");
    }

    private static int intOf(String s, int def) {
        if (s == null || s.isBlank()) return def;
        try { return Integer.parseInt(s.trim()); } catch (NumberFormatException e) { return def; }
    }

    private static boolean boolOf(String s, boolean def) {
        if (s == null || s.isBlank()) return def;
        String v = s.trim().toLowerCase(java.util.Locale.ROOT);
        return v.equals("1") || v.equals("true") || v.equals("yes") || v.equals("on");
    }
}

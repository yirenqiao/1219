package pulsewatch.util;

/**
 * JDK 自带 HttpServer 的调优参数。
 * 这些系统属性只在 HttpServer 的配置类第一次加载时读取一次，所以必须在进程里创建任何 HttpServer
 * （包括内置演示目标）之前设置；因此入口处和各个用到 HttpServer 的类的静态初始化里都会调用 apply()。
 */
public final class ServerTuning {
    private ServerTuning() {}

    private static boolean applied;

    public static synchronized void apply() {
        if (applied) return;
        applied = true;
        // 读请求的最长时间和空闲连接回收：缓解只发半个请求的慢速连接
        setDefault("sun.net.httpserver.maxReqTime", "10");
        setDefault("sun.net.httpserver.idleInterval", "30");
        setDefault("jdk.httpserver.maxConnections", "2000");
        setDefault("sun.net.httpserver.maxReqHeaders", "100");
        // 关闭 Nagle：否则响应头和响应体分两次写出时，会和客户端的延迟确认叠加出约 40 毫秒的固定延迟
        setDefault("sun.net.httpserver.nodelay", "true");
    }

    private static void setDefault(String k, String v) {
        if (System.getProperty(k) == null) System.setProperty(k, v);
    }
}

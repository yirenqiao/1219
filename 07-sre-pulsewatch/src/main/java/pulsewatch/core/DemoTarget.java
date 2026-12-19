package pulsewatch.core;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;

/**
 * 内置的演示目标服务：只监听回环地址，提供几种行为不同的端点，
 * 让演示监控有东西可查，而不需要访问任何外部主机。
 *   /ok 正常；/json 返回含关键字的 JSON；/slow 故意慢；/flaky 每 5 分钟里有 40 秒返回 503；
 *   /down 永远 503；/redirect 跳到 /ok。另在 端口+1 上开一个只接受连接的 TCP 端口。
 */
public final class DemoTarget implements AutoCloseable {
    static {
        pulsewatch.util.ServerTuning.apply();
    }

    private final HttpServer http;
    private final ServerSocket tcp;
    private volatile boolean closed;

    public DemoTarget(int port) throws IOException {
        InetAddress lo = InetAddress.getLoopbackAddress();
        http = HttpServer.create(new InetSocketAddress(lo, port), 64);
        // 用平台线程：JDK HttpServer 的阻塞读在 synchronized 里，会把虚拟线程钉在载体线程上
        http.setExecutor(Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "pw-demo-http");
            t.setDaemon(true);
            return t;
        }));
        http.createContext("/", this::handle);
        tcp = new ServerSocket(port == 0 ? 0 : port + 1, 16, lo);
    }

    public void start() {
        http.start();
        Thread.ofVirtual().name("pw-demo-tcp").start(() -> {
            while (!closed) {
                try (Socket s = tcp.accept()) {
                    s.getOutputStream().write("PulseWatch demo TCP\n".getBytes(StandardCharsets.UTF_8));
                } catch (IOException e) {
                    if (closed) return;
                }
            }
        });
    }

    public int httpPort() { return http.getAddress().getPort(); }
    public int tcpPort() { return tcp.getLocalPort(); }

    private void handle(HttpExchange ex) throws IOException {
        try (ex) {
            ex.getRequestBody().close();
            String p = ex.getRequestURI().getPath();
            int code = 200;
            String body;
            String type = "text/plain; charset=utf-8";
            switch (p) {
                case "/ok" -> body = "PulseWatch demo target: OK\n";
                case "/json" -> { body = "{\"status\":\"healthy\",\"demo\":true}\n"; type = "application/json"; }
                case "/slow" -> {
                    try { Thread.sleep(450 + (System.nanoTime() % 300)); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
                    body = "slow but alive\n";
                }
                case "/flaky" -> {
                    boolean bad = (System.currentTimeMillis() / 1000) % 300 < 40;
                    code = bad ? 503 : 200;
                    body = bad ? "temporarily unavailable\n" : "fine for now\n";
                }
                case "/down" -> { code = 503; body = "this demo endpoint is always down\n"; }
                case "/redirect" -> {
                    ex.getResponseHeaders().set("Location", "/ok");
                    code = 302;
                    body = "";
                }
                default -> { code = 404; body = "not found\n"; }
            }
            byte[] b = body.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", type);
            ex.sendResponseHeaders(code, b.length == 0 ? -1 : b.length);
            if (b.length > 0) ex.getResponseBody().write(b);
        }
    }

    @Override
    public void close() {
        closed = true;
        http.stop(0);
        try { tcp.close(); } catch (IOException e) { /* 忽略 */ }
    }
}

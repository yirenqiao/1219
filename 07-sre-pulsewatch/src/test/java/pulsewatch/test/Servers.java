package pulsewatch.test;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;

/** 测试用的本地目标服务器：一个正常的 HTTP 服务器，和一个可以随意"使坏"的原始套接字服务器。全部只监听回环地址的临时端口。 */
public final class Servers {
    private Servers() {}

    /** 处理一个原始连接。 */
    public interface RawHandler {
        void handle(Socket s) throws Exception;
    }

    /** 原始 TCP 服务器：每个连接交给 handler，用来模拟挂起、乱码、无限响应体等异常目标。 */
    public static final class Raw implements AutoCloseable {
        private final ServerSocket ss;
        private final List<Socket> open = new CopyOnWriteArrayList<>();
        private volatile boolean closed;

        public Raw(RawHandler h) throws IOException {
            ss = new ServerSocket(0, 50, InetAddress.getLoopbackAddress());
            Thread.ofVirtual().start(() -> {
                while (!closed) {
                    try {
                        Socket s = ss.accept();
                        open.add(s);
                        Thread.ofVirtual().start(() -> {
                            try (s) {
                                h.handle(s);
                            } catch (Exception e) {
                                // 客户端断开等
                            } finally {
                                open.remove(s);
                            }
                        });
                    } catch (IOException e) {
                        return;
                    }
                }
            });
        }

        public int port() { return ss.getLocalPort(); }
        public String url(String path) { return "http://127.0.0.1:" + port() + path; }

        @Override
        public void close() throws IOException {
            closed = true;
            ss.close();
            for (Socket s : open) {
                try { s.close(); } catch (IOException e) { /* 忽略 */ }
            }
        }
    }

    /** 读到请求头结束（空行）为止。 */
    public static void readRequestHead(Socket s) throws IOException {
        var in = s.getInputStream();
        int state = 0, b;
        while (state < 4 && (b = in.read()) >= 0) {
            if ((state % 2 == 0 && b == '\r') || (state % 2 == 1 && b == '\n')) state++; else state = b == '\r' ? 1 : 0;
        }
    }

    /** 普通 HTTP 测试服务器，路径 → 行为由调用方注册。 */
    public static final class Web implements AutoCloseable {
        public final HttpServer http;
        public final List<String> bodies = new CopyOnWriteArrayList<>();
        public final List<String> requests = new CopyOnWriteArrayList<>();
        public volatile int status = 200;
        public volatile String body = "hello world";

        public Web() throws IOException {
            http = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 50);
            http.setExecutor(Executors.newCachedThreadPool(r -> {
                Thread t = new Thread(r, "test-web");
                t.setDaemon(true);
                return t;
            }));
            // 默认端点：返回可变的状态码和内容，并记录请求
            http.createContext("/", ex -> {
                record(ex);
                respond(ex, status, body);
            });
            http.start();
        }

        public void record(HttpExchange ex) throws IOException {
            String b = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            bodies.add(b);
            requests.add(ex.getRequestMethod() + " " + ex.getRequestURI() + " " + ex.getRequestHeaders().entrySet());
        }

        public static void respond(HttpExchange ex, int code, String body) throws IOException {
            byte[] b = body.getBytes(StandardCharsets.UTF_8);
            boolean head = ex.getRequestMethod().equals("HEAD");
            ex.sendResponseHeaders(code, b.length == 0 || head ? -1 : b.length);
            if (b.length > 0 && !head) {
                try (OutputStream os = ex.getResponseBody()) {
                    os.write(b);
                }
            }
            ex.close();
        }

        public int port() { return http.getAddress().getPort(); }
        public String url(String path) { return "http://127.0.0.1:" + port() + path; }

        @Override
        public void close() { http.stop(0); }
    }
}

package pulsewatch.core;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.ConnectException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.net.UnknownHostException;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.channels.UnresolvedAddressException;
import java.nio.charset.StandardCharsets;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.time.Duration;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLEngine;
import javax.net.ssl.SSLException;
import javax.net.ssl.SSLSession;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509ExtendedTrustManager;
import pulsewatch.store.CheckResult;

/**
 * 各类型检查的执行器：HTTP(S)、TCP、DNS。
 * 结果消息的格式是 "原因码" 或 "原因码: 细节"，原因码由界面和通知按语言翻译。
 */
public final class Checkers implements AutoCloseable {

    /** 一次检查的完整结论。 */
    public record Outcome(int status, int latencyMs, int code, int certDays, long certNotAfter, String message) {
        public CheckResult toResult(long monitorId, long ts) {
            return new CheckResult(monitorId, ts, status, latencyMs, code, certDays, message);
        }
    }

    private static final int MAX_REDIRECTS = 5;
    private final NetPolicy policy;
    private final int maxBodyBytes;
    private final ExecutorService exec = Executors.newVirtualThreadPerTaskExecutor();
    private final ScheduledExecutorService watchdog = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "pw-check-watchdog");
        t.setDaemon(true);
        return t;
    });
    private final HttpClient verifying;
    private final HttpClient trusting;

    public Checkers(NetPolicy policy, int maxBodyBytes) {
        this.policy = policy;
        this.maxBodyBytes = maxBodyBytes;
        this.verifying = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
                .version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(30)).executor(exec).build();
        this.trusting = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
                .version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(30)).executor(exec)
                .sslContext(trustAllContext()).build();
    }

    private static SSLContext trustAllContext() {
        try {
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(null, new TrustManager[] {new X509ExtendedTrustManager() {
                // 仅用于用户明确关闭证书校验的监控项
                @Override public void checkClientTrusted(X509Certificate[] c, String a, Socket s) {}
                @Override public void checkServerTrusted(X509Certificate[] c, String a, Socket s) {}
                @Override public void checkClientTrusted(X509Certificate[] c, String a, SSLEngine e) {}
                @Override public void checkServerTrusted(X509Certificate[] c, String a, SSLEngine e) {}
                @Override public void checkClientTrusted(X509Certificate[] c, String a) {}
                @Override public void checkServerTrusted(X509Certificate[] c, String a) {}
                @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            }}, null);
            return ctx;
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    public Outcome run(MonitorDef m) {
        long t0 = System.nanoTime();
        try {
            return switch (m.type) {
                case "http" -> http(m, t0);
                case "tcp" -> tcp(m, t0);
                case "dns" -> dns(m, t0);
                default -> down(t0, -1, "error: unsupported type");
            };
        } catch (RuntimeException e) {
            return down(t0, -1, "error: " + brief(e));
        }
    }

    private static int elapsed(long t0) { return (int) Math.min(Integer.MAX_VALUE, (System.nanoTime() - t0) / 1_000_000); }

    private static Outcome down(long t0, int code, String msg) {
        return new Outcome(CheckResult.DOWN, elapsed(t0), code, -1, 0, msg);
    }

    private static String brief(Throwable e) {
        String s = e.getMessage();
        if (s == null || s.isBlank()) s = e.getClass().getSimpleName();
        s = s.replaceAll("[\\r\\n\\t]+", " ");
        return s.length() > 120 ? s.substring(0, 120) : s;
    }

    // ---------- HTTP ----------

    private Outcome http(MonitorDef m, long t0) {
        long deadline = t0 + m.timeoutSec * 1_000_000_000L;
        URI uri;
        try {
            uri = URI.create(m.url);
        } catch (IllegalArgumentException e) {
            return down(t0, -1, "error: invalid url");
        }
        String method = m.method;
        String reqBody = m.body;
        HttpClient client = m.tlsVerify ? verifying : trusting;
        int hops = 0;
        HttpResponse<InputStream> resp;
        byte[] body;
        while (true) {
            try {
                if (uri.getHost() == null) return down(t0, -1, "error: invalid url");
                policy.resolve(uri.getHost());
            } catch (UnknownHostException e) {
                return down(t0, -1, "dns_failed");
            } catch (NetPolicy.Blocked e) {
                return down(t0, -1, "blocked_target");
            }
            long remainMs = (deadline - System.nanoTime()) / 1_000_000;
            if (remainMs <= 0) return down(t0, -1, "timeout");
            CompletableFuture<HttpResponse<InputStream>> f = null;
            try {
                HttpRequest.Builder b = HttpRequest.newBuilder(uri).timeout(Duration.ofMillis(remainMs));
                boolean hasBody = reqBody != null && !reqBody.isEmpty() && !method.equals("GET") && !method.equals("HEAD");
                b.method(method, hasBody ? HttpRequest.BodyPublishers.ofString(reqBody) : HttpRequest.BodyPublishers.noBody());
                boolean ua = false;
                for (var h : m.headers.entrySet()) {
                    b.header(h.getKey(), h.getValue());
                    if (h.getKey().equalsIgnoreCase("user-agent")) ua = true;
                }
                if (!ua) b.header("User-Agent", "PulseWatch/" + Version.VERSION);
                f = client.sendAsync(b.build(), HttpResponse.BodyHandlers.ofInputStream());
                resp = f.get(remainMs, TimeUnit.MILLISECONDS);
            } catch (TimeoutException e) {
                f.cancel(true);
                return down(t0, -1, "timeout");
            } catch (ExecutionException e) {
                return down(t0, -1, classify(e.getCause() == null ? e : e.getCause()));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                if (f != null) f.cancel(true);
                return down(t0, -1, "error: interrupted");
            } catch (IllegalArgumentException e) {
                return down(t0, -1, "error: " + brief(e));
            }
            int code = resp.statusCode();
            boolean redirect = code == 301 || code == 302 || code == 303 || code == 307 || code == 308;
            String loc = resp.headers().firstValue("location").orElse(null);
            if (m.followRedirects && redirect && loc != null) {
                closeQuietly(resp.body());
                if (++hops > MAX_REDIRECTS) return down(t0, code, "too_many_redirects");
                try {
                    uri = uri.resolve(new URI(loc.trim()));
                } catch (java.net.URISyntaxException | IllegalArgumentException e) {
                    return down(t0, code, "bad_response: invalid redirect");
                }
                String sc = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                if (!sc.equals("http") && !sc.equals("https")) return down(t0, code, "bad_response: invalid redirect");
                if (code == 303 || ((code == 301 || code == 302) && !method.equals("GET") && !method.equals("HEAD"))) {
                    method = "GET";
                    reqBody = "";
                }
                continue;
            }
            // 读取响应体（有上限）；到期由看门狗关闭流，防止挂起或无限响应体
            InputStream in = resp.body();
            long remain = (deadline - System.nanoTime()) / 1_000_000;
            boolean[] timedOut = {false};
            ScheduledFuture<?> wd = watchdog.schedule(() -> { timedOut[0] = true; closeQuietly(in); },
                    Math.max(1, remain), TimeUnit.MILLISECONDS);
            try {
                body = readCapped(in, maxBodyBytes);
            } catch (IOException e) {
                wd.cancel(false);
                closeQuietly(in);
                return down(t0, code, timedOut[0] ? "timeout" : classify(e));
            }
            wd.cancel(false);
            closeQuietly(in);
            if (timedOut[0]) return down(t0, code, "timeout");
            break;
        }
        int latency = elapsed(t0);
        int code = resp.statusCode();
        int certDays = -1;
        long notAfter = 0;
        SSLSession ssl = resp.sslSession().orElse(null);
        if (ssl != null) {
            try {
                Certificate[] chain = ssl.getPeerCertificates();
                if (chain.length > 0 && chain[0] instanceof X509Certificate x) {
                    notAfter = x.getNotAfter().getTime();
                    certDays = (int) Math.max(-1, Math.min(30000, Math.floorDiv(notAfter - System.currentTimeMillis(), 86_400_000L)));
                    if (notAfter < System.currentTimeMillis()) certDays = 0;
                }
            } catch (javax.net.ssl.SSLPeerUnverifiedException e) {
                // 拿不到证书就不报告证书信息
            }
        }
        if (!m.statusOk(code)) return new Outcome(CheckResult.DOWN, latency, code, certDays, notAfter, "status_mismatch: " + code);
        if (!m.keyword.isEmpty()) {
            String text = new String(body, StandardCharsets.UTF_8);
            switch (m.keywordMode) {
                case "absent":
                    if (text.contains(m.keyword)) return new Outcome(CheckResult.DOWN, latency, code, certDays, notAfter, "keyword_present");
                    break;
                case "regex":
                    Boolean ok = regexFind(m, text);
                    if (ok == null) return new Outcome(CheckResult.DOWN, latency, code, certDays, notAfter, "regex_timeout");
                    if (!ok) return new Outcome(CheckResult.DOWN, latency, code, certDays, notAfter, "regex_nomatch");
                    break;
                default:
                    if (!text.contains(m.keyword)) return new Outcome(CheckResult.DOWN, latency, code, certDays, notAfter, "keyword_missing");
            }
        }
        if (m.maxResponseMs > 0 && latency > m.maxResponseMs) {
            return new Outcome(CheckResult.DEGRADED, latency, code, certDays, notAfter, "slow");
        }
        if (certDays >= 0 && m.certWarnDays > 0 && certDays <= m.certWarnDays) {
            return new Outcome(CheckResult.DEGRADED, latency, code, certDays, notAfter, "cert_expiring: " + certDays);
        }
        return new Outcome(CheckResult.UP, latency, code, certDays, notAfter, "ok");
    }

    /** 带截止时间的字符序列：正则回溯失控时让匹配中途抛出，避免 ReDoS 拖死检查线程。 */
    private static final class DeadlineSeq implements CharSequence {
        final CharSequence s; final long deadline; int n;
        DeadlineSeq(CharSequence s, long deadline) { this.s = s; this.deadline = deadline; }
        @Override public int length() { return s.length(); }
        @Override public char charAt(int i) {
            if ((++n & 0xfff) == 0 && System.nanoTime() > deadline) throw new IllegalStateException("regex deadline");
            return s.charAt(i);
        }
        @Override public CharSequence subSequence(int a, int b) { return new DeadlineSeq(s.subSequence(a, b), deadline); }
        @Override public String toString() { return s.toString(); }
    }

    /** 返回 null 表示匹配超时。 */
    static Boolean regexFind(MonitorDef m, String text) {
        if (m.regex == null) return Boolean.FALSE;
        try {
            return m.regex.matcher(new DeadlineSeq(text, System.nanoTime() + 2_000_000_000L)).find();
        } catch (IllegalStateException | StackOverflowError e) {
            return null;
        }
    }

    private static byte[] readCapped(InputStream in, int cap) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(4096);
        byte[] buf = new byte[8192];
        int total = 0;
        while (total < cap) {
            int n = in.read(buf, 0, Math.min(buf.length, cap - total));
            if (n < 0) break;
            out.write(buf, 0, n);
            total += n;
        }
        return out.toByteArray();
    }

    private static void closeQuietly(InputStream in) {
        try { in.close(); } catch (IOException | RuntimeException e) { /* 忽略 */ }
    }

    private static String classify(Throwable e) {
        for (Throwable c = e; c != null; c = c.getCause()) {
            if (c instanceof UnresolvedAddressException || c instanceof UnknownHostException) return "dns_failed";
        }
        if (e instanceof HttpTimeoutException || e instanceof SocketTimeoutException) return "timeout";
        if (e instanceof SSLException) return "tls_error: " + brief(e);
        if (e instanceof ConnectException) return "connect_failed";
        for (Throwable c = e.getCause(); c != null; c = c.getCause()) {
            if (c instanceof SSLException) return "tls_error: " + brief(c);
            if (c instanceof ConnectException) return "connect_failed";
        }
        return "bad_response: " + brief(e);
    }

    // ---------- TCP ----------

    private Outcome tcp(MonitorDef m, long t0) {
        InetAddress addr;
        try {
            addr = policy.resolve(m.host)[0];
        } catch (UnknownHostException e) {
            return down(t0, -1, "dns_failed");
        } catch (NetPolicy.Blocked e) {
            return down(t0, -1, "blocked_target");
        }
        try (Socket s = new Socket()) {
            s.connect(new InetSocketAddress(addr, m.port), m.timeoutSec * 1000);
        } catch (SocketTimeoutException e) {
            return down(t0, -1, "timeout");
        } catch (IOException e) {
            return down(t0, -1, "connect_failed");
        }
        int latency = elapsed(t0);
        if (m.maxResponseMs > 0 && latency > m.maxResponseMs) return new Outcome(CheckResult.DEGRADED, latency, -1, -1, 0, "slow");
        return new Outcome(CheckResult.UP, latency, -1, -1, 0, "ok");
    }

    // ---------- DNS ----------

    private Outcome dns(MonitorDef m, long t0) {
        CompletableFuture<InetAddress[]> f = CompletableFuture.supplyAsync(() -> {
            try {
                return InetAddress.getAllByName(m.host);
            } catch (UnknownHostException e) {
                return null;
            }
        }, exec);
        InetAddress[] addrs;
        try {
            addrs = f.get(m.timeoutSec, TimeUnit.SECONDS);
        } catch (TimeoutException e) {
            f.cancel(true);
            return down(t0, -1, "timeout");
        } catch (ExecutionException e) {
            return down(t0, -1, "dns_failed");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return down(t0, -1, "error: interrupted");
        }
        if (addrs == null || addrs.length == 0) return down(t0, -1, "dns_failed");
        int latency = elapsed(t0);
        if (!m.expectedAddress.isEmpty()) {
            boolean found = false;
            InetAddress want;
            try {
                want = InetAddress.getByName(m.expectedAddress);
            } catch (UnknownHostException e) {
                want = null;
            }
            StringBuilder got = new StringBuilder();
            for (InetAddress a : addrs) {
                if (a.equals(want)) found = true;
                if (got.length() < 80) got.append(got.length() == 0 ? "" : ",").append(a.getHostAddress());
            }
            if (!found) return new Outcome(CheckResult.DOWN, latency, -1, -1, 0, "address_mismatch: " + got);
        }
        return new Outcome(CheckResult.UP, latency, -1, -1, 0, "ok");
    }

    @Override
    public void close() {
        watchdog.shutdownNow();
        exec.shutdownNow();
    }
}

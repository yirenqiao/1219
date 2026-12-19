package pulsewatch.test;

import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsServer;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.util.Map;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import pulsewatch.core.Checkers;
import pulsewatch.core.Config;
import pulsewatch.core.MonitorDef;
import pulsewatch.core.NetPolicy;
import pulsewatch.core.Validate;
import pulsewatch.store.CheckResult;
import pulsewatch.util.Json;

/** 检查器：对本地测试服务器做真实的 HTTP / TCP / DNS 检查，包括各种恶劣目标。 */
public final class CheckerTest {
    private CheckerTest() {}

    private static MonitorDef http(String url, Object... extra) {
        Config cfg = new Config();
        cfg.minIntervalSec = 1;
        Map<String, Object> in = Json.obj("name", "t", "type", "http", "url", url, "timeoutSec", 2, "retries", 0);
        for (int i = 0; i + 1 < extra.length; i += 2) in.put((String) extra[i], extra[i + 1]);
        return new MonitorDef(Validate.monitor(in, null, cfg, 0));
    }

    private static Checkers checkers() { return new Checkers(new NetPolicy(false), 1 << 20); }

    public static void testHttpBasicsStatusAndKeyword() throws Exception {
        try (Servers.Web web = new Servers.Web(); Checkers ck = checkers()) {
            Checkers.Outcome o = ck.run(http(web.url("/")));
            T.eq(CheckResult.UP, o.status(), "200 is up: " + o.message());
            T.eq(200, o.code(), "code");
            T.eq("ok", o.message(), "message");
            T.eq(-1, o.certDays(), "no cert on plain http");
            web.status = 503;
            o = ck.run(http(web.url("/")));
            T.eq(CheckResult.DOWN, o.status(), "503 is down");
            T.eq("status_mismatch: 503", o.message(), "reason");
            T.eq(CheckResult.UP, ck.run(http(web.url("/"), "expectedStatus", "200-299,503")).status(), "503 allowed by expected set");
            web.status = 200;
            T.eq(CheckResult.UP, ck.run(http(web.url("/"), "keyword", "hello")).status(), "keyword present");
            T.eq("keyword_missing", ck.run(http(web.url("/"), "keyword", "absent-word")).message(), "keyword missing");
            T.eq("keyword_present", ck.run(http(web.url("/"), "keyword", "world", "keywordMode", "absent")).message(), "forbidden keyword");
            T.eq(CheckResult.UP, ck.run(http(web.url("/"), "keyword", "^hel+o\\s\\w+$", "keywordMode", "regex")).status(), "regex match");
            T.eq("regex_nomatch", ck.run(http(web.url("/"), "keyword", "^\\d+$", "keywordMode", "regex")).message(), "regex no match");
            web.body = "状态：正常 ステータス";
            T.eq(CheckResult.UP, ck.run(http(web.url("/"), "keyword", "正常")).status(), "UTF-8 keyword");
        }
    }

    public static void testHttpMethodHeadersBody() throws Exception {
        try (Servers.Web web = new Servers.Web(); Checkers ck = checkers()) {
            Checkers.Outcome o = ck.run(http(web.url("/api?x=1"), "method", "POST", "body", "{\"ping\":true}",
                    "headers", Json.obj("X-Probe", "pw-test", "Content-Type", "application/json")));
            T.eq(CheckResult.UP, o.status(), "post ok");
            T.eq("{\"ping\":true}", web.bodies.get(0), "body delivered");
            String req = web.requests.get(0);
            T.contains(req, "POST /api?x=1", "method and path");
            T.contains(req.toLowerCase(), "x-probe=[pw-test]", "custom header");
            T.contains(req, "PulseWatch/", "default user agent");
            T.eq(CheckResult.UP, ck.run(http(web.url("/"), "method", "HEAD")).status(), "HEAD works");
        }
    }

    public static void testSlowResponseIsDegradedAndTimeoutIsDown() throws Exception {
        try (Servers.Web web = new Servers.Web(); Checkers ck = checkers()) {
            web.http.createContext("/slow", ex -> {
                try { Thread.sleep(300); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
                Servers.Web.respond(ex, 200, "late");
            });
            web.http.createContext("/hang", ex -> {
                try { Thread.sleep(10_000); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
                Servers.Web.respond(ex, 200, "too late");
            });
            Checkers.Outcome o = ck.run(http(web.url("/slow"), "maxResponseMs", 100));
            T.eq(CheckResult.DEGRADED, o.status(), "slow is degraded");
            T.eq("slow", o.message(), "reason");
            T.check(o.latencyMs() >= 300, "latency measured: " + o.latencyMs());
            T.eq(CheckResult.UP, ck.run(http(web.url("/slow"), "maxResponseMs", 5000)).status(), "within threshold");
            long t0 = System.currentTimeMillis();
            o = ck.run(http(web.url("/hang"), "timeoutSec", 1));
            long took = System.currentTimeMillis() - t0;
            T.eq("timeout", o.message(), "hang times out");
            T.check(took < 2500, "timeout honoured, took " + took);
        }
    }

    public static void testRedirects() throws Exception {
        try (Servers.Web web = new Servers.Web(); Checkers ck = checkers()) {
            web.http.createContext("/r1", ex -> { ex.getResponseHeaders().set("Location", "/r2"); Servers.Web.respond(ex, 302, ""); });
            web.http.createContext("/r2", ex -> { ex.getResponseHeaders().set("Location", web.url("/final")); Servers.Web.respond(ex, 301, ""); });
            web.http.createContext("/final", ex -> Servers.Web.respond(ex, 200, "landed"));
            web.http.createContext("/loop", ex -> { ex.getResponseHeaders().set("Location", "/loop"); Servers.Web.respond(ex, 302, ""); });
            web.http.createContext("/evil", ex -> { ex.getResponseHeaders().set("Location", "file:///etc/passwd"); Servers.Web.respond(ex, 302, ""); });
            web.http.createContext("/post", ex -> { web.record(ex); ex.getResponseHeaders().set("Location", "/landing"); Servers.Web.respond(ex, 303, ""); });
            web.http.createContext("/landing", ex -> { web.record(ex); Servers.Web.respond(ex, 200, "ok"); });
            T.eq(CheckResult.UP, ck.run(http(web.url("/r1"), "keyword", "landed")).status(), "follows relative and absolute redirects");
            Checkers.Outcome o = ck.run(http(web.url("/r1"), "followRedirects", false));
            T.eq("status_mismatch: 302", o.message(), "not followed when disabled");
            T.eq(CheckResult.UP, ck.run(http(web.url("/r1"), "followRedirects", false, "expectedStatus", "302")).status(), "302 can be the expected answer");
            long t0 = System.currentTimeMillis();
            o = ck.run(http(web.url("/loop")));
            T.eq("too_many_redirects", o.message(), "redirect loop detected");
            T.check(System.currentTimeMillis() - t0 < 2000, "loop detected quickly");
            T.contains(ck.run(http(web.url("/evil"))).message(), "bad_response", "non-http redirect refused");
            T.eq(CheckResult.UP, ck.run(http(web.url("/post"), "method", "POST", "body", "data")).status(), "303 after POST");
            T.contains(web.requests.get(web.requests.size() - 1), "GET /landing", "303 switches to GET");
            T.eq("", web.bodies.get(web.bodies.size() - 1), "body not resent");
        }
    }

    public static void testHostileTargets() throws Exception {
        byte[] chunk = new byte[65536];
        try (Checkers ck = new Checkers(new NetPolicy(false), 256 * 1024);
             Servers.Raw silent = new Servers.Raw(s -> Thread.sleep(20_000));
             Servers.Raw garbage = new Servers.Raw(s -> { s.getOutputStream().write("\u0000\u0001NOT HTTP AT ALL\r\n\r\n\u00ff".getBytes(StandardCharsets.ISO_8859_1)); s.getOutputStream().flush(); });
             Servers.Raw reset = new Servers.Raw(s -> { s.setSoLinger(true, 0); s.close(); });
             Servers.Raw infinite = new Servers.Raw(s -> {
                 Servers.readRequestHead(s);
                 OutputStream os = s.getOutputStream();
                 os.write("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                 while (true) { os.write("10000\r\n".getBytes(StandardCharsets.US_ASCII)); os.write(chunk); os.write("\r\n".getBytes(StandardCharsets.US_ASCII)); }
             });
             Servers.Raw drip = new Servers.Raw(s -> {
                 Servers.readRequestHead(s);
                 OutputStream os = s.getOutputStream();
                 os.write("HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                 while (true) { os.write('x'); os.flush(); Thread.sleep(200); }
             });
             Servers.Raw hugeHeader = new Servers.Raw(s -> {
                 Servers.readRequestHead(s);
                 OutputStream os = s.getOutputStream();
                 os.write("HTTP/1.1 200 OK\r\n".getBytes(StandardCharsets.US_ASCII));
                 byte[] line = ("X-Junk: " + "a".repeat(8000) + "\r\n").getBytes(StandardCharsets.US_ASCII);
                 for (int i = 0; i < 100_000; i++) os.write(line);
             })) {
            long t0 = System.currentTimeMillis();
            Checkers.Outcome o = ck.run(http(silent.url("/"), "timeoutSec", 1));
            T.eq(CheckResult.DOWN, o.status(), "silent server is down");
            T.eq("timeout", o.message(), "silent server times out");
            T.check(System.currentTimeMillis() - t0 < 2500, "bounded by timeout");

            o = ck.run(http(garbage.url("/"), "timeoutSec", 2));
            T.eq(CheckResult.DOWN, o.status(), "garbage is down: " + o.message());
            o = ck.run(http(reset.url("/"), "timeoutSec", 2));
            T.eq(CheckResult.DOWN, o.status(), "reset is down: " + o.message());

            t0 = System.currentTimeMillis();
            o = ck.run(http(infinite.url("/"), "timeoutSec", 5));
            T.eq(CheckResult.UP, o.status(), "infinite body: capped read still yields a verdict: " + o.message());
            T.check(System.currentTimeMillis() - t0 < 4000, "did not read forever");

            t0 = System.currentTimeMillis();
            o = ck.run(http(drip.url("/"), "timeoutSec", 1));
            T.eq("timeout", o.message(), "slow-drip body hits the total deadline");
            T.check(System.currentTimeMillis() - t0 < 2500, "drip bounded");

            t0 = System.currentTimeMillis();
            o = ck.run(http(hugeHeader.url("/"), "timeoutSec", 2));
            T.eq(CheckResult.DOWN, o.status(), "endless headers are down: " + o.message());
            T.check(System.currentTimeMillis() - t0 < 4000, "endless headers bounded");
        }
    }

    public static void testConnectionRefusedAndDnsFailure() throws Exception {
        int dead;
        try (ServerSocket ss = new ServerSocket(0, 1, InetAddress.getLoopbackAddress())) {
            dead = ss.getLocalPort();
        }
        try (Checkers ck = checkers()) {
            T.eq("connect_failed", ck.run(http("http://127.0.0.1:" + dead + "/")).message(), "refused");
            // .invalid 是保留顶级域，保证解析失败且不会发往外部主机
            T.eq("dns_failed", ck.run(http("http://no-such-host.invalid/")).message(), "dns failure");
        }
    }

    public static void testRegexBacktrackingIsBounded() throws Exception {
        try (Servers.Web web = new Servers.Web(); Checkers ck = checkers()) {
            // 这个模式在当前 JDK 上确实会指数级回溯（很多经典的 ReDoS 模式已被 JDK 自身优化掉）
            web.body = "a".repeat(30) + "b";
            long t0 = System.currentTimeMillis();
            Checkers.Outcome o = ck.run(http(web.url("/"), "keyword", "^(.*a){12}$", "keywordMode", "regex", "timeoutSec", 5));
            long took = System.currentTimeMillis() - t0;
            T.eq("regex_timeout", o.message(), "catastrophic regex aborted");
            T.check(took < 4500, "aborted in bounded time: " + took);
        }
    }

    public static void testDenyPrivatePolicyBlocksTargetsAndRedirects() throws Exception {
        try (Servers.Web web = new Servers.Web(); Checkers ck = new Checkers(new NetPolicy(true), 1 << 20)) {
            T.eq("blocked_target", ck.run(http(web.url("/"))).message(), "loopback blocked under deny policy");
            T.eq(0, web.requests.size(), "no request was sent");
            Config cfg = new Config();
            MonitorDef tcp = new MonitorDef(Validate.monitor(Json.obj("name", "t", "type", "tcp", "host", "127.0.0.1", "port", web.port()), null, cfg, 0));
            T.eq("blocked_target", ck.run(tcp).message(), "tcp blocked too");
        }
    }

    public static void testTcpAndDns() throws Exception {
        Config cfg = new Config();
        try (Servers.Web web = new Servers.Web(); Checkers ck = checkers()) {
            MonitorDef up = new MonitorDef(Validate.monitor(Json.obj("name", "t", "type", "tcp", "host", "127.0.0.1", "port", web.port(), "timeoutSec", 2), null, cfg, 0));
            T.eq(CheckResult.UP, ck.run(up).status(), "tcp open");
            int dead;
            try (ServerSocket ss = new ServerSocket(0, 1, InetAddress.getLoopbackAddress())) {
                dead = ss.getLocalPort();
            }
            MonitorDef down = new MonitorDef(Validate.monitor(Json.obj("name", "t", "type", "tcp", "host", "127.0.0.1", "port", dead, "timeoutSec", 2), null, cfg, 0));
            T.eq("connect_failed", ck.run(down).message(), "tcp closed");
            MonitorDef dns = new MonitorDef(Validate.monitor(Json.obj("name", "d", "type", "dns", "host", "localhost"), null, cfg, 0));
            T.eq(CheckResult.UP, ck.run(dns).status(), "localhost resolves");
            MonitorDef dnsOk = new MonitorDef(Validate.monitor(Json.obj("name", "d", "type", "dns", "host", "127.0.0.1", "expectedAddress", "127.0.0.1"), null, cfg, 0));
            T.eq(CheckResult.UP, ck.run(dnsOk).status(), "expected address matches");
            MonitorDef dnsBad = new MonitorDef(Validate.monitor(Json.obj("name", "d", "type", "dns", "host", "127.0.0.1", "expectedAddress", "10.9.9.9"), null, cfg, 0));
            T.contains(ck.run(dnsBad).message(), "address_mismatch", "expected address differs");
            MonitorDef dnsNx = new MonitorDef(Validate.monitor(Json.obj("name", "d", "type", "dns", "host", "nope.invalid"), null, cfg, 0));
            T.eq("dns_failed", ck.run(dnsNx).message(), "nxdomain");
        }
    }

    /** 用 JDK 自带的 keytool 生成一张 10 天有效的自签名证书，起一个本地 HTTPS 服务。 */
    public static void testHttpsCertificateExpiryAndVerification() throws Exception {
        Path keytool = Path.of(System.getProperty("java.home"), "bin", "keytool");
        if (!Files.isExecutable(keytool)) {
            System.out.println("  SKIP testHttpsCertificateExpiryAndVerification: keytool not found");
            return;
        }
        Path ks = T.tmp("tls").resolve("test.p12");
        Process p = new ProcessBuilder(keytool.toString(), "-genkeypair", "-alias", "t", "-keyalg", "RSA", "-keysize", "2048",
                "-validity", "10", "-dname", "CN=localhost", "-ext", "SAN=dns:localhost,ip:127.0.0.1", "-storepass", "changeit",
                "-keypass", "changeit", "-keystore", ks.toString(), "-storetype", "PKCS12").redirectErrorStream(true).start();
        p.getInputStream().readAllBytes();
        T.eq(0, p.waitFor(), "keytool");
        KeyStore store = KeyStore.getInstance("PKCS12");
        try (InputStream in = Files.newInputStream(ks)) {
            store.load(in, "changeit".toCharArray());
        }
        KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        kmf.init(store, "changeit".toCharArray());
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(kmf.getKeyManagers(), null, null);
        HttpsServer srv = HttpsServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 10);
        srv.setHttpsConfigurator(new HttpsConfigurator(ctx));
        srv.createContext("/", ex -> Servers.Web.respond(ex, 200, "secure"));
        srv.start();
        String url = "https://127.0.0.1:" + srv.getAddress().getPort() + "/";
        try (Checkers ck = checkers()) {
            Checkers.Outcome o = ck.run(http(url, "timeoutSec", 5));
            T.eq(CheckResult.DOWN, o.status(), "self-signed certificate rejected by default");
            T.contains(o.message(), "tls_error", "tls error reported");
            o = ck.run(http(url, "tlsVerify", false, "certWarnDays", 30, "timeoutSec", 5));
            T.eq(CheckResult.DEGRADED, o.status(), "verification off: reachable, but certificate expires within the warning window: " + o.message());
            T.check(o.certDays() == 9 || o.certDays() == 10, "days left: " + o.certDays());
            T.contains(o.message(), "cert_expiring", "reason");
            T.check(o.certNotAfter() > System.currentTimeMillis(), "expiry timestamp captured");
            o = ck.run(http(url, "tlsVerify", false, "certWarnDays", 3, "timeoutSec", 5));
            T.eq(CheckResult.UP, o.status(), "outside the warning window it is up");
            T.check(o.certDays() >= 9, "cert days still reported");
        } finally {
            srv.stop(0);
        }
    }
}

package pulsewatch.test;

import java.nio.file.Path;
import pulsewatch.core.App;
import pulsewatch.core.Config;
import pulsewatch.util.TimeSource;
import pulsewatch.web.HttpApp;

/** 启动一个完整的服务实例（临时端口、临时数据目录），供接口测试使用。 */
public final class Harness implements AutoCloseable {
    public static final String ADMIN_PW = "admin-password-1";
    public final App app;
    public final HttpApp http;
    public final Path dir;

    public Harness() throws Exception { this(TimeSource.SYSTEM, false, true); }

    public Harness(TimeSource clock, boolean denyPrivate, boolean start) throws Exception {
        dir = T.tmp("srv");
        Config c = EngineTest.cfg(dir);
        c.denyPrivateTargets = denyPrivate;
        app = new App(c, clock);
        app.notifier.setBackoff(200, 3);
        http = new HttpApp(app);
        if (start) app.start();
        http.start();
    }

    public int port() { return http.port(); }

    public Client anon() { return new Client(port()); }

    /** 完成首次设置并返回管理员客户端。 */
    public Client admin() throws Exception {
        Client c = anon();
        Client.Resp r = c.setup("admin", ADMIN_PW);
        if (r.status == 409) r = c.login("admin", ADMIN_PW);
        T.eq(200, r.status, "admin session: " + r.body);
        return c;
    }

    /** 由管理员创建一个指定角色的用户并登录。 */
    public Client user(Client admin, String name, String role) throws Exception {
        Client.Resp r = admin.post("/api/users", pulsewatch.util.Json.obj("username", name, "password", name + "-password-1", "role", role));
        T.eq(201, r.status, "create user: " + r.body);
        Client c = anon();
        T.eq(200, c.login(name, name + "-password-1").status, "login " + name);
        return c;
    }

    @Override
    public void close() {
        http.close();
        app.close();
    }
}

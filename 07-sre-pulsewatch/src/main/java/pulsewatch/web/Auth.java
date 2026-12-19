package pulsewatch.web;

import java.io.IOException;
import java.util.ArrayDeque;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import pulsewatch.core.ApiError;
import pulsewatch.store.DocStore;
import pulsewatch.util.Crypto;
import pulsewatch.util.Json;
import pulsewatch.util.TimeSource;

/**
 * 认证与会话：密码登录（PBKDF2）、内存会话、登录限速、API 令牌（只存哈希）。
 * 会话 id 只在登录成功时由服务端生成，从不接受客户端提供的值（防会话固定）。
 */
public final class Auth {

    /** 已认证的调用方。 */
    public record Principal(String kind, long userId, String username, String role, String csrf, String sid) {
        public int level() { return roleLevel(role); }
        public boolean isSession() { return kind.equals("session"); }
    }

    private static final class Session {
        final long userId; final String csrf; final long createdAt; volatile long lastSeen;
        Session(long userId, String csrf, long now) { this.userId = userId; this.csrf = csrf; this.createdAt = now; this.lastSeen = now; }
    }

    public static final int MAX_FAILS = 5;
    public static final long FAIL_WINDOW_MS = 10 * 60_000L;
    private static final int MAX_FAILS_PER_IP = 30;
    private static final String DUMMY_HASH = Crypto.hashPassword("dummy-password-for-timing");

    private final DocStore meta;
    private final TimeSource clock;
    private final long sessionTtlMs;
    private final Map<String, Session> sessions = new ConcurrentHashMap<>();
    private final Map<String, ArrayDeque<Long>> fails = new ConcurrentHashMap<>();
    private final Map<Long, Long> tokenTouch = new ConcurrentHashMap<>();

    public Auth(DocStore meta, TimeSource clock, int sessionHours) {
        this.meta = meta;
        this.clock = clock;
        this.sessionTtlMs = sessionHours * 3_600_000L;
    }

    public static int roleLevel(String role) {
        if (role == null) return 0;
        return switch (role) {
            case "admin" -> 3;
            case "editor" -> 2;
            case "viewer" -> 1;
            default -> 0;
        };
    }

    public boolean setupRequired() { return meta.count("users") == 0; }

    public Map<String, Object> findUser(String username) {
        if (username == null) return null;
        for (Map<String, Object> u : meta.list("users")) {
            if (username.equalsIgnoreCase(Json.str(u, "username", ""))) return u;
        }
        return null;
    }

    public synchronized Map<String, Object> createUser(String username, String password, String role) throws IOException {
        if (findUser(username) != null) throw new ApiError(409, "username_taken", "username");
        return meta.put("users", Json.obj("username", username, "pwHash", Crypto.hashPassword(password), "role", role,
                "disabled", false, "createdAt", clock.now(), "lastLoginAt", 0L));
    }

    /** 首次运行创建管理员；已有用户时拒绝。同步保证并发请求只有一个成功。 */
    public synchronized Map<String, Object> setup(String username, String password) throws IOException {
        if (!setupRequired()) throw new ApiError(409, "setup_done", null);
        return createUser(username, password, "admin");
    }

    private boolean limited(String key, int max, long now) {
        ArrayDeque<Long> q = fails.get(key);
        if (q == null) return false;
        synchronized (q) {
            while (!q.isEmpty() && (now - q.peekFirst() > FAIL_WINDOW_MS || q.peekFirst() > now)) q.removeFirst();
            return q.size() >= max;
        }
    }

    private void recordFail(String key, long now) {
        if (fails.size() > 20_000) fails.clear(); // 防止被海量不同键撑爆内存
        ArrayDeque<Long> q = fails.computeIfAbsent(key, k -> new ArrayDeque<>());
        synchronized (q) {
            q.addLast(now);
            while (q.size() > 100) q.removeFirst();
        }
    }

    /** 登录。成功返回新会话的主体；失败抛 401，被限速抛 429。 */
    public Principal login(String username, String password, String ip) throws IOException {
        long now = clock.now();
        String uname = username == null ? "" : username.toLowerCase(java.util.Locale.ROOT);
        String userKey = "u|" + ip + "|" + uname;
        String ipKey = "i|" + ip;
        if (limited(userKey, MAX_FAILS, now) || limited(ipKey, MAX_FAILS_PER_IP, now)) {
            throw new ApiError(429, "too_many_attempts", null);
        }
        Map<String, Object> u = findUser(username);
        boolean ok;
        if (u == null) {
            Crypto.verifyPassword(password == null ? "" : password, DUMMY_HASH); // 用户不存在时也做同样的计算，避免时间差泄露
            ok = false;
        } else {
            ok = Crypto.verifyPassword(password, Json.str(u, "pwHash", "")) && !Json.bool(u, "disabled", false);
        }
        if (!ok) {
            recordFail(userKey, now);
            recordFail(ipKey, now);
            throw new ApiError(401, "bad_credentials", null);
        }
        fails.remove(userKey);
        meta.update("users", Json.lng(u, "id", 0), x -> x.put("lastLoginAt", now), true);
        return newSession(u, now);
    }

    private Principal newSession(Map<String, Object> u, long now) {
        if (sessions.size() > 10_000) purge(now);
        String sid = Crypto.randomToken(32);
        String csrf = Crypto.randomToken(24);
        long uid = Json.lng(u, "id", 0);
        sessions.put(sid, new Session(uid, csrf, now));
        return new Principal("session", uid, Json.str(u, "username", ""), Json.str(u, "role", "viewer"), csrf, sid);
    }

    /** 为刚创建的用户直接建立会话（首次设置后免再登录）。 */
    public Principal sessionFor(Map<String, Object> user) { return newSession(user, clock.now()); }

    private void purge(long now) {
        sessions.values().removeIf(s -> now - s.createdAt > sessionTtlMs);
    }

    public Principal bySession(String sid) {
        if (sid == null || sid.isEmpty()) return null;
        Session s = sessions.get(sid);
        if (s == null) return null;
        long now = clock.now();
        if (now - s.createdAt > sessionTtlMs || now < s.createdAt - 60_000) {
            sessions.remove(sid);
            return null;
        }
        Map<String, Object> u = meta.get("users", s.userId);
        if (u == null || Json.bool(u, "disabled", false)) {
            sessions.remove(sid);
            return null;
        }
        s.lastSeen = now;
        return new Principal("session", s.userId, Json.str(u, "username", ""), Json.str(u, "role", "viewer"), s.csrf, sid);
    }

    public void logout(String sid) {
        if (sid != null) sessions.remove(sid);
    }

    /** 让某用户的所有会话失效（改密码、改角色、停用、删除时调用），可保留一个。 */
    public void revokeUserSessions(long userId, String exceptSid) {
        sessions.entrySet().removeIf(e -> e.getValue().userId == userId && !e.getKey().equals(exceptSid));
    }

    // ---------- API 令牌 ----------

    /** 创建令牌，返回 {记录, 明文}；明文只在此刻可见。 */
    public Object[] createToken(String name, String role, String createdBy) throws IOException {
        String plain = "pw_" + Crypto.randomToken(30);
        Map<String, Object> rec = meta.put("tokens", Json.obj("name", name, "role", role, "hash", Crypto.sha256Hex(plain),
                "prefix", plain.substring(0, 7), "createdAt", clock.now(), "createdBy", createdBy, "lastUsedAt", 0L));
        return new Object[] {rec, plain};
    }

    public Principal byToken(String token) {
        if (token == null || !token.startsWith("pw_") || token.length() > 200) return null;
        String h = Crypto.sha256Hex(token);
        for (Map<String, Object> t : meta.list("tokens")) {
            if (Crypto.constantEquals(h, Json.str(t, "hash", ""))) {
                long id = Json.lng(t, "id", 0);
                long now = clock.now();
                Long last = tokenTouch.get(id);
                if (last == null || now - last > 300_000) {
                    tokenTouch.put(id, now);
                    try {
                        meta.update("tokens", id, x -> x.put("lastUsedAt", now), true);
                    } catch (IOException | RuntimeException e) {
                        // 记录最近使用时间失败不影响认证
                    }
                }
                return new Principal("token", 0, "token:" + Json.str(t, "name", ""), Json.str(t, "role", "viewer"), "", "");
            }
        }
        return null;
    }
}

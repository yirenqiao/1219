package pulsewatch.core;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import java.util.zip.ZipOutputStream;
import pulsewatch.util.Json;

/** 配置导出 / 导入（JSON）与数据目录的备份 / 恢复（zip）。 */
public final class Portability {
    private Portability() {}

    /** 导出监控、渠道、规则、维护窗口和设置。不含用户、令牌和历史数据。包含渠道密钥，只应给管理员。 */
    public static Map<String, Object> export(App app) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("format", "pulsewatch-export");
        out.put("version", 1);
        out.put("exportedAt", app.clock.now());
        out.put("monitors", app.meta.list("monitors"));
        out.put("channels", app.meta.list("channels"));
        out.put("rules", app.meta.list("rules"));
        out.put("maintenance", app.meta.list("maintenance"));
        out.put("settings", app.settings());
        return out;
    }

    private static boolean tokenInUse(App app, String tok) {
        for (Map<String, Object> m : app.meta.list("monitors")) if (tok.equals(Json.str(m, "token", ""))) return true;
        return false;
    }

    private static Map<String, Long> byName(App app, String coll) {
        Map<String, Long> m = new HashMap<>();
        for (Map<String, Object> o : app.meta.list(coll)) m.put(Json.str(o, "name", ""), Json.lng(o, "id", 0));
        return m;
    }

    private static List<Object> remap(List<Object> ids, Map<Long, Long> map) {
        List<Object> out = new ArrayList<>();
        for (Object o : ids) {
            if (o instanceof Number n && map.containsKey(n.longValue())) out.add(map.get(n.longValue()));
        }
        return out;
    }

    /**
     * 导入配置。同名的条目视为已存在并跳过；引用关系（规则 → 渠道 / 监控）按新 id 重新映射。
     * 每个条目都重新走一遍校验，非法条目让整个导入失败且不落盘任何内容。
     * 返回各类的 added / skipped 计数。
     */
    public static Map<String, Object> importConfig(App app, Map<String, Object> doc, boolean applySettings) throws IOException {
        if (!"pulsewatch-export".equals(doc.get("format"))) throw ApiError.bad("invalid_import", null);
        long now = app.clock.now();
        Map<String, Object> report = new LinkedHashMap<>();
        // 第一遍：全部校验（不写入）
        List<Map<String, Object>> monitors = new ArrayList<>();
        for (Object o : Json.list(doc, "monitors")) {
            if (!(o instanceof Map)) throw ApiError.bad("invalid_import", "monitors");
            Map<String, Object> src = Json.asMap(o);
            Map<String, Object> clean = Validate.monitor(src, null, app.cfg, now);
            clean.put("paused", Json.bool(src, "paused", false));
            // 心跳监控沿用原令牌（只要格式合法且没被占用），这样导入后不用改各处的心跳地址
            String tok = Json.str(src, "token", "");
            if ("push".equals(clean.get("type")) && tok.matches("^[A-Za-z0-9_-]{16,64}$") && !tokenInUse(app, tok)) {
                clean.put("token", tok);
            }
            clean.put("_srcId", Json.lng(src, "id", 0));
            monitors.add(clean);
        }
        List<Map<String, Object>> channels = new ArrayList<>();
        for (Object o : Json.list(doc, "channels")) {
            if (!(o instanceof Map)) throw ApiError.bad("invalid_import", "channels");
            Map<String, Object> clean = Validate.channel(Json.asMap(o), null);
            clean.put("_srcId", Json.lng(Json.asMap(o), "id", 0));
            channels.add(clean);
        }
        Map<String, Long> existingMon = byName(app, "monitors");
        if (app.meta.count("monitors") + monitors.size() > app.cfg.maxMonitors) throw ApiError.bad("limit_reached", null, app.cfg.maxMonitors);
        Map<String, Long> existingCh = byName(app, "channels");
        Map<Long, Long> monMap = new HashMap<>();
        Map<Long, Long> chMap = new HashMap<>();
        // 规则和维护窗口的引用在重映射后才能校验，所以先试映射
        int[] counts = new int[8];
        app.meta.batch(() -> {
            try {
                for (Map<String, Object> m : monitors) {
                    long src = Json.lng(m, "_srcId", 0);
                    m.remove("_srcId");
                    Long ex = existingMon.get(Json.str(m, "name", ""));
                    if (ex != null) { monMap.put(src, ex); counts[1]++; continue; }
                    long id = Json.lng(app.meta.put("monitors", m), "id", 0);
                    monMap.put(src, id);
                    existingMon.put(Json.str(m, "name", ""), id);
                    counts[0]++;
                }
                for (Map<String, Object> c : channels) {
                    long src = Json.lng(c, "_srcId", 0);
                    c.remove("_srcId");
                    Long ex = existingCh.get(Json.str(c, "name", ""));
                    if (ex != null) { chMap.put(src, ex); counts[3]++; continue; }
                    long id = Json.lng(app.meta.put("channels", c), "id", 0);
                    chMap.put(src, id);
                    existingCh.put(Json.str(c, "name", ""), id);
                    counts[2]++;
                }
                Map<String, Long> existingRules = byName(app, "rules");
                for (Object o : Json.list(doc, "rules")) {
                    if (!(o instanceof Map)) continue;
                    Map<String, Object> r = Json.copyMap(Json.asMap(o));
                    if (existingRules.containsKey(Json.str(r, "name", ""))) { counts[5]++; continue; }
                    r.put("monitorIds", remap(Json.list(r, "monitorIds"), monMap));
                    r.put("channelIds", remap(Json.list(r, "channelIds"), chMap));
                    r.remove("version");
                    try {
                        app.meta.put("rules", Validate.rule(r, null, app.ids("monitors"), app.ids("channels")));
                        counts[4]++;
                    } catch (ApiError e) {
                        counts[5]++; // 引用已失效的规则跳过
                    }
                }
                Map<String, Long> existingMw = byName(app, "maintenance");
                for (Object o : Json.list(doc, "maintenance")) {
                    if (!(o instanceof Map)) continue;
                    Map<String, Object> w = Json.copyMap(Json.asMap(o));
                    if (existingMw.containsKey(Json.str(w, "name", ""))) { counts[7]++; continue; }
                    w.put("monitorIds", remap(Json.list(w, "monitorIds"), monMap));
                    w.remove("version");
                    try {
                        app.meta.put("maintenance", Validate.maintenance(w, null, app.ids("monitors")));
                        counts[6]++;
                    } catch (ApiError e) {
                        counts[7]++;
                    }
                }
                if (applySettings && Json.map(doc, "settings") != null) {
                    Map<String, Object> s = Json.copyMap(Json.map(doc, "settings"));
                    Map<String, Object> sp = Json.map(s, "statusPage");
                    if (sp != null) {
                        for (Object sec : Json.list(sp, "sections")) {
                            if (sec instanceof Map) {
                                Map<String, Object> sm = Json.asMap(sec);
                                sm.put("monitorIds", remap(Json.list(sm, "monitorIds"), monMap));
                            }
                        }
                    }
                    app.meta.setSection("settings", Validate.settings(s, app.settings(), app.ids("monitors")));
                }
            } catch (IOException e) {
                throw new java.io.UncheckedIOException(e);
            }
        });
        app.engine.sync();
        report.put("monitors", Json.obj("added", counts[0], "skipped", counts[1]));
        report.put("channels", Json.obj("added", counts[2], "skipped", counts[3]));
        report.put("rules", Json.obj("added", counts[4], "skipped", counts[5]));
        report.put("maintenance", Json.obj("added", counts[6], "skipped", counts[7]));
        return report;
    }

    /** 把数据目录打成 zip。运行中调用时先把存储刷盘；活动段文件的尾部可能不完整，恢复时会被自动截断。 */
    public static void backup(App app, OutputStream os) throws IOException {
        app.engine.persistStates();
        app.ops.flush();
        app.meta.flush();
        app.ts.sync();
        Path root = app.cfg.dataDir;
        try (ZipOutputStream zip = new ZipOutputStream(os); Stream<Path> st = Files.walk(root)) {
            zip.setComment("pulsewatch-backup " + Version.VERSION);
            for (Path p : (Iterable<Path>) st::iterator) {
                if (!Files.isRegularFile(p)) continue;
                String rel = root.relativize(p).toString().replace('\\', '/');
                if (!wanted(rel)) continue;
                zip.putNextEntry(new ZipEntry(rel));
                try {
                    Files.copy(p, zip);
                } catch (java.nio.file.NoSuchFileException e) {
                    // 复制期间被保留策略删除的段，跳过
                }
                zip.closeEntry();
            }
        }
    }

    private static boolean wanted(String rel) {
        if (rel.equals("meta.json") || rel.equals("ops.json") || rel.equals("audit.log")) return true;
        return rel.matches("^ts/(raw|m1|h1)/[a-z0-9]+-\\d+\\.(seg|idx)$") || rel.matches("^notify/[A-Za-z0-9._-]+$");
    }

    /** 把备份解压到（空的）数据目录。只接受白名单内的条目名，防 zip-slip；限制解压总量。 */
    public static int restore(InputStream in, Path dataDir) throws IOException {
        Files.createDirectories(dataDir);
        int n = 0;
        long total = 0;
        boolean sawMeta = false;
        try (ZipInputStream zip = new ZipInputStream(in)) {
            ZipEntry e;
            byte[] buf = new byte[65536];
            while ((e = zip.getNextEntry()) != null) {
                String name = e.getName();
                if (e.isDirectory()) continue;
                if (!wanted(name)) throw new IOException("unexpected entry in backup: " + name.replaceAll("[^\\x20-\\x7e]", "?"));
                Path target = dataDir.resolve(name).normalize();
                if (!target.startsWith(dataDir.normalize())) throw new IOException("unsafe entry path");
                Files.createDirectories(target.getParent());
                try (OutputStream out = Files.newOutputStream(target)) {
                    int r;
                    while ((r = zip.read(buf)) > 0) {
                        total += r;
                        if (total > (64L << 30)) throw new IOException("backup too large");
                        out.write(buf, 0, r);
                    }
                }
                if (name.equals("meta.json")) sawMeta = true;
                n++;
            }
        }
        if (!sawMeta) throw new IOException("not a PulseWatch backup (meta.json missing)");
        return n;
    }
}

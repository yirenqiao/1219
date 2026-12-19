package pulsewatch.test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import pulsewatch.i18n.Msg;
import pulsewatch.util.Json;

/** 三语完整性：三张表的键集合一致、占位符一致、代码里用到的键都存在。 */
public final class I18nTest {
    private I18nTest() {}

    private static final Path SRC = Path.of(System.getProperty("pulsewatch.src", "src"));

    private static Set<String> placeholders(String s, String regex) {
        Set<String> out = new TreeSet<>();
        Matcher m = Pattern.compile(regex).matcher(s);
        while (m.find()) out.add(m.group());
        return out;
    }

    private static void sameShape(Map<String, Map<String, String>> tables, String phRegex, String what) {
        Map<String, String> en = tables.get("en");
        T.check(en.size() > 50, what + ": table suspiciously small");
        for (String lang : List.of("zh", "ja")) {
            Map<String, String> other = tables.get(lang);
            Set<String> missing = new TreeSet<>(en.keySet());
            missing.removeAll(other.keySet());
            Set<String> extra = new TreeSet<>(other.keySet());
            extra.removeAll(en.keySet());
            T.check(missing.isEmpty(), what + " " + lang + " is missing keys: " + missing);
            T.check(extra.isEmpty(), what + " " + lang + " has extra keys: " + extra);
            for (String k : en.keySet()) {
                T.check(!other.get(k).isBlank(), what + " " + lang + " empty value for " + k);
                T.eq(placeholders(en.get(k), phRegex), placeholders(other.get(k), phRegex), what + " " + lang + " placeholders of " + k);
            }
        }
        for (String k : en.keySet()) T.check(!en.get(k).isBlank(), what + " en empty value for " + k);
    }

    private static Map<String, Map<String, String>> serverTables() {
        Map<String, Map<String, String>> t = new java.util.LinkedHashMap<>();
        for (String l : Msg.LANGS) t.put(l, Msg.table(l));
        return t;
    }

    private static Map<String, Map<String, String>> webTables() throws IOException {
        Map<String, Map<String, String>> t = new java.util.LinkedHashMap<>();
        for (String l : Msg.LANGS) {
            Map<String, String> m = new java.util.LinkedHashMap<>();
            for (Map.Entry<String, Object> e : Json.parseObject(Files.readString(SRC.resolve("main/resources/pulsewatch/web/i18n/" + l + ".json"))).entrySet()) {
                T.check(e.getValue() instanceof String, "web " + l + " value of " + e.getKey() + " must be a string");
                m.put(e.getKey(), (String) e.getValue());
            }
            t.put(l, m);
        }
        return t;
    }

    private static String readAll(Path dir, String ext) throws IOException {
        StringBuilder sb = new StringBuilder();
        try (Stream<Path> st = Files.walk(dir)) {
            for (Path p : st.filter(x -> x.toString().endsWith(ext)).sorted().toList()) sb.append(Files.readString(p, StandardCharsets.UTF_8)).append('\n');
        }
        return sb.toString();
    }

    private static Set<String> find(String text, String regex) {
        Set<String> out = new TreeSet<>();
        Matcher m = Pattern.compile(regex).matcher(text);
        while (m.find()) out.add(m.group(1));
        return out;
    }

    public static void testServerTablesHaveIdenticalKeysAndPlaceholders() {
        sameShape(serverTables(), "\\{\\d+\\}", "server");
    }

    public static void testWebTablesHaveIdenticalKeysAndPlaceholders() throws IOException {
        sameShape(webTables(), "\\{[a-zA-Z]+\\}", "web");
    }

    public static void testTranslationsAreActuallyTranslated() throws IOException {
        // 中文 / 日文表里绝大多数条目应含有非 ASCII 字符（防止把英文原样复制过去）
        for (Map<String, Map<String, String>> tables : List.of(serverTables(), webTables())) {
            for (String lang : List.of("zh", "ja")) {
                int nonAscii = 0;
                for (String v : tables.get(lang).values()) if (!v.matches("\\p{ASCII}*")) nonAscii++;
                double ratio = (double) nonAscii / tables.get(lang).size();
                T.check(ratio > 0.85, lang + " table looks untranslated: only " + Math.round(ratio * 100) + "% non-ASCII entries");
            }
            int kana = 0;
            for (String v : tables.get("ja").values()) if (v.matches(".*[\\u3040-\\u30ff].*")) kana++;
            T.check(kana > tables.get("ja").size() / 2, "ja table should contain kana, not just Chinese text");
        }
    }

    public static void testEveryServerKeyUsedInCodeExists() throws IOException {
        String java = readAll(SRC.resolve("main/java"), ".java");
        Set<String> en = Msg.table("en").keySet();
        Set<String> codes = new TreeSet<>();
        codes.addAll(find(java, "ApiError\\.bad\\(\"([a-z_]+)\""));
        codes.addAll(find(java, "new ApiError\\(\\d+, \"([a-z_]+)\""));
        codes.addAll(find(java, "error\\(c, \\d+, \"([a-z_]+)\""));
        T.check(codes.size() > 30, "found error codes in code: " + codes.size());
        for (String c : codes) T.check(en.contains("error." + c), "error code used in code but missing from tables: error." + c);
        Set<String> direct = new TreeSet<>();
        direct.addAll(find(java, "Msg\\.t\\([^,()]+, \"([a-z0-9_.]+)\""));
        direct.addAll(find(java, "[^.\\w]t\\(\"([a-z0-9_.]+)\""));
        T.check(direct.size() > 40, "found direct message keys: " + direct.size());
        for (String k : direct) {
            if (k.endsWith(".") || k.endsWith("_")) {
                T.check(en.stream().anyMatch(x -> x.startsWith(k)), "no keys with prefix " + k);
            } else {
                T.check(en.contains(k), "message key used in code but missing from tables: " + k);
            }
        }
        // 动态拼出来的键族
        for (String s : List.of("up", "down", "degraded", "paused", "unknown")) T.check(en.contains("status." + s), "status." + s);
        for (String s : List.of("monitors", "channels", "rules", "maintenance")) T.check(en.contains("cli.kind." + s), "cli.kind." + s);
        for (String s : List.of("paused", "resumed", "removed")) T.check(en.contains("cli.monitor_" + s), "cli.monitor_" + s);
        for (String ev : List.of("down", "recovery", "cert", "slow", "test")) {
            T.check(en.contains("notify." + ev + ".title") && en.contains("notify." + ev + ".body"), "notify." + ev);
        }
        // 没有无人使用的错误码（表里有、代码里找不到的）
        for (String k : en) {
            if (k.startsWith("error.")) T.check(codes.contains(k.substring(6)), "error message never used by code: " + k);
        }
    }

    public static void testEveryReasonCodeIsTranslatedOnServerAndWeb() throws IOException {
        String checkers = Files.readString(SRC.resolve("main/java/pulsewatch/core/Checkers.java"));
        String engine = Files.readString(SRC.resolve("main/java/pulsewatch/core/Engine.java"));
        Set<String> reasons = new TreeSet<>();
        reasons.addAll(find(checkers, "down\\(t0, [^,]+, \"([a-z_]+)[:\"]"));
        reasons.addAll(find(checkers, "notAfter, \"([a-z_]+)[:\"]"));
        reasons.addAll(find(checkers, "-1, 0, \"([a-z_]+)[:\"]"));
        reasons.addAll(find(checkers, "return \"([a-z_]+)[:\"]"));
        reasons.addAll(find(engine, "-1, -1, \"([a-z_]+)\"\\)"));
        reasons.addAll(find(engine, "closeIncident\\([^;]*\"([a-z_]+)\"\\)"));
        T.check(reasons.containsAll(List.of("ok", "timeout", "connect_failed", "dns_failed", "tls_error", "status_mismatch", "keyword_missing",
                "regex_nomatch", "slow", "cert_expiring", "too_many_redirects", "blocked_target", "heartbeat_missed", "heartbeat", "bad_response")), "scan found the reason codes: " + reasons);
        Map<String, String> web = webTables().get("en");
        for (String r : reasons) {
            T.check(web.containsKey("reason." + r), "web table lacks reason." + r);
            if (!List.of("paused", "deleted", "orphaned").contains(r)) T.check(Msg.has("reason." + r), "server table lacks reason." + r);
        }
    }

    public static void testEveryWebKeyUsedInCodeExistsAndNoneAreDead() throws IOException {
        String js = readAll(SRC.resolve("main/resources/pulsewatch/web/js"), ".js");
        Set<String> en = webTables().get("en").keySet();
        Set<String> used = find(js, "\\bt\\('([a-zA-Z0-9_.]+)'");
        T.check(used.size() > 250, "found keys in JS: " + used.size());
        List<String> prefixes = new ArrayList<>();
        for (String k : used) {
            if (k.endsWith(".") || k.endsWith("_")) {
                prefixes.add(k);
                T.check(en.stream().anyMatch(x -> x.startsWith(k)), "no web keys with prefix " + k);
            } else {
                T.check(en.contains(k), "key used in JS but missing from web tables: " + k);
            }
        }
        // 动态键族逐个核对
        String[][] families = {
            {"status.", "up", "down", "degraded", "paused", "unknown"}, {"type.", "http", "tcp", "dns", "push"}, {"role.", "admin", "editor", "viewer"},
            {"event.", "down", "recovery", "cert", "slow", "test"}, {"dstatus.", "pending", "sent", "retrying", "failed", "suppressed"},
            {"range.", "1h", "24h", "7d", "30d"}, {"scope.", "all", "monitor", "tag"}, {"day.", "1", "2", "3", "4", "5", "6", "7"},
            {"suppress.", "maintenance", "flapping"}, {"inc.", "open", "closed"}, {"alert.tab_", "channels", "rules", "deliveries"},
            {"chan.type_", "webhook", "slack", "file"}, {"form.kw_", "contains", "absent", "regex"}, {"mw.type_", "once", "weekly"},
            {"sp.overall_", "operational", "degraded", "outage"},
        };
        for (String[] f : families) {
            T.check(prefixes.contains(f[0]), "family " + f[0] + " is used dynamically in JS");
            for (int i = 1; i < f.length; i++) T.check(en.contains(f[0] + f[i]), "missing " + f[0] + f[i]);
        }
        prefixes.add("reason.");
        for (String k : en) {
            boolean literal = used.contains(k) || js.contains("'" + k + "'");
            boolean family = prefixes.stream().anyMatch(k::startsWith);
            T.check(literal || family, "web key defined but never used: " + k);
        }
        // HTML 外壳不含需要翻译的硬编码界面文字（除 noscript 的三语提示外）
        for (String page : List.of("index.html", "status.html")) {
            String html = Files.readString(SRC.resolve("main/resources/pulsewatch/web/" + page));
            T.contains(html, "需要启用 JavaScript", page + " noscript text is trilingual (zh)");
            T.contains(html, "JavaScript が", page + " noscript text is trilingual (ja)");
        }
    }

    public static void testLanguageListsAgree() throws IOException {
        T.eq(List.of("zh", "ja", "en"), Msg.LANGS, "server languages");
        String i18n = Files.readString(SRC.resolve("main/resources/pulsewatch/web/js/i18n.js"));
        for (String l : Msg.LANGS) T.contains(i18n, "['" + l + "',", "front end offers " + l);
        T.contains(Msg.t("zh", "cli.usage"), "seed-demo", "usage text complete in zh");
        T.contains(Msg.t("ja", "cli.usage"), "restore", "usage text complete in ja");
        T.eq("error.does_not_exist", Msg.t("ja", "error.does_not_exist"), "unknown key falls back to the key itself");
    }
}

package pulsewatch.i18n;

import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.TreeSet;

/** 服务端三语消息表（中文 / 日文 / 英文）。 */
public final class Msg {
    private Msg() {}

    public static final List<String> LANGS = List.of("zh", "ja", "en");
    private static final Map<String, Map<String, String>> TABLES = new LinkedHashMap<>();

    static {
        for (String l : LANGS) TABLES.put(l, load(l));
    }

    private static Map<String, String> load(String lang) {
        Properties p = new Properties();
        try (InputStream in = Msg.class.getResourceAsStream("/pulsewatch/i18n/messages_" + lang + ".properties")) {
            if (in == null) throw new IllegalStateException("missing message table: " + lang);
            p.load(new InputStreamReader(in, StandardCharsets.UTF_8));
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
        Map<String, String> m = new LinkedHashMap<>();
        for (String k : new TreeSet<>(p.stringPropertyNames())) m.put(k, p.getProperty(k));
        return m;
    }

    /** 某语言的全部消息（只读），供测试检查完整性。 */
    public static Map<String, String> table(String lang) {
        return java.util.Collections.unmodifiableMap(TABLES.get(lang));
    }

    public static boolean has(String key) {
        return TABLES.get("en").containsKey(key);
    }

    /** 取消息并替换 {0} {1} … 占位符；找不到时回退到英文，再回退到键名。 */
    public static String t(String lang, String key, Object... args) {
        Map<String, String> tb = TABLES.get(normalize(lang));
        String s = tb.get(key);
        if (s == null) s = TABLES.get("en").get(key);
        if (s == null) return key;
        for (int i = 0; i < args.length; i++) {
            s = s.replace("{" + i + "}", String.valueOf(args[i]));
        }
        return s;
    }

    /** 把任意语言标记归一成 zh / ja / en。 */
    public static String normalize(String lang) {
        if (lang == null) return "en";
        String l = lang.trim().toLowerCase(java.util.Locale.ROOT);
        if (l.startsWith("zh")) return "zh";
        if (l.startsWith("ja")) return "ja";
        return "en";
    }

    /** 按 Accept-Language 头选择语言（按 q 值排序，取第一个支持的）。 */
    public static String fromAcceptLanguage(String header) {
        if (header == null || header.isBlank()) return "en";
        String best = null;
        double bestQ = -1;
        for (String part : header.split(",")) {
            String[] seg = part.trim().split(";");
            String tag = seg[0].trim().toLowerCase(java.util.Locale.ROOT);
            double q = 1.0;
            for (int i = 1; i < seg.length; i++) {
                String s = seg[i].trim();
                if (s.startsWith("q=")) {
                    try { q = Double.parseDouble(s.substring(2)); } catch (NumberFormatException e) { q = 0; }
                }
            }
            String cand = tag.startsWith("zh") ? "zh" : tag.startsWith("ja") ? "ja" : tag.startsWith("en") ? "en" : null;
            if (cand != null && q > bestQ) { best = cand; bestQ = q; }
        }
        return best == null ? "en" : best;
    }
}

package pulsewatch.util;

import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 极简 JSON 解析与序列化（不依赖第三方库）。
 * 解析结果：对象 → LinkedHashMap，数组 → ArrayList，数字 → Long 或 Double。
 */
public final class Json {
    private Json() {}

    /** 解析失败时抛出。 */
    public static final class ParseException extends RuntimeException {
        private static final long serialVersionUID = 1L;
        public ParseException(String m) { super(m); }
    }

    private static final int MAX_DEPTH = 64;

    public static Object parse(String s) {
        Parser p = new Parser(s);
        p.ws();
        Object v = p.value(0);
        p.ws();
        if (p.i != s.length()) throw new ParseException("trailing data at " + p.i);
        return v;
    }

    /** 解析并要求顶层是对象。 */
    public static Map<String, Object> parseObject(String s) {
        Object v = parse(s);
        if (!(v instanceof Map)) throw new ParseException("object expected");
        return asMap(v);
    }

    private static final class Parser {
        final String s; int i;
        Parser(String s) { this.s = s; }

        void ws() {
            while (i < s.length()) {
                char c = s.charAt(i);
                if (c == ' ' || c == '\n' || c == '\r' || c == '\t') i++; else break;
            }
        }

        Object value(int depth) {
            if (depth > MAX_DEPTH) throw new ParseException("nesting too deep");
            if (i >= s.length()) throw new ParseException("unexpected end");
            char c = s.charAt(i);
            switch (c) {
                case '{': return object(depth);
                case '[': return array(depth);
                case '"': return string();
                case 't': expect("true"); return Boolean.TRUE;
                case 'f': expect("false"); return Boolean.FALSE;
                case 'n': expect("null"); return null;
                default: return number();
            }
        }

        void expect(String w) {
            if (!s.startsWith(w, i)) throw new ParseException("unexpected token at " + i);
            i += w.length();
        }

        Map<String, Object> object(int depth) {
            Map<String, Object> m = new LinkedHashMap<>();
            i++; ws();
            if (i < s.length() && s.charAt(i) == '}') { i++; return m; }
            while (true) {
                ws();
                if (i >= s.length() || s.charAt(i) != '"') throw new ParseException("key expected at " + i);
                String k = string();
                ws();
                if (i >= s.length() || s.charAt(i) != ':') throw new ParseException("':' expected at " + i);
                i++; ws();
                m.put(k, value(depth + 1));
                ws();
                if (i >= s.length()) throw new ParseException("unexpected end");
                char c = s.charAt(i++);
                if (c == '}') return m;
                if (c != ',') throw new ParseException("',' expected at " + (i - 1));
            }
        }

        List<Object> array(int depth) {
            List<Object> l = new ArrayList<>();
            i++; ws();
            if (i < s.length() && s.charAt(i) == ']') { i++; return l; }
            while (true) {
                ws();
                l.add(value(depth + 1));
                ws();
                if (i >= s.length()) throw new ParseException("unexpected end");
                char c = s.charAt(i++);
                if (c == ']') return l;
                if (c != ',') throw new ParseException("',' expected at " + (i - 1));
            }
        }

        String string() {
            StringBuilder sb = new StringBuilder();
            i++;
            while (true) {
                if (i >= s.length()) throw new ParseException("unterminated string");
                char c = s.charAt(i++);
                if (c == '"') return sb.toString();
                if (c == '\\') {
                    if (i >= s.length()) throw new ParseException("bad escape");
                    char e = s.charAt(i++);
                    switch (e) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            if (i + 4 > s.length()) throw new ParseException("bad unicode escape");
                            try {
                                sb.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                            } catch (NumberFormatException ex) {
                                throw new ParseException("bad unicode escape");
                            }
                            i += 4;
                            break;
                        default: throw new ParseException("bad escape at " + i);
                    }
                } else if (c < 0x20) {
                    throw new ParseException("control character in string");
                } else {
                    sb.append(c);
                }
            }
        }

        Object number() {
            int st = i;
            if (i < s.length() && s.charAt(i) == '-') i++;
            boolean frac = false;
            while (i < s.length()) {
                char c = s.charAt(i);
                if (c >= '0' && c <= '9') i++;
                else if (c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') { frac = true; i++; }
                else break;
            }
            String n = s.substring(st, i);
            if (n.isEmpty() || n.equals("-")) throw new ParseException("unexpected token at " + st);
            try {
                if (!frac && n.length() <= 18) return Long.parseLong(n);
                double d = Double.parseDouble(n);
                if (Double.isNaN(d) || Double.isInfinite(d)) throw new ParseException("bad number");
                return d;
            } catch (NumberFormatException e) {
                throw new ParseException("bad number at " + st);
            }
        }
    }

    // ---------- 序列化 ----------

    public static String write(Object o) {
        StringBuilder sb = new StringBuilder(256);
        write(sb, o, -1, 0);
        return sb.toString();
    }

    public static String pretty(Object o) {
        StringBuilder sb = new StringBuilder(256);
        write(sb, o, 2, 0);
        return sb.append('\n').toString();
    }

    private static void nl(StringBuilder sb, int indent, int level) {
        if (indent < 0) return;
        sb.append('\n');
        for (int k = 0; k < indent * level; k++) sb.append(' ');
    }

    private static void write(StringBuilder sb, Object o, int indent, int level) {
        if (o == null) { sb.append("null"); return; }
        if (o instanceof String s) { quote(sb, s); return; }
        if (o instanceof Boolean) { sb.append(o); return; }
        if (o instanceof Double || o instanceof Float) {
            double d = ((Number) o).doubleValue();
            if (Double.isNaN(d) || Double.isInfinite(d)) sb.append("null");
            else if (d == Math.rint(d) && Math.abs(d) < 1e15) sb.append((long) d);
            else sb.append(d);
            return;
        }
        if (o instanceof Number) { sb.append(o); return; }
        if (o instanceof Map<?, ?> m) {
            if (m.isEmpty()) { sb.append("{}"); return; }
            sb.append('{');
            boolean first = true;
            for (Map.Entry<?, ?> e : m.entrySet()) {
                if (!first) sb.append(',');
                first = false;
                nl(sb, indent, level + 1);
                quote(sb, String.valueOf(e.getKey()));
                sb.append(indent < 0 ? ":" : ": ");
                write(sb, e.getValue(), indent, level + 1);
            }
            nl(sb, indent, level);
            sb.append('}');
            return;
        }
        if (o instanceof Collection<?> c) {
            if (c.isEmpty()) { sb.append("[]"); return; }
            sb.append('[');
            boolean first = true;
            for (Object v : c) {
                if (!first) sb.append(',');
                first = false;
                nl(sb, indent, level + 1);
                write(sb, v, indent, level + 1);
            }
            nl(sb, indent, level);
            sb.append(']');
            return;
        }
        quote(sb, o.toString());
    }

    private static void quote(StringBuilder sb, String s) {
        sb.append('"');
        for (int k = 0; k < s.length(); k++) {
            char c = s.charAt(k);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    // 控制字符、行分隔符以及 < > & 一律转义，防止被嵌入 HTML 时出问题
                    if (c < 0x20 || c == 0x2028 || c == 0x2029 || c == '<' || c == '>' || c == '&' || c == 0x7f) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
            }
        }
        sb.append('"');
    }

    // ---------- 取值辅助 ----------

    @SuppressWarnings("unchecked")
    public static Map<String, Object> asMap(Object o) {
        return (Map<String, Object>) o;
    }

    @SuppressWarnings("unchecked")
    public static List<Object> asList(Object o) {
        return (List<Object>) o;
    }

    public static Map<String, Object> obj(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int k = 0; k + 1 < kv.length; k += 2) m.put((String) kv[k], kv[k + 1]);
        return m;
    }

    public static String str(Map<String, Object> m, String k, String def) {
        Object v = m == null ? null : m.get(k);
        return v instanceof String s ? s : def;
    }

    public static String str(Map<String, Object> m, String k) { return str(m, k, null); }

    public static long lng(Map<String, Object> m, String k, long def) {
        Object v = m == null ? null : m.get(k);
        return v instanceof Number n ? n.longValue() : def;
    }

    public static int integer(Map<String, Object> m, String k, int def) {
        return (int) lng(m, k, def);
    }

    public static boolean bool(Map<String, Object> m, String k, boolean def) {
        Object v = m == null ? null : m.get(k);
        return v instanceof Boolean b ? b : def;
    }

    public static Map<String, Object> map(Map<String, Object> m, String k) {
        Object v = m == null ? null : m.get(k);
        return v instanceof Map ? asMap(v) : null;
    }

    public static List<Object> list(Map<String, Object> m, String k) {
        Object v = m == null ? null : m.get(k);
        return v instanceof List ? asList(v) : new ArrayList<>();
    }

    /** 取字符串列表，非字符串元素被忽略。 */
    public static List<String> strList(Map<String, Object> m, String k) {
        List<String> out = new ArrayList<>();
        for (Object o : list(m, k)) if (o instanceof String s) out.add(s);
        return out;
    }

    /** 深拷贝由 Map / List / 基本值组成的结构。 */
    public static Object deepCopy(Object o) {
        if (o instanceof Map<?, ?> m) {
            Map<String, Object> c = new LinkedHashMap<>();
            for (Map.Entry<?, ?> e : m.entrySet()) c.put(String.valueOf(e.getKey()), deepCopy(e.getValue()));
            return c;
        }
        if (o instanceof Collection<?> l) {
            List<Object> c = new ArrayList<>(l.size());
            for (Object v : l) c.add(deepCopy(v));
            return c;
        }
        return o;
    }

    public static Map<String, Object> copyMap(Map<String, Object> m) {
        return asMap(deepCopy(m));
    }
}

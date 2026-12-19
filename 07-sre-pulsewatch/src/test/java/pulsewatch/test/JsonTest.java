package pulsewatch.test;

import java.util.List;
import java.util.Map;
import pulsewatch.util.Json;

/** JSON 解析 / 序列化。 */
public final class JsonTest {
    private JsonTest() {}

    public static void testRoundTrip() {
        String src = "{\"a\":1,\"b\":[true,false,null,1.5,-2,\"x\\n\\u00e9\\\"\"],\"c\":{\"d\":\"中文日本語\"}}";
        Map<String, Object> m = Json.parseObject(src);
        T.eq(1L, m.get("a"), "long");
        List<Object> b = Json.asList(m.get("b"));
        T.eq(1.5, b.get(3), "double");
        T.eq("x\né\"", b.get(5), "escapes");
        T.eq(m, Json.parse(Json.write(m)), "round trip");
        T.eq(m, Json.parse(Json.pretty(m)), "pretty round trip");
    }

    public static void testWriterEscapesHtmlAndControls() {
        String out = Json.write(Json.obj("k", "<script>alert(1)</script>&\u2028\u0001"));
        T.notContains(out, "<", "no raw <");
        T.notContains(out, ">", "no raw >");
        T.notContains(out, "&", "no raw &");
        T.contains(out, "\\u003cscript", "escaped");
        T.eq("<script>alert(1)</script>&\u2028\u0001", Json.parseObject(out).get("k"), "decodes back");
    }

    public static void testMalformedRejected() {
        for (String bad : new String[] {"", "{", "{\"a\":}", "[1,]", "{\"a\" 1}", "nul", "\"abc", "{\"a\":1}x", "01x", "-", "\"\\q\"",
                "\"\\u12\"", "{\"a\":\"\u0001\"}", "[1 2]", "{'a':1}"}) {
            T.throwsEx(Json.ParseException.class, () -> Json.parse(bad), "should reject: " + bad);
        }
    }

    public static void testDepthLimit() {
        String deep = "[".repeat(5000) + "]".repeat(5000);
        T.throwsEx(Json.ParseException.class, () -> Json.parse(deep), "deep nesting must not overflow the stack");
        T.check(Json.parse("[".repeat(50) + "]".repeat(50)) != null, "moderate nesting ok");
    }

    public static void testNumbers() {
        T.eq(9007199254740993L, Json.parse("9007199254740993"), "big long exact");
        T.eq(1e30, Json.parse("1e30"), "exponent");
        T.eq("1", Json.write(1.0), "integral double printed without fraction");
        T.eq("null", Json.write(Double.NaN), "NaN becomes null");
        T.throwsEx(Json.ParseException.class, () -> Json.parse("1e999999"), "infinite rejected");
    }

    public static void testDeepCopyIsIndependent() {
        Map<String, Object> a = Json.parseObject("{\"l\":[1,{\"x\":1}]}");
        Map<String, Object> b = Json.copyMap(a);
        Json.asMap(Json.asList(b.get("l")).get(1)).put("x", 2L);
        T.eq(1L, Json.asMap(Json.asList(a.get("l")).get(1)).get("x"), "original untouched");
    }
}

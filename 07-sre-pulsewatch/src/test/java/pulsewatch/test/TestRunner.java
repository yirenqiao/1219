package pulsewatch.test;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;

/**
 * 极简测试运行器：依次运行各测试类里所有 public static void test*() 方法。
 * 用法：TestRunner [类名或方法名的子串过滤]
 */
public final class TestRunner {
    private TestRunner() {}

    private static final Class<?>[] SUITES = {
        JsonTest.class, StoreTest.class, CoreTest.class, CheckerTest.class, EngineTest.class,
        ApiTest.class, SecurityTest.class, CliTest.class, I18nTest.class,
    };

    public static void main(String[] args) {
        pulsewatch.util.ServerTuning.apply(); // 必须先于任何 HttpServer 的创建
        String filter = args.length > 0 ? args[0] : "";
        int passed = 0;
        List<String> failed = new ArrayList<>();
        long t0 = System.currentTimeMillis();
        for (Class<?> c : SUITES) {
            Method[] ms = c.getDeclaredMethods();
            Arrays.sort(ms, Comparator.comparing(Method::getName));
            for (Method m : ms) {
                if (!m.getName().startsWith("test") || !Modifier.isStatic(m.getModifiers()) || !Modifier.isPublic(m.getModifiers())) continue;
                String name = c.getSimpleName() + "." + m.getName();
                if (!name.contains(filter)) continue;
                long s = System.currentTimeMillis();
                try {
                    m.invoke(null);
                    passed++;
                    if (System.currentTimeMillis() - s > 3000) System.out.println("  slow: " + name + " " + (System.currentTimeMillis() - s) + "ms");
                } catch (InvocationTargetException e) {
                    Throwable t = e.getCause();
                    failed.add(name);
                    System.out.println("FAIL " + name + ": " + t);
                    for (StackTraceElement el : t.getStackTrace()) {
                        if (el.getClassName().startsWith("pulsewatch")) System.out.println("      at " + el);
                    }
                } catch (ReflectiveOperationException e) {
                    failed.add(name);
                    System.out.println("FAIL " + name + ": " + e);
                }
            }
        }
        System.out.println();
        System.out.println("Tests: " + (passed + failed.size()) + ", passed: " + passed + ", failed: " + failed.size()
                + " (" + (System.currentTimeMillis() - t0) / 1000.0 + "s)");
        for (String f : failed) System.out.println("  failed: " + f);
        System.exit(failed.isEmpty() ? 0 : 1);
    }
}

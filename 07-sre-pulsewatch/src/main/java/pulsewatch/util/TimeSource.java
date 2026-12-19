package pulsewatch.util;

/** 时间来源抽象，测试时可以换成可控的假时钟。 */
public interface TimeSource {
    /** 当前墙上时间（毫秒）。 */
    long now();

    TimeSource SYSTEM = System::currentTimeMillis;

    /** 测试用假时钟。 */
    final class Fake implements TimeSource {
        private volatile long t;
        public Fake(long start) { this.t = start; }
        @Override public long now() { return t; }
        public void set(long v) { t = v; }
        public void advance(long ms) { t += ms; }
    }
}

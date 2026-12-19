package pulsewatch.core;

import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.UnknownHostException;

/**
 * 检查目标与 Webhook 的出站地址策略（防 SSRF）。
 * 默认允许内网地址（监控内网主机本来就是用途之一）；打开 denyPrivate 后拒绝
 * 回环、私有、链路本地（含云元数据 169.254.169.254）、CGNAT、多播等地址。
 *
 * 局限：解析与实际连接是两次独立的 DNS 查询，不能防御 DNS 重绑定。
 */
public final class NetPolicy {
    private final boolean denyPrivate;

    public NetPolicy(boolean denyPrivate) { this.denyPrivate = denyPrivate; }

    public boolean denyPrivate() { return denyPrivate; }

    /** 目标被策略拒绝。 */
    public static final class Blocked extends Exception {
        private static final long serialVersionUID = 1L;
        public Blocked(String m) { super(m); }
    }

    /** 解析主机并按策略检查；返回解析出的地址。 */
    public InetAddress[] resolve(String host) throws UnknownHostException, Blocked {
        InetAddress[] addrs = InetAddress.getAllByName(host);
        if (denyPrivate) {
            for (InetAddress a : addrs) {
                if (isPrivate(a)) throw new Blocked(host);
            }
        }
        return addrs;
    }

    public static boolean isPrivate(InetAddress a) {
        if (a.isAnyLocalAddress() || a.isLoopbackAddress() || a.isLinkLocalAddress() || a.isSiteLocalAddress()
                || a.isMulticastAddress()) {
            return true;
        }
        byte[] b = a.getAddress();
        if (a instanceof Inet4Address) {
            int b0 = b[0] & 0xff, b1 = b[1] & 0xff;
            if (b0 == 0 || b0 == 127 || b0 >= 224) return true;
            if (b0 == 100 && b1 >= 64 && b1 <= 127) return true;   // CGNAT 100.64.0.0/10
            if (b0 == 192 && b1 == 0 && (b[2] & 0xff) == 0) return true;
            if (b0 == 198 && (b1 == 18 || b1 == 19)) return true;  // 基准测试网段
            return false;
        }
        if (a instanceof Inet6Address) {
            if ((b[0] & 0xfe) == 0xfc) return true;                // 唯一本地地址 fc00::/7
            // IPv4 映射 / 兼容地址：取后 4 字节再判断
            boolean mapped = true;
            for (int i = 0; i < 10; i++) if (b[i] != 0) { mapped = false; break; }
            if (mapped && ((b[10] == (byte) 0xff && b[11] == (byte) 0xff) || (b[10] == 0 && b[11] == 0))) {
                try {
                    return isPrivate(InetAddress.getByAddress(new byte[] {b[12], b[13], b[14], b[15]}));
                } catch (UnknownHostException e) {
                    return true;
                }
            }
            // NAT64 64:ff9b::/96
            if (b[0] == 0 && b[1] == 0x64 && b[2] == (byte) 0xff && b[3] == (byte) 0x9b) return true;
        }
        return false;
    }
}

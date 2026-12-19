package pulsewatch.cli;

import java.net.HttpURLConnection;
import java.net.URI;

/** 容器健康检查用的小探针：请求本机 /health，成功退出 0，否则退出 1。镜像里没有 curl，所以用它。 */
public final class HealthProbe {
    private HealthProbe() {}

    public static void main(String[] args) {
        String port = System.getenv().getOrDefault("PULSEWATCH_PORT", "3800");
        try {
            HttpURLConnection c = (HttpURLConnection) URI.create("http://127.0.0.1:" + port + "/health").toURL().openConnection(java.net.Proxy.NO_PROXY);
            c.setConnectTimeout(3000);
            c.setReadTimeout(3000);
            System.exit(c.getResponseCode() == 200 ? 0 : 1);
        } catch (Exception e) {
            System.exit(1);
        }
    }
}

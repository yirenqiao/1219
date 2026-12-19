package pulsewatch.store;

import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import pulsewatch.util.Json;

/** 审计日志：只追加的 JSON Lines 文件，超过大小上限后轮转一份。 */
public final class AuditLog {
    private final Path file;
    private final long maxBytes;

    public AuditLog(Path file, long maxBytes) throws IOException {
        this.file = file;
        this.maxBytes = maxBytes;
        Files.createDirectories(file.toAbsolutePath().getParent());
    }

    public synchronized void append(long at, String user, String action, String target, String detail, String ip) {
        Map<String, Object> e = Json.obj("at", at, "user", user, "action", action, "target", target,
                "detail", detail, "ip", ip);
        try {
            if (Files.exists(file) && Files.size(file) > maxBytes) {
                Files.move(file, file.resolveSibling(file.getFileName() + ".1"), StandardCopyOption.REPLACE_EXISTING);
            }
            Files.writeString(file, Json.write(e) + "\n", StandardCharsets.UTF_8,
                    StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        } catch (IOException ex) {
            pulsewatch.util.Log.error("audit write failed", ex);
        }
    }

    /** 读取最近的 limit 条（新的在前）。损坏的行被跳过。 */
    public synchronized List<Map<String, Object>> tail(int limit) {
        List<Map<String, Object>> out = new ArrayList<>();
        readTail(file, limit, out);
        if (out.size() < limit) readTail(file.resolveSibling(file.getFileName() + ".1"), limit - out.size(), out);
        return out;
    }

    private static void readTail(Path f, int limit, List<Map<String, Object>> out) {
        if (!Files.exists(f)) return;
        try (RandomAccessFile raf = new RandomAccessFile(f.toFile(), "r")) {
            long len = raf.length();
            long start = Math.max(0, len - 512L * 1024);
            raf.seek(start);
            byte[] buf = new byte[(int) (len - start)];
            raf.readFully(buf);
            String[] lines = new String(buf, StandardCharsets.UTF_8).split("\n");
            List<Map<String, Object>> part = new ArrayList<>();
            for (int i = start > 0 ? 1 : 0; i < lines.length; i++) {
                if (lines[i].isBlank()) continue;
                try {
                    part.add(Json.parseObject(lines[i]));
                } catch (RuntimeException e) {
                    // 跳过损坏的行
                }
            }
            Collections.reverse(part);
            for (Map<String, Object> m : part) {
                if (limit-- <= 0) break;
                out.add(m);
            }
        } catch (IOException e) {
            // 读不到就返回已有的部分
        }
    }
}

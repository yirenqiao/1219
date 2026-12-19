package pulsewatch.store;

import java.io.Closeable;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Stream;
import java.util.zip.CRC32;

/**
 * 只追加的分段日志。
 *
 * 段文件格式：8 字节文件头（"PWSG" + 版本号 + 3 字节保留），随后是若干记录：
 *   [0xA5 0x5A][长度 u16][时间戳 i64][负载][CRC32 i32]
 * CRC 覆盖"长度 + 时间戳 + 负载"。每条记录前的同步标记用来在中段损坏后重新对齐。
 *
 * 崩溃恢复：打开时扫描最后一个段，尾部不完整或校验失败的字节会被截掉；
 * 中段损坏的记录在读取时被跳过，其余记录仍可读。
 */
public final class SegmentLog implements Closeable {

    /** 记录访问回调；payload 只在回调期间有效。 */
    public interface Visitor {
        void accept(long ts, ByteBuffer payload);
    }

    private static final byte[] MAGIC = {'P', 'W', 'S', 'G', 1, 0, 0, 0};
    private static final int HEADER = 8;
    private static final int OVERHEAD = 16;
    public static final int MAX_PAYLOAD = 60_000;

    private static final class Seg {
        final Path path;
        final long seq;
        long minTs = Long.MAX_VALUE;
        long maxTs = Long.MIN_VALUE;
        long size;
        long count;
        Seg(Path p, long seq) { this.path = p; this.seq = seq; }
    }

    private final Path dir;
    private final String prefix;
    private final long maxSegmentBytes;
    private final List<Seg> segs = new ArrayList<>();
    private FileChannel active;
    private final ByteBuffer wbuf = ByteBuffer.allocate(128 * 1024);
    private long truncatedBytes;
    private long corruptBytes;
    private boolean closed;

    public SegmentLog(Path dir, String prefix, long maxSegmentBytes) throws IOException {
        this.dir = dir;
        this.prefix = prefix;
        this.maxSegmentBytes = Math.max(4096, maxSegmentBytes);
        Files.createDirectories(dir);
        open();
    }

    private Path segPath(long seq) { return dir.resolve(String.format("%s-%010d.seg", prefix, seq)); }
    private Path idxPath(Seg s) { return dir.resolve(String.format("%s-%010d.idx", prefix, s.seq)); }

    private void open() throws IOException {
        List<Path> files = new ArrayList<>();
        try (Stream<Path> st = Files.list(dir)) {
            st.filter(p -> {
                String n = p.getFileName().toString();
                return n.startsWith(prefix + "-") && n.endsWith(".seg");
            }).forEach(files::add);
        }
        files.sort(null);
        for (Path p : files) {
            String n = p.getFileName().toString();
            long seq;
            try {
                seq = Long.parseLong(n.substring(prefix.length() + 1, n.length() - 4));
            } catch (NumberFormatException e) {
                continue;
            }
            segs.add(new Seg(p, seq));
        }
        for (int i = 0; i < segs.size(); i++) {
            Seg s = segs.get(i);
            boolean last = i == segs.size() - 1;
            if (!last && loadIdx(s)) continue;
            byte[] data = Files.readAllBytes(s.path);
            if (data.length < HEADER || !headerOk(data)) {
                if (data.length == 0 || (data.length < HEADER && last)) {
                    // 刚创建还没写完文件头就崩溃了：当作空段重建
                    truncatedBytes += data.length;
                    Files.write(s.path, MAGIC);
                    s.size = HEADER;
                    continue;
                }
                // 文件头被破坏：隔离该文件，不丢弃，供人工检查
                Path bad = dir.resolve(s.path.getFileName() + ".corrupt");
                Files.move(s.path, bad, StandardCopyOption.REPLACE_EXISTING);
                corruptBytes += data.length;
                segs.remove(i--);
                continue;
            }
            long[] st = parse(data, data.length, Long.MIN_VALUE, Long.MAX_VALUE, null);
            s.count = st[0];
            s.minTs = st[1];
            s.maxTs = st[2];
            long validEnd = st[3];
            corruptBytes += st[4];
            if (last && validEnd < data.length) {
                // 尾部撕裂：截断到最后一条完整记录
                truncatedBytes += data.length - validEnd;
                try (FileChannel ch = FileChannel.open(s.path, StandardOpenOption.WRITE)) {
                    ch.truncate(validEnd);
                    ch.force(true);
                }
                s.size = validEnd;
            } else {
                s.size = data.length;
            }
            if (!last) writeIdx(s);
        }
        if (segs.isEmpty()) {
            newSegment(1);
        } else {
            Seg s = segs.get(segs.size() - 1);
            active = FileChannel.open(s.path, StandardOpenOption.WRITE, StandardOpenOption.APPEND);
        }
    }

    private static boolean headerOk(byte[] d) {
        for (int i = 0; i < 5; i++) if (d[i] != MAGIC[i]) return false;
        return true;
    }

    private boolean loadIdx(Seg s) {
        try {
            Path ip = idxPath(s);
            if (!Files.exists(ip)) return false;
            String[] p = Files.readString(ip, StandardCharsets.UTF_8).trim().split(" ");
            if (p.length != 4) return false;
            long size = Long.parseLong(p[3]);
            if (size != Files.size(s.path)) return false;
            s.minTs = Long.parseLong(p[0]);
            s.maxTs = Long.parseLong(p[1]);
            s.count = Long.parseLong(p[2]);
            s.size = size;
            return true;
        } catch (IOException | RuntimeException e) {
            return false;
        }
    }

    private void writeIdx(Seg s) {
        try {
            Files.writeString(idxPath(s), s.minTs + " " + s.maxTs + " " + s.count + " " + s.size, StandardCharsets.UTF_8);
        } catch (IOException e) {
            // 索引只是加速启动的缓存，写失败可以忽略
        }
    }

    private void newSegment(long seq) throws IOException {
        Seg s = new Seg(segPath(seq), seq);
        active = FileChannel.open(s.path, StandardOpenOption.CREATE, StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING);
        active.write(ByteBuffer.wrap(MAGIC));
        active.force(true);
        s.size = HEADER;
        segs.add(s);
    }

    /**
     * 解析一段字节。返回 {记录数, 最小时间, 最大时间, 最后一条有效记录的结束位置, 被跳过的损坏字节数（不含尾部）}。
     */
    private static long[] parse(byte[] b, int n, long from, long to, Visitor v) {
        long count = 0, min = Long.MAX_VALUE, max = Long.MIN_VALUE, skipped = 0, pendingSkip = 0;
        int pos = HEADER, validEnd = HEADER;
        CRC32 crc = new CRC32();
        while (pos + OVERHEAD <= n) {
            if (b[pos] != (byte) 0xA5 || b[pos + 1] != (byte) 0x5A) { pos++; pendingSkip++; continue; }
            int len = ((b[pos + 2] & 0xff) << 8) | (b[pos + 3] & 0xff);
            if (len > MAX_PAYLOAD || pos + OVERHEAD + len > n) { pos++; pendingSkip++; continue; }
            crc.reset();
            crc.update(b, pos + 2, 10 + len);
            int want = ByteBuffer.wrap(b, pos + 12 + len, 4).getInt();
            if ((int) crc.getValue() != want) { pos++; pendingSkip++; continue; }
            long ts = ByteBuffer.wrap(b, pos + 4, 8).getLong();
            skipped += pendingSkip;
            pendingSkip = 0;
            count++;
            if (ts < min) min = ts;
            if (ts > max) max = ts;
            if (v != null && ts >= from && ts < to) {
                v.accept(ts, ByteBuffer.wrap(b, pos + 12, len).slice());
            }
            pos += OVERHEAD + len;
            validEnd = pos;
        }
        return new long[] {count, min, max, validEnd, skipped};
    }

    /** 追加一条记录（先进写缓冲，由 flush / sync 落盘）。 */
    public synchronized void append(long ts, byte[] payload) throws IOException {
        if (closed) throw new IOException("log closed");
        if (payload.length > MAX_PAYLOAD) throw new IOException("payload too large");
        Seg s = segs.get(segs.size() - 1);
        if (s.size >= maxSegmentBytes && s.count > 0) {
            flushBuffer();
            active.force(true);
            active.close();
            writeIdx(s);
            newSegment(s.seq + 1);
            s = segs.get(segs.size() - 1);
        }
        int total = OVERHEAD + payload.length;
        if (wbuf.remaining() < total) flushBuffer();
        int start = wbuf.position();
        wbuf.put((byte) 0xA5).put((byte) 0x5A).putShort((short) payload.length).putLong(ts).put(payload);
        CRC32 crc = new CRC32();
        crc.update(wbuf.array(), start + 2, 10 + payload.length);
        wbuf.putInt((int) crc.getValue());
        s.size += total;
        s.count++;
        if (ts < s.minTs) s.minTs = ts;
        if (ts > s.maxTs) s.maxTs = ts;
    }

    private void flushBuffer() throws IOException {
        if (wbuf.position() == 0) return;
        wbuf.flip();
        while (wbuf.hasRemaining()) active.write(wbuf);
        wbuf.clear();
    }

    /** 把写缓冲交给操作系统（不保证落盘）。 */
    public synchronized void flush() throws IOException {
        if (!closed) flushBuffer();
    }

    /** 刷盘：写缓冲 + fsync。 */
    public synchronized void sync() throws IOException {
        if (closed) return;
        flushBuffer();
        active.force(false);
    }

    /** 扫描时间落在 [from, to) 内的记录。段内按写入顺序回调。 */
    public void scan(long from, long to, Visitor v) throws IOException {
        List<Object[]> snap = new ArrayList<>();
        synchronized (this) {
            if (closed) return;
            flushBuffer();
            for (Seg s : segs) {
                if (s.count == 0 || s.maxTs < from || s.minTs >= to) continue;
                snap.add(new Object[] {s.path, s.size});
            }
        }
        for (Object[] o : snap) {
            Path p = (Path) o[0];
            long size = (Long) o[1];
            byte[] data;
            try {
                data = Files.readAllBytes(p);
            } catch (java.nio.file.NoSuchFileException e) {
                continue; // 扫描期间被保留策略删除
            }
            parse(data, (int) Math.min(size, data.length), from, to, v);
        }
    }

    /** 删除"最大时间早于 cutoff"的已封闭段，返回删除的段数。 */
    public synchronized int deleteBefore(long cutoff) throws IOException {
        int n = 0;
        for (int i = 0; i < segs.size() - 1; ) {
            Seg s = segs.get(i);
            if (s.count == 0 || s.maxTs < cutoff) {
                Files.deleteIfExists(s.path);
                Files.deleteIfExists(idxPath(s));
                segs.remove(i);
                n++;
            } else {
                i++;
            }
        }
        return n;
    }

    public synchronized long minTs() {
        long m = Long.MAX_VALUE;
        for (Seg s : segs) if (s.count > 0 && s.minTs < m) m = s.minTs;
        return m;
    }

    public synchronized long totalBytes() {
        long t = 0;
        for (Seg s : segs) t += s.size;
        return t;
    }

    public synchronized long recordCount() {
        long t = 0;
        for (Seg s : segs) t += s.count;
        return t;
    }

    public synchronized int segmentCount() { return segs.size(); }

    /** 打开时因尾部撕裂而截掉的字节数。 */
    public long truncatedBytes() { return truncatedBytes; }

    /** 打开时发现的中段损坏字节数。 */
    public long corruptBytes() { return corruptBytes; }

    @Override
    public synchronized void close() throws IOException {
        if (closed) return;
        flushBuffer();
        active.force(true);
        active.close();
        closed = true;
    }
}

package pulsewatch.store;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.UnaryOperator;
import pulsewatch.util.Json;
import pulsewatch.util.Log;

/**
 * 小型持久化文档库：若干"集合"（id → 对象）和若干"分区"（单个对象），整体存成一个 JSON 文件。
 *
 * 写入方式：先写临时文件并 fsync，再原子改名覆盖正式文件，最后 fsync 目录，
 * 因此任何时刻崩溃，磁盘上要么是旧版本要么是新版本，不会出现写了一半的文件。
 * 文件带 schemaVersion，打开旧版本时依次执行迁移；遇到比程序更新的版本拒绝打开。
 */
public final class DocStore {

    /** 把 fromVersion 的文档就地升级到 fromVersion + 1。 */
    public interface Migration extends UnaryOperator<Map<String, Object>> {}

    /** 存储文件损坏或版本不兼容。 */
    public static final class StoreException extends IOException {
        private static final long serialVersionUID = 1L;
        public StoreException(String m) { super(m); }
    }

    /** 乐观并发冲突：提交的 version 与当前不一致。 */
    public static final class ConflictException extends RuntimeException {
        private static final long serialVersionUID = 1L;
        public ConflictException() { super("version conflict"); }
    }

    private final Path file;
    private final int version;
    private final Map<String, Map<Long, Map<String, Object>>> colls = new LinkedHashMap<>();
    private final Map<String, Map<String, Object>> sections = new LinkedHashMap<>();
    private long seq = 0;
    private boolean autoSave = true;
    private boolean dirty;
    private int batchDepth;
    private boolean recoveredFromBackup;

    public DocStore(Path file, int version, List<Migration> migrations) throws IOException {
        this.file = file;
        this.version = version;
        Files.createDirectories(file.toAbsolutePath().getParent());
        Files.deleteIfExists(tmpPath());
        if (Files.exists(file)) {
            Map<String, Object> doc;
            try {
                doc = Json.parseObject(Files.readString(file, StandardCharsets.UTF_8));
                if (!"pulsewatch-doc".equals(doc.get("format"))) throw new Json.ParseException("bad format marker");
            } catch (RuntimeException | IOException e) {
                Path bak = bakPath();
                if (!Files.exists(bak)) {
                    throw new StoreException("corrupt store file " + file + " (" + e.getMessage() + ") and no backup found");
                }
                Log.warn("store file " + file + " is corrupt (" + e.getMessage() + "), recovering from " + bak);
                try {
                    doc = Json.parseObject(Files.readString(bak, StandardCharsets.UTF_8));
                } catch (RuntimeException e2) {
                    throw new StoreException("corrupt store file " + file + " and corrupt backup");
                }
                Files.move(file, file.resolveSibling(file.getFileName() + ".corrupt"), StandardCopyOption.REPLACE_EXISTING);
                recoveredFromBackup = true;
            }
            int v = Json.integer(doc, "schemaVersion", 1);
            if (v > version) {
                throw new StoreException("store file " + file + " has schema version " + v
                        + ", newer than supported " + version);
            }
            boolean migrated = false;
            while (v < version) {
                if (v - 1 >= migrations.size()) throw new StoreException("no migration from schema version " + v);
                doc = migrations.get(v - 1).apply(doc);
                v++;
                migrated = true;
            }
            load(doc);
            if (migrated || recoveredFromBackup) save();
            // 启动成功后留一份备份，正式文件万一损坏时可以回退
            Files.copy(file, bakPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private Path tmpPath() { return file.resolveSibling(file.getFileName() + ".tmp"); }
    private Path bakPath() { return file.resolveSibling(file.getFileName() + ".bak"); }

    public boolean recoveredFromBackup() { return recoveredFromBackup; }

    private void load(Map<String, Object> doc) {
        seq = Json.lng(doc, "seq", 0);
        Map<String, Object> cs = Json.map(doc, "collections");
        if (cs != null) {
            for (Map.Entry<String, Object> e : cs.entrySet()) {
                Map<Long, Map<String, Object>> c = new LinkedHashMap<>();
                if (e.getValue() instanceof List<?> l) {
                    for (Object o : l) {
                        if (o instanceof Map) {
                            Map<String, Object> m = Json.asMap(o);
                            long id = Json.lng(m, "id", 0);
                            if (id > 0) { c.put(id, m); seq = Math.max(seq, id); }
                        }
                    }
                }
                colls.put(e.getKey(), c);
            }
        }
        Map<String, Object> ss = Json.map(doc, "sections");
        if (ss != null) {
            for (Map.Entry<String, Object> e : ss.entrySet()) {
                if (e.getValue() instanceof Map) sections.put(e.getKey(), Json.asMap(e.getValue()));
            }
        }
    }

    /** 关闭自动保存后，修改只标记为脏，由调用方定期 flush()。 */
    public synchronized void setAutoSave(boolean on) { this.autoSave = on; }

    private void changed(boolean durable) throws IOException {
        dirty = true;
        if (batchDepth == 0 && (autoSave || durable)) save();
    }

    /** 批量修改：期间只在结束时保存一次。 */
    public synchronized void batch(Runnable r) throws IOException {
        batchDepth++;
        try {
            r.run();
        } finally {
            batchDepth--;
        }
        if (batchDepth == 0 && dirty && autoSave) save();
    }

    public synchronized void flush() throws IOException {
        if (dirty) save();
    }

    private void save() throws IOException {
        Map<String, Object> doc = new LinkedHashMap<>();
        doc.put("format", "pulsewatch-doc");
        doc.put("schemaVersion", version);
        doc.put("seq", seq);
        Map<String, Object> cs = new LinkedHashMap<>();
        for (Map.Entry<String, Map<Long, Map<String, Object>>> e : colls.entrySet()) {
            cs.put(e.getKey(), new ArrayList<>(e.getValue().values()));
        }
        doc.put("collections", cs);
        doc.put("sections", sections);
        byte[] bytes = Json.write(doc).getBytes(StandardCharsets.UTF_8);
        Path tmp = tmpPath();
        try (FileChannel ch = FileChannel.open(tmp, StandardOpenOption.CREATE, StandardOpenOption.WRITE,
                StandardOpenOption.TRUNCATE_EXISTING)) {
            ByteBuffer bb = ByteBuffer.wrap(bytes);
            while (bb.hasRemaining()) ch.write(bb);
            ch.force(true);
        }
        Files.move(tmp, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        try (FileChannel d = FileChannel.open(file.toAbsolutePath().getParent(), StandardOpenOption.READ)) {
            d.force(true);
        } catch (IOException e) {
            // 某些文件系统不支持对目录 fsync，忽略
        }
        dirty = false;
    }

    private Map<Long, Map<String, Object>> coll(String name) {
        return colls.computeIfAbsent(name, k -> new LinkedHashMap<>());
    }

    public synchronized long nextId() { return ++seq; }

    public synchronized Map<String, Object> get(String coll, long id) {
        Map<String, Object> m = coll(coll).get(id);
        return m == null ? null : Json.copyMap(m);
    }

    public synchronized List<Map<String, Object>> list(String coll) {
        List<Map<String, Object>> out = new ArrayList<>();
        for (Map<String, Object> m : coll(coll).values()) out.add(Json.copyMap(m));
        return out;
    }

    public synchronized int count(String coll) { return coll(coll).size(); }

    /**
     * 新增或更新。没有 id 时分配新 id；对象带 version 字段且与当前不一致时抛 ConflictException。
     * 每次保存 version 自增。返回保存后的副本。
     */
    public synchronized Map<String, Object> put(String coll, Map<String, Object> obj) throws IOException {
        return put(coll, obj, true);
    }

    public synchronized Map<String, Object> put(String coll, Map<String, Object> obj, boolean durable) throws IOException {
        Map<String, Object> m = Json.copyMap(obj);
        long id = Json.lng(m, "id", 0);
        Map<Long, Map<String, Object>> c = coll(coll);
        long ver = 1;
        if (id <= 0) {
            id = ++seq;
            m.put("id", id);
        } else {
            Map<String, Object> cur = c.get(id);
            if (cur != null) {
                long curVer = Json.lng(cur, "version", 1);
                if (m.get("version") instanceof Number n && n.longValue() != curVer) throw new ConflictException();
                ver = curVer + 1;
            }
            seq = Math.max(seq, id);
        }
        m.put("version", ver);
        c.put(id, m);
        changed(durable);
        return Json.copyMap(m);
    }

    /**
     * 原子地"读-改-写"一个对象：在库锁内执行 fn，避免并发修改互相覆盖。
     * 对象不存在时返回 null。
     */
    public synchronized Map<String, Object> update(String coll, long id,
            java.util.function.Consumer<Map<String, Object>> fn, boolean durable) throws IOException {
        Map<String, Object> cur = coll(coll).get(id);
        if (cur == null) return null;
        Map<String, Object> m = Json.copyMap(cur);
        fn.accept(m);
        m.put("id", id);
        m.put("version", Json.lng(cur, "version", 1) + 1);
        coll(coll).put(id, m);
        changed(durable);
        return Json.copyMap(m);
    }

    public synchronized boolean delete(String coll, long id) throws IOException {
        boolean r = coll(coll).remove(id) != null;
        if (r) changed(true);
        return r;
    }

    /** 只保留集合中 id 最大的 max 条（用于投递日志等有上限的集合）。 */
    public synchronized void trim(String coll, int max, java.util.function.Predicate<Map<String, Object>> removable) {
        Map<Long, Map<String, Object>> c = coll(coll);
        int over = c.size() - max;
        if (over <= 0) return;
        var it = c.values().iterator();
        while (over > 0 && it.hasNext()) {
            if (removable.test(it.next())) { it.remove(); over--; dirty = true; }
        }
    }

    public synchronized Map<String, Object> section(String name) {
        Map<String, Object> m = sections.get(name);
        return m == null ? new LinkedHashMap<>() : Json.copyMap(m);
    }

    public synchronized void setSection(String name, Map<String, Object> value) throws IOException {
        setSection(name, value, true);
    }

    public synchronized void setSection(String name, Map<String, Object> value, boolean durable) throws IOException {
        sections.put(name, Json.copyMap(value));
        changed(durable);
    }

    /** 导出全部内容（深拷贝）。 */
    public synchronized Map<String, Object> dump() {
        Map<String, Object> out = new LinkedHashMap<>();
        for (String k : colls.keySet()) out.put(k, list(k));
        Map<String, Object> ss = new LinkedHashMap<>();
        for (String k : sections.keySet()) ss.put(k, section(k));
        out.put("_sections", ss);
        return out;
    }
}

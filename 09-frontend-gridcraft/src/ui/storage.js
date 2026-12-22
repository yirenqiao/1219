// 持久化：IndexedDB 存文档（表头 + 按行分块）、操作日志（崩溃安全）、版本快照（gzip）。
// 只保存脏分块；每次提交先追加操作日志，快照落盘后清理日志。
import { Workbook, Sheet, applyOp, rowToJSON } from '../core/model.js';
import { gzip, gunzip } from '../core/zip.js';

const DB_NAME = 'gridcraft';
const CHUNK = 512;
let dbp = null;

const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = (tx) => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('abort')); });

export function openDB() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        db.createObjectStore('docs', { keyPath: 'id' });
        db.createObjectStore('chunks');
        db.createObjectStore('oplog');
        const v = db.createObjectStore('versions', { keyPath: 'vid', autoIncrement: true });
        v.createIndex('doc', 'docId');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
      r.onblocked = () => rej(new Error('blocked'));
    });
  }
  return dbp;
}
export const newId = () => 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const range = (docId, sheetId) => (sheetId === undefined ? IDBKeyRange.bound([docId], [docId, []]) : IDBKeyRange.bound([docId, sheetId], [docId, sheetId, []]));

export async function listDocs() {
  const db = await openDB();
  const all = await req(db.transaction('docs').objectStore('docs').getAll());
  return all.map((d) => ({ id: d.id, name: d.name, created: d.created, modified: d.modified, opened: d.opened || d.modified })).sort((a, b) => b.opened - a.opened);
}

function headOf(wb) {
  const j = { styles: wb.styles, nextId: wb.nextId, names: [...wb.names.values()].map((n) => ({ name: n.name, ref: n.ref })), sheets: wb.sheets.map((s) => s.metaJSON()) };
  return JSON.parse(JSON.stringify(j));
}
function chunkOf(sh, idx) {
  const rows = [];
  const end = Math.min(sh.rows.length, (idx + 1) * CHUNK);
  for (let r = idx * CHUNK; r < end; r++) { const x = rowToJSON(sh.rows[r], r); if (x) rows.push(x); }
  return rows;
}

/**
 * 保存文档。dirty: Map(sheetId → {all, chunks:Set}) 或 null 表示全部保存。
 * 该函数不依赖 DOM，应用中由 Worker 调用（序列化与写库都不占用主线程）。
 * 表头（样式、命名区域、各表元数据）每次都写；单元格只写脏分块。
 */
export async function saveDoc(info, wb, dirty, seq) {
  // 先同步地把要写的内容全部序列化（调用后工作簿可以继续被修改，快照仍与 seq 严格对应），再做异步的数据库写入
  const head = headOf(wb);
  const puts = [], wipes = [], dels = [];
  for (const sh of wb.sheets) {
    const d = dirty ? dirty.get(sh.id) : { all: true };
    if (!d) continue;
    if (d.all) {
      wipes.push(sh.id);
      const n = Math.ceil(sh.rows.length / CHUNK);
      for (let i = 0; i < n; i++) { const rows = chunkOf(sh, i); if (rows.length) puts.push([[info.id, sh.id, i], rows]); }
    } else {
      for (const i of d.chunks) { const rows = chunkOf(sh, i); if (rows.length) puts.push([[info.id, sh.id, i], rows]); else dels.push([info.id, sh.id, i]); }
    }
  }
  const alive = new Set(wb.sheets.map((s) => s.id));
  const db = await openDB();
  const prev = await req(db.transaction('docs').objectStore('docs').get(info.id));
  const tx = db.transaction(['docs', 'chunks', 'oplog'], 'readwrite');
  const chunks = tx.objectStore('chunks');
  const now = Date.now();
  if (prev) for (const s of prev.head.sheets) if (!alive.has(s.id)) chunks.delete(range(info.id, s.id));
  for (const id of wipes) chunks.delete(range(info.id, id));
  for (const key of dels) chunks.delete(key);
  for (const [key, rows] of puts) chunks.put(rows, key);
  tx.objectStore('docs').put({ id: info.id, name: info.name, created: (prev && prev.created) || info.created || now, modified: now, opened: now, seq, head });
  tx.objectStore('oplog').delete(IDBKeyRange.bound([info.id, 0], [info.id, seq]));
  await done(tx);
}

/** 追加操作日志（在快照落盘前保证已提交的修改不丢） */
export async function appendOps(docId, seq, ops) {
  const db = await openDB();
  const tx = db.transaction('oplog', 'readwrite');
  tx.objectStore('oplog').put(ops, [docId, seq]);
  await done(tx);
}

/** 读取文档并重放快照之后的操作日志。返回 {info, wb, seq, replayed} 或 null */
export async function loadDoc(id) {
  const db = await openDB();
  const tx = db.transaction(['docs', 'chunks', 'oplog']);
  const doc = await req(tx.objectStore('docs').get(id));
  if (!doc) return null;
  const wb = Workbook.fromJSON({ styles: doc.head.styles, names: doc.head.names, nextId: doc.head.nextId, sheets: doc.head.sheets });
  const lists = await req(tx.objectStore('chunks').getAll(range(id)));
  const keys = await req(tx.objectStore('chunks').getAllKeys(range(id)));
  keys.forEach((k, i) => { const sh = wb.sheetById(k[1]); if (sh) for (const x of lists[i]) sh.loadRow(x); });
  const logKeys = await req(tx.objectStore('oplog').getAllKeys(IDBKeyRange.bound([id, 0], [id, Infinity])));
  const logs = await req(tx.objectStore('oplog').getAll(IDBKeyRange.bound([id, 0], [id, Infinity])));
  let seq = doc.seq || 0, replayed = 0;
  logKeys.forEach((k, i) => {
    if (k[1] <= doc.seq) return;
    try { for (const op of logs[i]) applyOp(wb, op, false); replayed++; } catch { /* 损坏的日志条目跳过 */ }
    seq = Math.max(seq, k[1]);
  });
  wb.newStyles = wb.styles.length;
  return { info: { id: doc.id, name: doc.name, created: doc.created, modified: doc.modified }, wb, seq, replayed };
}

export async function touchDoc(id, patch) {
  const db = await openDB();
  const tx = db.transaction('docs', 'readwrite');
  const st = tx.objectStore('docs');
  const d = await req(st.get(id));
  if (d) st.put({ ...d, ...patch });
  await done(tx);
}
export async function deleteDoc(id) {
  const db = await openDB();
  const tx = db.transaction(['docs', 'chunks', 'oplog', 'versions'], 'readwrite');
  tx.objectStore('docs').delete(id);
  tx.objectStore('chunks').delete(range(id));
  tx.objectStore('oplog').delete(IDBKeyRange.bound([id, 0], [id, Infinity]));
  const idx = tx.objectStore('versions').index('doc');
  const keys = await req(idx.getAllKeys(id));
  for (const k of keys) tx.objectStore('versions').delete(k);
  await done(tx);
}

// ---------------------------------------------------------------- 版本快照
const enc = new TextEncoder(), dec = new TextDecoder();
export async function addVersion(docId, label, wb, auto = false, keep = 30) {
  const data = await gzip(enc.encode(JSON.stringify(wb.toJSON())));
  const db = await openDB();
  const tx = db.transaction('versions', 'readwrite');
  const st = tx.objectStore('versions');
  st.add({ docId, ts: Date.now(), label, auto, data, size: data.length });
  // 自动快照只保留最近 keep 个
  const all = await req(st.index('doc').getAll(id(docId)));
  const autos = all.filter((v) => v.auto).sort((a, b) => a.ts - b.ts);
  for (let i = 0; i < autos.length - keep; i++) st.delete(autos[i].vid);
  await done(tx);
}
const id = (x) => x;
export async function listVersions(docId) {
  const db = await openDB();
  const all = await req(db.transaction('versions').objectStore('versions').index('doc').getAll(docId));
  return all.map((v) => ({ vid: v.vid, ts: v.ts, label: v.label, auto: v.auto, size: v.size })).sort((a, b) => b.ts - a.ts);
}
export async function getVersion(vid) {
  const db = await openDB();
  const v = await req(db.transaction('versions').objectStore('versions').get(vid));
  if (!v) return null;
  return JSON.parse(dec.decode(await gunzip(v.data, 1024 * 1024 * 1024)));
}
export async function deleteVersion(vid) {
  const db = await openDB();
  const tx = db.transaction('versions', 'readwrite');
  tx.objectStore('versions').delete(vid);
  await done(tx);
}
/** 释放空间：删除所有文档的自动快照 */
export async function purgeAutoVersions() {
  const db = await openDB();
  const tx = db.transaction('versions', 'readwrite');
  const st = tx.objectStore('versions');
  const all = await req(st.getAll());
  let n = 0;
  for (const v of all) if (v.auto) { st.delete(v.vid); n++; }
  await done(tx);
  return n;
}
export async function storageEstimate() {
  try { const e = await navigator.storage.estimate(); return { usage: e.usage || 0, quota: e.quota || 0 }; } catch { return { usage: 0, quota: 0 }; }
}
export const isQuotaError = (err) => !!err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || err)));
void Sheet;

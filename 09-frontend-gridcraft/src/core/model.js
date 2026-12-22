// 工作簿数据模型与可逆操作（op）。主线程与 Worker 各持有一份，通过相同的 op 序列保持一致。
// 单元格槽位（slot）：普通值直接存原始类型；带公式/样式/批注时为对象 {v,f,c,s,n}（c 为公式缓存值）。
import { MAX_ROWS, MAX_COLS } from './refs.js';
import { structAdjust, insRange, delRange, renameSheetRefs, killSheetRefs } from './refadjust.js';

export const DEFAULT_COL_W = 88;
export const DEFAULT_ROW_H = 22;

/** 规范化槽位：空 → undefined；只有值的对象 → 原始值 */
export function norm(slot) {
  if (slot === undefined || slot === null || slot === '') return undefined;
  if (typeof slot !== 'object') return slot;
  const hasF = slot.f !== undefined, hasS = slot.s !== undefined && slot.s !== 0, hasN = slot.n !== undefined && slot.n !== '';
  if (!hasF && !hasS && !hasN) return slot.v === undefined || slot.v === null || slot.v === '' ? undefined : slot.v;
  return slot;
}
/** 槽位的原始输入值（公式单元格返回 undefined） */
export const slotRaw = (s) => (typeof s === 'object' && s !== null ? (s.f !== undefined ? undefined : s.v ?? null) : s ?? null);
/** 槽位的显示值（公式取缓存） */
export const slotVal = (s) => (typeof s === 'object' && s !== null ? (s.f !== undefined ? s.c ?? null : s.v ?? null) : s ?? null);
export const slotStyle = (s) => (typeof s === 'object' && s !== null && s.s ? s.s : 0);
export const slotFormula = (s) => (typeof s === 'object' && s !== null ? s.f : undefined);
/** 用于持久化/传输的槽位（去掉引擎私有字段） */
function cleanSlot(s) {
  if (typeof s !== 'object' || s === null) return s ?? null;
  const o = {};
  if (s.f !== undefined) { o.f = s.f; if (s.c !== undefined && s.c !== null) o.c = s.c; } else if (s.v !== undefined && s.v !== null) o.v = s.v;
  if (s.s) o.s = s.s;
  if (s.n) o.n = s.n;
  return o;
}

const META_KEYS = ['merges', 'validations', 'cf', 'charts', 'filter', 'freeze', 'print'];
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

export class Sheet {
  constructor(id, name) {
    this.id = id; this.name = name; this.color = null;
    this.rows = []; this.maxC = -1;
    this.colW = new Map(); this.rowH = new Map(); this.colS = new Map(); this.rowS = new Map();
    this.hidR = new Set(); this.hidC = new Set(); this.filtR = new Set();
    this.merges = []; this.validations = []; this.cf = []; this.charts = []; this.filter = null;
    this.freeze = { r: 0, c: 0 }; this.print = null;
    this.spill = new Map(); this.spR = 0; this.spC = 0;
    this.layoutV = 0; // 行高列宽/隐藏状态版本号，布局缓存据此失效
  }
  get(r, c) { const row = this.rows[r]; return row === undefined ? undefined : row[c]; }
  _set(r, c, slot) {
    let row = this.rows[r];
    if (slot === undefined) { if (row !== undefined && c < row.length) row[c] = undefined; return; }
    if (row === undefined) row = this.rows[r] = [];
    row[c] = slot;
    if (c > this.maxC) this.maxC = c;
  }
  /** 已用范围（行数、列数） */
  extent() { return { rows: Math.max(this.rows.length, this.spR), cols: Math.max(this.maxC + 1, this.spC) }; }
  /** 单元格最终样式 id（单元格 > 行 > 列） */
  styleAt(r, c) {
    const s = slotStyle(this.get(r, c));
    return s || this.rowS.get(r) || this.colS.get(c) || 0;
  }
  /** 显示值（含溢出区域） */
  valueAt(r, c) {
    const s = this.get(r, c);
    if (s !== undefined) { const v = slotVal(s); if (v !== null || slotFormula(s) !== undefined) return v; }
    if (this.spill.size) { const e = this.spill.get(r * 16384 + c); if (e) return e.v; }
    return null;
  }
  mergeAt(r, c) {
    const ms = this.merges;
    for (let i = 0; i < ms.length; i++) { const m = ms[i]; if (r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2) return m; }
    return null;
  }
  toJSON() {
    const rows = [];
    for (let r = 0; r < this.rows.length; r++) { const x = rowToJSON(this.rows[r], r); if (x) rows.push(x); }
    return { ...this.metaJSON(), rows };
  }
  metaJSON() {
    const o = { id: this.id, name: this.name };
    if (this.color) o.color = this.color;
    for (const k of ['colW', 'rowH', 'colS', 'rowS']) if (this[k].size) o[k] = [...this[k]];
    for (const k of ['hidR', 'hidC', 'filtR']) if (this[k].size) o[k] = [...this[k]];
    for (const k of META_KEYS) { const v = this[k]; if (v && (!Array.isArray(v) || v.length)) o[k] = clone(v); }
    return o;
  }
  static fromJSON(o) {
    const sh = new Sheet(o.id, o.name);
    sh.color = o.color || null;
    for (const k of ['colW', 'rowH', 'colS', 'rowS']) if (Array.isArray(o[k])) sh[k] = new Map(o[k]);
    for (const k of ['hidR', 'hidC', 'filtR']) if (Array.isArray(o[k])) sh[k] = new Set(o[k]);
    for (const k of META_KEYS) if (o[k] !== undefined && o[k] !== null) sh[k] = clone(o[k]);
    if (!sh.freeze) sh.freeze = { r: 0, c: 0 };
    if (Array.isArray(o.rows)) for (const x of o.rows) sh.loadRow(x);
    return sh;
  }
  /** 载入一行序列化数据 [r, c0, [slots]] */
  loadRow(x) {
    const r = x[0], c0 = x[1], list = x[2];
    if (!(r >= 0 && r < MAX_ROWS) || !Array.isArray(list)) return;
    let row = this.rows[r];
    if (!row) row = this.rows[r] = [];
    for (let i = 0; i < list.length && c0 + i < MAX_COLS; i++) {
      const s = norm(list[i]);
      if (s !== undefined) { row[c0 + i] = s; if (c0 + i > this.maxC) this.maxC = c0 + i; }
    }
  }
}

export function rowToJSON(row, r) {
  if (!row) return null;
  let a = 0, b = row.length - 1;
  while (a <= b && (row[a] === undefined || row[a] === null)) a++;
  while (b >= a && (row[b] === undefined || row[b] === null)) b--;
  if (a > b) return null;
  const list = new Array(b - a + 1);
  for (let c = a; c <= b; c++) list[c - a] = cleanSlot(row[c]);
  return [r, a, list];
}

export class Workbook {
  constructor() {
    this.sheets = []; this.names = new Map(); this.styles = [{}]; this._styleKeys = new Map([['{}', 0]]);
    this.nextId = 1; this.newStyles = 0; // newStyles：尚未同步给 Worker/日志的样式起始下标
    this.onCell = null; this.onStruct = null; this.onTouch = null;
  }
  addSheet(name) { const sh = new Sheet(this.nextId++, name); this.sheets.push(sh); return sh; }
  sheetById(id) { for (const s of this.sheets) if (s.id === id) return s; return null; }
  sheetByName(name) { const l = name.toLowerCase(); for (const s of this.sheets) if (s.name.toLowerCase() === l) return s; return null; }
  /** 样式驻留：相同内容的样式共享一个 id */
  styleId(st) {
    const keys = Object.keys(st).filter((k) => st[k] !== undefined && st[k] !== null && st[k] !== false && st[k] !== '').sort();
    if (!keys.length) return 0;
    const o = {}; for (const k of keys) o[k] = st[k];
    const key = JSON.stringify(o);
    let id = this._styleKeys.get(key);
    if (id === undefined) { id = this.styles.length; this.styles.push(o); this._styleKeys.set(key, id); }
    return id;
  }
  /** 取出尚未同步的样式，生成 styles op */
  takeStyleOp() {
    if (this.newStyles >= this.styles.length) { this.newStyles = this.styles.length; return null; }
    const op = { t: 'styles', at: this.newStyles, list: this.styles.slice(this.newStyles) };
    this.newStyles = this.styles.length;
    return op;
  }
  setStyles(list) {
    this.styles = list.map((s) => s || {}); if (!this.styles.length) this.styles = [{}];
    this._styleKeys = new Map(this.styles.map((s, i) => [JSON.stringify(s), i]));
    this.newStyles = this.styles.length;
  }
  toJSON() {
    return {
      format: 'gridcraft', version: 2, styles: this.styles, nextId: this.nextId,
      names: [...this.names.values()].map((n) => ({ name: n.name, ref: n.ref })),
      sheets: this.sheets.map((s) => s.toJSON()),
    };
  }
  static fromJSON(o) {
    const wb = new Workbook();
    wb.setStyles(Array.isArray(o.styles) ? o.styles : [{}]);
    for (const n of o.names || []) if (n && typeof n.name === 'string' && typeof n.ref === 'string') wb.names.set(n.name.toLowerCase(), { name: n.name, ref: n.ref });
    let maxId = 0;
    for (const s of o.sheets || []) { const sh = Sheet.fromJSON(s); if (!(sh.id > 0) || wb.sheetById(sh.id)) sh.id = maxId + 1; maxId = Math.max(maxId, sh.id); wb.sheets.push(sh); }
    wb.nextId = Math.max(o.nextId || 1, maxId + 1);
    if (!wb.sheets.length) wb.addSheet('Sheet1');
    return wb;
  }
  /** 遍历全部公式单元格 */
  eachFormula(cb) {
    for (const sh of this.sheets) {
      const rows = sh.rows;
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        if (!row) continue;
        for (let c = 0; c < row.length; c++) { const s = row[c]; if (typeof s === 'object' && s !== null && s.f !== undefined) cb(sh, r, c, s); }
      }
    }
  }
}

// ---------------------------------------------------------------- 结构变更辅助
function shiftKeys(coll, at, n) {
  // n>0 插入；n<0 删除 [at, at-n)
  if (!coll.size) return coll;
  const isMap = coll instanceof Map;
  const out = isMap ? new Map() : new Set();
  const lim = MAX_ROWS;
  for (const e of coll) {
    let k = isMap ? e[0] : e;
    if (n > 0) { if (k >= at) k += n; } else { if (k >= at && k < at - n) continue; if (k >= at - n) k += n; }
    if (k >= lim) continue;
    if (isMap) out.set(k, e[1]); else out.add(k);
  }
  return out;
}

function adjustMeta(sh, k, at, n, del) {
  const f = (g) => (del ? delRange(g, k, at, n) : insRange(g, k, at, n));
  sh.merges = sh.merges.map(f).filter((g) => g && (g.r1 !== g.r2 || g.c1 !== g.c2));
  const multi = (list) => list.map((x) => ({ ...x, ranges: x.ranges.map(f).filter(Boolean) })).filter((x) => x.ranges.length);
  sh.validations = multi(sh.validations);
  sh.cf = multi(sh.cf);
  sh.charts = sh.charts.map((ch) => { if (!ch.range) return ch; const g = f(ch.range); return g ? { ...ch, range: g } : { ...ch, range: null }; });
  if (sh.filter) {
    const g = f(sh.filter.range);
    if (!g) sh.filter = null;
    else if (k === 'col') {
      const cols = {};
      for (const [c, v] of Object.entries(sh.filter.cols || {})) {
        const p = f({ r1: 0, r2: 0, c1: +c, c2: +c });
        if (p) cols[p.c1] = v;
      }
      sh.filter = { ...sh.filter, range: g, cols };
    } else sh.filter = { ...sh.filter, range: g };
  }
  const fz = sh.freeze;
  if (k === 'row' && fz.r > at) sh.freeze = { ...fz, r: del ? Math.max(at, fz.r - n) : fz.r + n };
  if (k === 'col' && fz.c > at) sh.freeze = { ...fz, c: del ? Math.max(at, fz.c - n) : fz.c + n };
}

function snapshotMeta(wb, sh) {
  const m = {};
  for (const k of META_KEYS) m[k] = clone(sh[k]);
  m.names = [...wb.names.values()].map((x) => [x.name, x.ref]);
  m.axis = {};
  for (const k of ['colW', 'rowH', 'colS', 'rowS', 'hidR', 'hidC', 'filtR']) m.axis[k] = [...sh[k]];
  return m;
}
function restoreMeta(wb, sh, m) {
  for (const k of META_KEYS) sh[k] = clone(m[k]) ?? (k === 'filter' || k === 'print' ? null : k === 'freeze' ? { r: 0, c: 0 } : []);
  setNames(wb, m.names);
  for (const k of ['colW', 'rowH', 'colS', 'rowS']) sh[k] = new Map(m.axis[k]);
  for (const k of ['hidR', 'hidC', 'filtR']) sh[k] = new Set(m.axis[k]);
}
function setNames(wb, list) {
  wb.names = new Map();
  for (const [name, ref] of list) wb.names.set(name.toLowerCase(), { name, ref });
}

/** 对全工作簿的公式与命名区域应用改写函数 fn(text, selfIsTarget)；返回被改动公式的原文列表 */
function rewriteAll(wb, target, fn, wantInv) {
  const changed = [];
  wb.eachFormula((sh, r, c, s) => {
    const nf = fn(s.f, sh === target);
    if (nf !== s.f) {
      if (wantInv) changed.push([sh.id, r, c, s.f]);
      sh.rows[r][c] = { ...stripEngine(s), f: nf };
    }
  });
  for (const nm of wb.names.values()) {
    const nf = fn(nm.ref, false);
    if (nf !== nm.ref) wb.names.set(nm.name.toLowerCase(), { name: nm.name, ref: nf });
  }
  return changed;
}
function stripEngine(s) { const o = {}; for (const k in s) if (k[0] !== '_') o[k] = s[k]; return o; }
function restoreFormulas(wb, list) {
  for (const [sid, r, c, f] of list) {
    const sh = wb.sheetById(sid);
    const s = sh && sh.get(r, c);
    if (typeof s === 'object' && s !== null) sh.rows[r][c] = { ...stripEngine(s), f };
    else if (sh) sh._set(r, c, { f });
  }
}

function insertAxis(sh, k, at, n) {
  if (k === 'row') {
    if (at < sh.rows.length) {
      const tail = sh.rows.slice(at);
      sh.rows.length = at;
      sh.rows.length = at + n;
      for (let i = 0; i < tail.length && at + n + i < MAX_ROWS; i++) if (tail[i] !== undefined) sh.rows[at + n + i] = tail[i];
      if (sh.rows.length < Math.min(MAX_ROWS, at + n + tail.length)) sh.rows.length = Math.min(MAX_ROWS, at + n + tail.length);
    }
    for (const key of ['rowH', 'rowS', 'hidR', 'filtR']) sh[key] = shiftKeys(sh[key], at, n);
  } else {
    for (const row of sh.rows) {
      if (!row || row.length <= at) continue;
      const tail = row.slice(at);
      row.length = at + n;
      for (let i = at; i < at + n; i++) row[i] = undefined;
      for (let i = 0; i < tail.length && at + n + i < MAX_COLS; i++) row[at + n + i] = tail[i];
    }
    if (sh.maxC >= at) sh.maxC = Math.min(MAX_COLS - 1, sh.maxC + n);
    for (const key of ['colW', 'colS', 'hidC']) sh[key] = shiftKeys(sh[key], at, n);
  }
}
function removeAxis(sh, k, at, n) {
  // 返回被删除的数据 [[索引, 行数据或片段]...]
  const saved = [];
  if (k === 'row') {
    const removed = sh.rows.splice(at, n);
    removed.forEach((row, i) => { const x = rowToJSON(row, at + i); if (x) saved.push(x); });
    for (const key of ['rowH', 'rowS', 'hidR', 'filtR']) sh[key] = shiftKeys(sh[key], at, -n);
  } else {
    for (let r = 0; r < sh.rows.length; r++) {
      const row = sh.rows[r];
      if (!row || row.length <= at) continue;
      const seg = row.splice(at, n);
      const x = rowToJSON(seg, r);
      if (x) saved.push([r, at + x[1], x[2]]);
    }
    for (const key of ['colW', 'colS', 'hidC']) sh[key] = shiftKeys(sh[key], at, -n);
  }
  return saved;
}

// ---------------------------------------------------------------- op 应用
/**
 * 应用一个操作并返回其逆操作（wantInv=false 时返回 null，Worker 镜像用）。
 * 所有 op 都是可结构化克隆的纯数据。
 */
export function applyOp(wb, op, wantInv = true) {
  switch (op.t) {
    case 'block': {
      const sh = wb.sheetById(op.sh);
      if (!sh) return null;
      const { r, c, h, w, d } = op;
      const old = wantInv ? new Array(h * w) : null;
      let k = 0;
      for (let i = 0; i < h; i++) {
        const rr = r + i;
        for (let j = 0; j < w; j++, k++) {
          const cc = c + j;
          const prev = sh.get(rr, cc);
          const next = norm(d[k]);
          if (old) old[k] = prev === undefined ? null : prev;
          if (prev === next) continue;
          sh._set(rr, cc, next);
          if (wb.onCell) wb.onCell(sh, rr, cc, prev, next);
        }
      }
      if (wb.onTouch) wb.onTouch(sh, r, r + h - 1);
      return old ? { t: 'block', sh: op.sh, r, c, h, w, d: old } : null;
    }
    case 'rc': {
      const sh = wb.sheetById(op.sh);
      if (!sh) return null;
      const coll = sh[op.k];
      const old = wantInv ? new Array(op.idx.length) : null;
      const isSet = coll instanceof Set;
      for (let i = 0; i < op.idx.length; i++) {
        const k = op.idx[i], v = Array.isArray(op.val) ? op.val[i] : op.val;
        if (isSet) { if (old) old[i] = coll.has(k); if (v) coll.add(k); else coll.delete(k); }
        else { if (old) old[i] = coll.get(k) ?? null; if (v === null || v === undefined) coll.delete(k); else coll.set(k, v); }
      }
      sh.layoutV++;
      if (wb.onTouch) wb.onTouch(sh, -1, -1, true);
      if (wb.onStruct && (op.k === 'filtR' || op.k === 'hidR')) wb.onStruct('rows');
      return old ? { t: 'rc', sh: op.sh, k: op.k, idx: op.idx, val: old } : null;
    }
    case 'ins': case 'del': {
      const sh = wb.sheetById(op.sh);
      if (!sh) return null;
      const { k, at, n } = op, del = op.t === 'del';
      const before = wantInv ? snapshotMeta(wb, sh) : null;
      const lower = sh.name.toLowerCase();
      let saved = null;
      // 先改写公式（按操作前的位置记录原文），再移动数据
      const changed = rewriteAll(wb, sh, (f, self) => structAdjust(f, self, lower, k, at, n, del), wantInv);
      if (del) saved = removeAxis(sh, k, at, n); else insertAxis(sh, k, at, n);
      adjustMeta(sh, k, at, n, del);
      if (op.restore) {
        const rs = op.restore;
        if (rs.rows) for (const x of rs.rows) sh.loadRow(x);
        if (rs.meta) restoreMeta(wb, sh, rs.meta);
        if (rs.f) restoreFormulas(wb, rs.f);
      }
      sh.layoutV++;
      if (wb.onTouch) wb.onTouch(sh, -1, -1);
      if (wb.onStruct) wb.onStruct('axis');
      if (!wantInv) return null;
      return { t: del ? 'ins' : 'del', sh: op.sh, k, at, n, restore: { rows: saved || undefined, meta: before, f: changed } };
    }
    case 'meta': {
      const sh = wb.sheetById(op.sh);
      if (!sh) return null;
      const old = op.k === 'name' || op.k === 'color' ? sh[op.k] : clone(sh[op.k]);
      if (op.k === 'name') {
        const ol = sh.name.toLowerCase();
        sh.name = op.v;
        rewriteAll(wb, null, (f) => renameSheetRefs(f, ol, op.v), false);
        if (wb.onTouch) for (const s of wb.sheets) wb.onTouch(s, -1, -1);
        if (wb.onStruct) wb.onStruct('name');
      } else {
        sh[op.k] = op.k === 'color' ? op.v : clone(op.v) ?? (op.k === 'freeze' ? { r: 0, c: 0 } : (op.k === 'filter' || op.k === 'print') ? null : []);
        if (wb.onTouch) wb.onTouch(sh, -1, -1, true);
      }
      return wantInv ? { t: 'meta', sh: op.sh, k: op.k, v: old === undefined ? null : old } : null;
    }
    case 'names': {
      const old = [...wb.names.values()].map((x) => [x.name, x.ref]);
      setNames(wb, op.v);
      if (wb.onStruct) wb.onStruct('names');
      return wantInv ? { t: 'names', v: old } : null;
    }
    case 'addSheet': {
      const sh = Sheet.fromJSON(op.data);
      if (wb.sheetById(sh.id)) return null;
      wb.sheets.splice(Math.min(op.at, wb.sheets.length), 0, sh);
      wb.nextId = Math.max(wb.nextId, sh.id + 1);
      if (op.restore && op.restore.f) restoreFormulas(wb, op.restore.f);
      if (op.restore && op.restore.names) setNames(wb, op.restore.names);
      if (wb.onTouch) for (const s of wb.sheets) wb.onTouch(s, -1, -1);
      if (wb.onStruct) wb.onStruct('sheets');
      return wantInv ? { t: 'delSheet', id: sh.id } : null;
    }
    case 'delSheet': {
      const at = wb.sheets.findIndex((s) => s.id === op.id);
      if (at < 0 || wb.sheets.length < 2) return null;
      const sh = wb.sheets[at];
      const data = wantInv ? sh.toJSON() : null;
      const names = wantInv ? [...wb.names.values()].map((x) => [x.name, x.ref]) : null;
      wb.sheets.splice(at, 1);
      const lower = sh.name.toLowerCase();
      const changed = rewriteAll(wb, null, (f) => killSheetRefs(f, lower), wantInv);
      if (wb.onTouch) for (const s of wb.sheets) wb.onTouch(s, -1, -1);
      if (wb.onStruct) wb.onStruct('sheets');
      return wantInv ? { t: 'addSheet', at, data, restore: { f: changed, names } } : null;
    }
    case 'moveSheet': {
      const from = wb.sheets.findIndex((s) => s.id === op.id);
      if (from < 0) return null;
      const [sh] = wb.sheets.splice(from, 1);
      wb.sheets.splice(Math.max(0, Math.min(op.to, wb.sheets.length)), 0, sh);
      if (wb.onTouch) wb.onTouch(sh, -1, -1, true);
      return wantInv ? { t: 'moveSheet', id: op.id, to: from } : null;
    }
    case 'styles': {
      for (let i = 0; i < op.list.length; i++) {
        const idx = op.at + i;
        if (idx >= wb.styles.length) { while (wb.styles.length < idx) wb.styles.push({}); wb.styles.push(op.list[i]); wb._styleKeys.set(JSON.stringify(op.list[i]), idx); }
      }
      wb.newStyles = Math.max(wb.newStyles, wb.styles.length);
      return null;
    }
    default: return null;
  }
}

export { clone };

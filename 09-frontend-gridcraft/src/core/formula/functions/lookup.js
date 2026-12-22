// 查找与引用函数、动态数组函数
import { def, ARRAY_LIMIT } from '../eval.js';
import { E, isErr, Arr, RangeRef, toNum, toStr, toBool, compare, wildcardRe } from '../../values.js';
import { MAX_ROWS, MAX_COLS, cellName, colName, quoteSheet, parseRangeA1 } from '../../refs.js';
import { grid } from './util.js';

const K = { cat: 'lookup' };
const A = { cat: 'array' };
const numArg = (v, ctx, dflt) => { if (v === undefined || v === null) return dflt; const s = ctx.scalar(v); if (s === null && dflt !== undefined) return dflt; const n = toNum(s); return n; };
const hasWild = (s) => typeof s === 'string' && /[*?~]/.test(s);
const sameType = (a, b) => typeof a === typeof b && a !== null && b !== null;

/** 精确匹配谓词（文本不区分大小写，可带通配符） */
function exactPred(key, wild = true) {
  if (wild && hasWild(key)) { const re = wildcardRe(key); return (v) => typeof v === 'string' && re.test(v); }
  return (v) => sameType(v, key) && compare(v, key) === 0;
}
/** 近似匹配：在升序序列中二分查找最后一个 ≤ key 的位置（与 Excel 相同的二分语义），找不到返回 -1 */
function approx(n, get, key) {
  let lo = 0, hi = n - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = get(mid);
    if (v === null || !sameType(v, key)) {
      // 类型不同或为空：视为大于（数字 < 文本 < 布尔 的排序下向左收缩）
      if (v !== null && compare(v, key) < 0) { ans = sameType(v, key) ? mid : ans; lo = mid + 1; } else hi = mid - 1;
    } else if (compare(v, key) <= 0) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}
function linear(n, get, pred) { for (let i = 0; i < n; i++) if (pred(get(i))) return i; return -1; }

function vh(a, ctx, horiz) {
  const key = ctx.scalar(a[0]);
  if (isErr(key)) return key;
  const tb = a[1];
  if (isErr(tb)) return tb;
  const g = grid(tb instanceof RangeRef ? tb : ctx.deref(tb), ctx);
  const idx = numArg(a[2], ctx);
  if (isErr(idx)) return idx;
  const k = Math.floor(idx);
  let ap = true;
  if (a[3] !== undefined && a[3] !== null) { ap = toBool(ctx.scalar(a[3])); if (isErr(ap)) return ap; }
  const span = horiz ? g.rows : g.cols, len = horiz ? g.usedCols : g.usedRows;
  if (k < 1) return E.VALUE;
  if (k > span) return E.REF;
  const get = horiz ? (i) => g.get(0, i) : (i) => g.get(i, 0);
  const pos = key === null ? -1 : ap ? approx(len, get, key) : linear(len, get, exactPred(key));
  if (pos < 0) return E.NA;
  return horiz ? g.get(k - 1, pos) : g.get(pos, k - 1);
}
def('VLOOKUP', (a, ctx) => vh(a, ctx, false), { ...K, min: 3, max: 4, sig: 'lookup_value, table_array, col_index_num, [range_lookup]' });
def('HLOOKUP', (a, ctx) => vh(a, ctx, true), { ...K, min: 3, max: 4, sig: 'lookup_value, table_array, row_index_num, [range_lookup]' });

/** 把一维区域/数组变成 {n, get} */
function vector(v, ctx) {
  const g = grid(v instanceof RangeRef ? v : ctx.deref(v), ctx);
  if (g.rows !== 1 && g.cols !== 1) return null;
  return g.cols === 1 ? { n: g.usedRows, total: g.rows, get: (i) => g.get(i, 0), vert: true, g } : { n: g.usedCols, total: g.cols, get: (i) => g.get(0, i), vert: false, g };
}
function matchPos(key, vec, type) {
  if (type === 0) return linear(vec.n, vec.get, exactPred(key));
  if (type > 0) return approx(vec.n, vec.get, key);
  // 降序：找最后一个 ≥ key 的位置
  let ans = -1;
  for (let i = 0; i < vec.n; i++) { const v = vec.get(i); if (sameType(v, key) && compare(v, key) >= 0) ans = i; else if (sameType(v, key)) break; }
  return ans;
}
def('MATCH', (a, ctx) => {
  const key = ctx.scalar(a[0]); if (isErr(key)) return key;
  if (isErr(a[1])) return a[1];
  const vec = vector(a[1], ctx); if (!vec) return E.NA;
  const type = numArg(a[2], ctx, 1); if (isErr(type)) return type;
  const p = key === null ? -1 : matchPos(key, vec, type);
  return p < 0 ? E.NA : p + 1;
}, { ...K, min: 2, max: 3, sig: 'lookup_value, lookup_array, [match_type]' });

function xfind(key, vec, mode, search) {
  const n = vec.n;
  const order = search < 0 ? (i) => n - 1 - i : (i) => i;
  if (mode === 0 || mode === 2) { const pred = exactPred(key, mode === 2); for (let i = 0; i < n; i++) if (pred(vec.get(order(i)))) return order(i); return -1; }
  let best = -1, bv;
  for (let i = 0; i < n; i++) {
    const k = order(i), v = vec.get(k);
    if (!sameType(v, key)) continue;
    const c = compare(v, key);
    if (c === 0) return k;
    if (mode < 0 ? c < 0 : c > 0) { if (best < 0 || (mode < 0 ? compare(v, bv) > 0 : compare(v, bv) < 0)) { best = k; bv = v; } }
  }
  return best;
}
def('XMATCH', (a, ctx) => {
  const key = ctx.scalar(a[0]); if (isErr(key)) return key;
  const vec = vector(a[1], ctx); if (!vec) return E.VALUE;
  const mode = numArg(a[2], ctx, 0), search = numArg(a[3], ctx, 1);
  if (isErr(mode)) return mode; if (isErr(search)) return search;
  const p = xfind(key, vec, mode, search);
  return p < 0 ? E.NA : p + 1;
}, { ...K, min: 2, max: 4, sig: 'lookup_value, lookup_array, [match_mode], [search_mode]' });
def('XLOOKUP', (a, ctx) => {
  const key = ctx.scalar(a[0]); if (isErr(key)) return key;
  if (isErr(a[1])) return a[1]; if (isErr(a[2])) return a[2];
  const vec = vector(a[1], ctx); if (!vec) return E.VALUE;
  const rg = grid(a[2] instanceof RangeRef ? a[2] : ctx.deref(a[2]), ctx);
  const mode = numArg(a[4], ctx, 0), search = numArg(a[5], ctx, 1);
  if (isErr(mode)) return mode; if (isErr(search)) return search;
  if ((vec.vert ? rg.rows : rg.cols) !== vec.total) return E.VALUE;
  const p = xfind(key, vec, mode, search);
  if (p < 0) return a[3] === undefined || a[3] === null ? E.NA : ctx.deref(a[3]);
  if (vec.vert) return rg.cols === 1 ? rg.get(p, 0) : Arr.make(1, rg.cols, (i, j) => rg.get(p, j));
  return rg.rows === 1 ? rg.get(0, p) : Arr.make(rg.rows, 1, (i) => rg.get(i, p));
}, { ...K, min: 3, max: 6, sig: 'lookup_value, lookup_array, return_array, [if_not_found], [match_mode], [search_mode]' });
def('LOOKUP', (a, ctx) => {
  const key = ctx.scalar(a[0]); if (isErr(key)) return key;
  const g = grid(a[1] instanceof RangeRef ? a[1] : ctx.deref(a[1]), ctx);
  const byCol = g.cols > g.rows;
  const n = byCol ? g.usedCols : g.usedRows;
  const p = approx(n, byCol ? (i) => g.get(0, i) : (i) => g.get(i, 0), key);
  if (p < 0) return E.NA;
  if (a[2] !== undefined && a[2] !== null) { const rv = vector(a[2], ctx); return rv ? rv.get(p) : E.NA; }
  return byCol ? g.get(g.rows - 1, p) : g.get(p, g.cols - 1);
}, { ...K, min: 2, max: 3, sig: 'lookup_value, lookup_vector, [result_vector]' });

def('INDEX', (a, ctx) => {
  if (isErr(a[0])) return a[0];
  let r = numArg(a[1], ctx, 0), c = numArg(a[2], ctx, 0);
  if (isErr(r)) return r; if (isErr(c)) return c;
  r = Math.floor(r); c = Math.floor(c);
  const src = a[0];
  const rows = src instanceof RangeRef ? src.r2 - src.r1 + 1 : src instanceof Arr ? src.rows : 1;
  const cols = src instanceof RangeRef ? src.c2 - src.c1 + 1 : src instanceof Arr ? src.cols : 1;
  // 一维向量时，单个下标沿向量方向取
  if (a.length < 3 && rows === 1 && cols > 1) { c = r; r = 1; }
  if (r < 0 || c < 0) return E.VALUE;
  if (r > rows || c > cols) return E.REF;
  if (src instanceof RangeRef) {
    return new RangeRef(src.s, r ? src.r1 + r - 1 : src.r1, c ? src.c1 + c - 1 : src.c1, r ? src.r1 + r - 1 : src.r2, c ? src.c1 + c - 1 : src.c2);
  }
  if (!(src instanceof Arr)) return src;
  if (r && c) return src.d[r - 1][c - 1];
  if (r) return cols === 1 ? src.d[r - 1][0] : new Arr([src.d[r - 1].slice()]);
  if (c) return rows === 1 ? src.d[0][c - 1] : new Arr(src.d.map((row) => [row[c - 1]]));
  return src;
}, { ...K, min: 2, max: 3, sig: 'array, row_num, [column_num]' });
def('OFFSET', (a, ctx) => {
  const base = a[0];
  if (isErr(base)) return base;
  if (!(base instanceof RangeRef)) return E.VALUE;
  const dr = numArg(a[1], ctx, 0), dc = numArg(a[2], ctx, 0);
  const h = numArg(a[3], ctx, base.r2 - base.r1 + 1), w = numArg(a[4], ctx, base.c2 - base.c1 + 1);
  for (const v of [dr, dc, h, w]) if (isErr(v)) return v;
  if (h === 0 || w === 0) return E.REF;
  let r1 = base.r1 + Math.trunc(dr), c1 = base.c1 + Math.trunc(dc);
  let r2 = r1 + Math.trunc(h) - (h > 0 ? 1 : -1), c2 = c1 + Math.trunc(w) - (w > 0 ? 1 : -1);
  if (r1 > r2) [r1, r2] = [r2, r1];
  if (c1 > c2) [c1, c2] = [c2, c1];
  if (r1 < 0 || c1 < 0 || r2 >= MAX_ROWS || c2 >= MAX_COLS) return E.REF;
  return new RangeRef(base.s, r1, c1, r2, c2);
}, { ...K, min: 3, max: 5, vol: 1, sig: 'reference, rows, cols, [height], [width]' });
def('INDIRECT', (a, ctx) => {
  const t = ctx.scalar(a[0]);
  if (isErr(t)) return t;
  const text = toStr(t);
  const g = parseRangeA1(text);
  if (g) {
    const sh = g.sheet !== undefined ? ctx.wb.sheetByName(g.sheet) : ctx.sheet;
    return sh ? new RangeRef(sh, g.r1, g.c1, g.r2, g.c2) : E.REF;
  }
  const nm = ctx.wb.names.get(text.toLowerCase());
  if (nm) {
    const ng = parseRangeA1(nm.ref.replace(/^=/, ''));
    if (ng) { const sh = ng.sheet !== undefined ? ctx.wb.sheetByName(ng.sheet) : ctx.wb.sheets[0]; if (sh) return new RangeRef(sh, ng.r1, ng.c1, ng.r2, ng.c2); }
  }
  return E.REF;
}, { ...K, min: 1, max: 2, vol: 1, sig: 'ref_text' });
def('ROW', (a, ctx) => {
  if (a[0] === undefined || a[0] === null) return ctx.r + 1;
  if (!(a[0] instanceof RangeRef)) return isErr(a[0]) ? a[0] : E.VALUE;
  const g = a[0];
  return g.r1 === g.r2 ? g.r1 + 1 : Arr.make(Math.min(g.r2, Math.max(g.r1, g.s.rows.length - 1)) - g.r1 + 1, 1, (i) => g.r1 + i + 1);
}, { ...K, max: 1, sig: '[reference]' });
def('COLUMN', (a, ctx) => {
  if (a[0] === undefined || a[0] === null) return ctx.c + 1;
  if (!(a[0] instanceof RangeRef)) return isErr(a[0]) ? a[0] : E.VALUE;
  const g = a[0];
  return g.c1 === g.c2 ? g.c1 + 1 : Arr.make(1, Math.min(g.c2, Math.max(g.c1, g.s.maxC)) - g.c1 + 1, (i, j) => g.c1 + j + 1);
}, { ...K, max: 1, sig: '[reference]' });
def('ROWS', ([v]) => (v instanceof RangeRef ? v.r2 - v.r1 + 1 : v instanceof Arr ? v.rows : isErr(v) ? v : 1), { ...K, min: 1, max: 1, sig: 'array' });
def('COLUMNS', ([v]) => (v instanceof RangeRef ? v.c2 - v.c1 + 1 : v instanceof Arr ? v.cols : isErr(v) ? v : 1), { ...K, min: 1, max: 1, sig: 'array' });
def('ADDRESS', ([r, c, abs, a1, sheet]) => {
  r = toNum(r); c = toNum(c); if (isErr(r)) return r; if (isErr(c)) return c;
  r = Math.floor(r); c = Math.floor(c);
  if (r < 1 || c < 1 || r > MAX_ROWS || c > MAX_COLS) return E.VALUE;
  const m = abs === undefined || abs === null ? 1 : Math.floor(toNum(abs));
  const s = cellName(r - 1, c - 1, m === 1 || m === 2, m === 1 || m === 3);
  void a1; void colName;
  return sheet !== undefined && sheet !== null ? quoteSheet(toStr(sheet)) + '!' + s : s;
}, { ...K, s: 1, min: 2, max: 5, sig: 'row_num, column_num, [abs_num], [a1], [sheet_text]' });
// HYPERLINK 只返回显示文本，绝不生成可点击链接或发起任何请求
def('HYPERLINK', ([url, label]) => (label === undefined || label === null ? url : label), { ...K, s: 1, min: 1, max: 2, sig: 'link_location, [friendly_name]' });

// ---- 动态数组 ----
const asArr = (v, ctx) => { v = ctx.deref(v); return v instanceof Arr ? v : isErr(v) ? v : new Arr([[v === undefined ? null : v]]); };
def('SEQUENCE', (a, ctx) => {
  const rows = numArg(a[0], ctx, 1), cols = numArg(a[1], ctx, 1), start = numArg(a[2], ctx, 1), step = numArg(a[3], ctx, 1);
  for (const v of [rows, cols, start, step]) if (isErr(v)) return v;
  const h = Math.floor(rows), w = Math.floor(cols);
  if (h < 1 || w < 1) return E.VALUE;
  if (h * w > ARRAY_LIMIT || h > MAX_ROWS || w > MAX_COLS) return E.NUM;
  return Arr.make(h, w, (i, j) => start + (i * w + j) * step);
}, { ...A, min: 1, max: 4, sig: 'rows, [columns], [start], [step]' });
def('TRANSPOSE', (a, ctx) => { const v = asArr(a[0], ctx); if (isErr(v)) return v; return Arr.make(v.cols, v.rows, (i, j) => v.d[j][i]); }, { ...A, min: 1, max: 1, sig: 'array' });
def('FILTER', (a, ctx) => {
  const v = asArr(a[0], ctx), inc = asArr(a[1], ctx);
  if (isErr(v)) return v; if (isErr(inc)) return inc;
  const out = [];
  if (inc.cols === 1 && inc.rows === v.rows) {
    for (let i = 0; i < v.rows; i++) { const b = toBool(inc.d[i][0]); if (isErr(b)) return b; if (b) out.push(v.d[i]); }
    if (out.length) return new Arr(out);
  } else if (inc.rows === 1 && inc.cols === v.cols) {
    const keep = [];
    for (let j = 0; j < v.cols; j++) { const b = toBool(inc.d[0][j]); if (isErr(b)) return b; if (b) keep.push(j); }
    if (keep.length) return new Arr(v.d.map((row) => keep.map((j) => row[j])));
  } else return E.VALUE;
  return a[2] === undefined || a[2] === null ? E.NA : ctx.deref(a[2]);
}, { ...A, min: 2, max: 3, sig: 'array, include, [if_empty]' });
/** 排序比较：数字 < 文本 < 布尔 < 错误 < 空 */
function sortCmp(x, y) {
  const k = (v) => (v === null ? 5 : isErr(v) ? 4 : 0);
  const kx = k(x), ky = k(y);
  if (kx || ky) return kx - ky;
  return compare(x, y);
}
def('SORT', (a, ctx) => {
  const v = asArr(a[0], ctx); if (isErr(v)) return v;
  const idx = numArg(a[1], ctx, 1), ord = numArg(a[2], ctx, 1);
  if (isErr(idx)) return idx; if (isErr(ord)) return ord;
  let byCol = false;
  if (a[3] !== undefined && a[3] !== null) { byCol = toBool(ctx.scalar(a[3])); if (isErr(byCol)) return byCol; }
  const k = Math.floor(idx) - 1, sgn = ord < 0 ? -1 : 1;
  if (byCol) {
    if (k < 0 || k >= v.rows) return E.VALUE;
    const order = Array.from({ length: v.cols }, (_, j) => j).sort((p, q) => sgn * sortCmp(v.d[k][p], v.d[k][q]) || p - q);
    return new Arr(v.d.map((row) => order.map((j) => row[j])));
  }
  if (k < 0 || k >= v.cols) return E.VALUE;
  const rows = v.d.map((row, i) => [row, i]).sort((p, q) => sgn * sortCmp(p[0][k], q[0][k]) || p[1] - q[1]);
  return new Arr(rows.map((p) => p[0]));
}, { ...A, min: 1, max: 4, sig: 'array, [sort_index], [sort_order], [by_col]' });
def('SORTBY', (a, ctx) => {
  const v = asArr(a[0], ctx); if (isErr(v)) return v;
  const keys = [];
  for (let i = 1; i < a.length; i += 2) {
    const kv = asArr(a[i], ctx); if (isErr(kv)) return kv;
    const ord = numArg(a[i + 1], ctx, 1); if (isErr(ord)) return ord;
    if (kv.rows !== v.rows || kv.cols !== 1) return E.VALUE;
    keys.push([kv, ord < 0 ? -1 : 1]);
  }
  const order = Array.from({ length: v.rows }, (_, i) => i).sort((p, q) => {
    for (const [kv, sgn] of keys) { const c = sgn * sortCmp(kv.d[p][0], kv.d[q][0]); if (c) return c; }
    return p - q;
  });
  return new Arr(order.map((i) => v.d[i]));
}, { ...A, min: 2, sig: 'array, by_array1, [sort_order1], …' });
def('UNIQUE', (a, ctx) => {
  const v = asArr(a[0], ctx); if (isErr(v)) return v;
  const seen = new Set(), out = [];
  for (const row of v.d) {
    const key = row.map((x) => (typeof x === 'string' ? 's' + x.toLowerCase() : isErr(x) ? 'e' + x.e : typeof x + String(x))).join('\u0001');
    if (!seen.has(key)) { seen.add(key); out.push(row); }
  }
  return new Arr(out);
}, { ...A, min: 1, max: 1, sig: 'array' });

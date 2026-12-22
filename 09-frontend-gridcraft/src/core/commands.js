// 命令层：把用户意图（输入、清除、设样式、粘贴、填充、排序、合并……）翻译成底层可逆 op。
// 所有函数的第一个参数 tx 来自 History.run，调用 tx.do(op) 立即生效并记入撤销栈。
import { norm, slotRaw, slotVal, slotStyle, slotFormula, clone } from './model.js';
import { MAX_ROWS, MAX_COLS, rangesIntersect } from './refs.js';
import { parseInput } from './parseinput.js';
import { shiftFormula, moveAdjust } from './refadjust.js';
import { makeFiller } from './fill.js';
import { isDateFormat } from './numfmt.js';
import { isErr } from './values.js';

export const CELL_LIMIT = 4000000;
/** 可本地化的用户级错误：key 为 i18n 键 */
export class UserError extends Error { constructor(key, params) { super(key); this.key = key; this.params = params; } }

/** 在旧槽位基础上生成新槽位（patch 中值为 undefined 的键表示删除；设置 v 会清除公式，反之亦然） */
export function mkSlot(old, patch) {
  const o = typeof old === 'object' && old !== null ? { v: old.v, f: old.f, c: old.c, s: old.s, n: old.n } : { v: old ?? undefined };
  if ('f' in patch && patch.f !== undefined) { o.v = undefined; o.c = patch.c; }
  if ('v' in patch) { o.f = undefined; o.c = undefined; }
  Object.assign(o, patch);
  for (const k of Object.keys(o)) if (o[k] === undefined || o[k] === null) delete o[k];
  return norm(o);
}
const isWholeCols = (g) => g.r1 === 0 && g.r2 >= MAX_ROWS - 1;
const isWholeRows = (g) => g.c1 === 0 && g.c2 >= MAX_COLS - 1;
const block = (tx, sh, r, c, h, w, d) => tx.do({ t: 'block', sh: sh.id, r, c, h, w, d });

/** 把区域裁剪到已用范围（没有交集返回 null） */
function clip(sh, g) {
  const e = sh.extent();
  const r2 = Math.min(g.r2, e.rows - 1), c2 = Math.min(g.c2, e.cols - 1);
  return r2 < g.r1 || c2 < g.c1 ? null : { r1: g.r1, c1: g.c1, r2, c2 };
}
function checkSize(g) { if ((g.r2 - g.r1 + 1) * (g.c2 - g.c1 + 1) > CELL_LIMIT) throw new UserError('err.rangeTooLarge'); }

/** 对区域内每个单元格做 old→new 映射并生成一个 block op */
function mapRange(tx, sh, g, fn) {
  checkSize(g);
  const h = g.r2 - g.r1 + 1, w = g.c2 - g.c1 + 1, d = new Array(h * w);
  let k = 0, changed = false;
  for (let r = g.r1; r <= g.r2; r++) {
    const row = sh.rows[r];
    for (let c = g.c1; c <= g.c2; c++, k++) {
      const old = row === undefined ? undefined : row[c];
      const nw = fn(old, r, c);
      d[k] = nw === undefined ? null : nw;
      if (nw !== old) changed = true;
    }
  }
  if (changed) block(tx, sh, g.r1, g.c1, h, w, d);
}

/** 单元格输入：解析文本为值/公式，并按需套用建议的数字格式 */
export function setInput(tx, sh, r, c, text, loc) {
  const p = parseInput(text, loc);
  const old = sh.get(r, c);
  const patch = p.f !== undefined ? { f: p.f } : { v: p.v };
  if (p.nf) {
    const sid = sh.styleAt(r, c), st = tx.wb.styles[sid] || {};
    if (!st.nf || (st.nf !== p.nf && isDateFormat(p.nf) !== isDateFormat(st.nf) && isDateFormat(p.nf))) patch.s = tx.wb.styleId({ ...st, nf: p.nf });
  }
  const nw = mkSlot(old, patch);
  block(tx, sh, r, c, 1, 1, [nw === undefined ? null : nw]);
}

/** 清除：mode = contents | formats | all | notes */
export function clearRanges(tx, sh, ranges, mode = 'contents') {
  for (const g0 of ranges) {
    if (mode === 'formats' || mode === 'all') {
      if (isWholeCols(g0)) rcSet(tx, sh, 'colS', g0.c1, Math.min(g0.c2, MAX_COLS - 1), null);
      if (isWholeRows(g0)) rcSet(tx, sh, 'rowS', g0.r1, Math.min(g0.r2, sh.extent().rows + 1000), null);
    }
    const g = clip(sh, g0);
    if (!g) continue;
    mapRange(tx, sh, g, (old) => {
      if (old === undefined) return undefined;
      if (mode === 'all') return undefined;
      if (mode === 'formats') return mkSlot(old, { s: undefined });
      if (mode === 'notes') return mkSlot(old, { n: undefined });
      return typeof old === 'object' ? mkSlot(old, { v: undefined }) : undefined;
    });
  }
}

function rcSet(tx, sh, k, a, b, val) {
  const coll = sh[k];
  const idx = [];
  if (val === null || val === false) { for (const e of coll) { const i = coll instanceof Map ? e[0] : e; if (i >= a && i <= b) idx.push(i); } } else for (let i = a; i <= b; i++) idx.push(i);
  if (idx.length) tx.do({ t: 'rc', sh: sh.id, k, idx, val });
}

/**
 * 修改样式。patch 为对象（值 null 表示移除该属性）或函数 (style, r, c, range) → 新样式对象。
 * 整列/整行选区写入列/行默认样式，并同步已存在的带样式单元格。
 */
export function styleRanges(tx, sh, ranges, patch) {
  const wb = tx.wb;
  const isFn = typeof patch === 'function';
  const memo = new Map();
  const apply = (sid, r, c, g) => {
    if (isFn) return wb.styleId(patch({ ...wb.styles[sid] }, r, c, g));
    let n = memo.get(sid);
    if (n === undefined) { const st = { ...wb.styles[sid], ...patch }; n = wb.styleId(st); memo.set(sid, n); }
    return n;
  };
  for (const g0 of ranges) {
    const wc = isWholeCols(g0), wr = isWholeRows(g0);
    if (wc && !isFn) {
      const idx = [], val = [];
      for (let c = g0.c1; c <= Math.min(g0.c2, MAX_COLS - 1); c++) { idx.push(c); val.push(apply(sh.colS.get(c) || 0) || null); }
      tx.do({ t: 'rc', sh: sh.id, k: 'colS', idx, val });
    } else if (wr && !isFn) {
      const idx = [], val = [];
      for (let r = g0.r1; r <= g0.r2; r++) { idx.push(r); val.push(apply(sh.rowS.get(r) || 0) || null); }
      tx.do({ t: 'rc', sh: sh.id, k: 'rowS', idx, val });
    }
    const g = (wc || wr) && !isFn ? clip(sh, g0) : g0;
    if (!g) continue;
    mapRange(tx, sh, g, (old, r, c) => {
      const own = slotStyle(old);
      if ((wc || wr) && !isFn) {
        // 整列/整行：只需改已有自身样式的单元格，以及被行样式（整列时）盖住的单元格
        if (!own && !(wc && sh.rowS.has(r))) return old;
      }
      const eff = own || sh.rowS.get(r) || sh.colS.get(c) || 0;
      const ns = apply(eff, r, c, g);
      if (ns === own) return old;
      return mkSlot(old, { s: ns || undefined });
    });
  }
}

/** 边框：kind = all|outer|inner|top|bottom|left|right|none；line 形如 "thin #000000" */
export function borderRanges(tx, sh, ranges, kind, line) {
  styleRanges(tx, sh, ranges.map((g) => clipBorder(sh, g)), (st, r, c, g) => {
    const bd = { ...(st.bd || {}) };
    const T = r === g.r1, B = r === g.r2, L = c === g.c1, R = c === g.c2;
    const set = (side, on) => { if (on) bd[side] = line; };
    switch (kind) {
      case 'none': delete bd.t; delete bd.b; delete bd.l; delete bd.r; break;
      case 'all': bd.t = bd.b = bd.l = bd.r = line; break;
      case 'outer': set('t', T); set('b', B); set('l', L); set('r', R); break;
      case 'inner': set('t', !T); set('b', !B); set('l', !L); set('r', !R); break;
      case 'top': set('t', T); break;
      case 'bottom': set('b', B); break;
      case 'left': set('l', L); break;
      case 'right': set('r', R); break;
      default: break;
    }
    st.bd = Object.keys(bd).length ? bd : undefined;
    return st;
  });
}
function clipBorder(sh, g) {
  // 边框逐格设置，整列/整行选区限制在已用范围附近以免生成海量单元格
  const e = sh.extent();
  return { r1: g.r1, c1: g.c1, r2: Math.min(g.r2, Math.max(e.rows + 50, g.r1)), c2: Math.min(g.c2, Math.max(e.cols + 10, g.c1)) };
}

export function insertAxis(tx, sh, k, at, n) {
  const e = sh.extent();
  if (k === 'row' ? e.rows + n > MAX_ROWS : e.cols + n > MAX_COLS) throw new UserError('err.noRoom');
  tx.do({ t: 'ins', sh: sh.id, k, at, n });
}
export function deleteAxis(tx, sh, k, at, n) { tx.do({ t: 'del', sh: sh.id, k, at, n }); }
export function resizeAxis(tx, sh, k, idx, size) { tx.do({ t: 'rc', sh: sh.id, k: k === 'row' ? 'rowH' : 'colW', idx, val: size }); }
export function hideAxis(tx, sh, k, a, b, hidden) {
  const idx = []; for (let i = a; i <= b; i++) idx.push(i);
  tx.do({ t: 'rc', sh: sh.id, k: k === 'row' ? 'hidR' : 'hidC', idx, val: hidden });
}
export function setMeta(tx, sh, k, v) { tx.do({ t: 'meta', sh: sh.id, k, v }); }
export function setNote(tx, sh, r, c, text) {
  const nw = mkSlot(sh.get(r, c), { n: text || undefined });
  block(tx, sh, r, c, 1, 1, [nw === undefined ? null : nw]);
}

// ---------------------------------------------------------------- 合并
export function mergeRange(tx, sh, g) {
  if (g.r1 === g.r2 && g.c1 === g.c2) return;
  if (isWholeCols(g) || isWholeRows(g)) throw new UserError('err.rangeTooLarge');
  const rest = sh.merges.filter((m) => !rangesIntersect(m, g));
  // 保留左上角第一个非空值，其余清空
  let keep;
  const cg = clip(sh, g);
  if (cg) {
    mapRange(tx, sh, cg, (old, r, c) => {
      if (old === undefined) return undefined;
      const has = slotFormula(old) !== undefined || slotRaw(old) !== null;
      if (r === g.r1 && c === g.c1) { if (has) keep = true; return old; }
      if (has && keep === undefined) { keep = old; }
      return typeof old === 'object' ? mkSlot(old, { v: undefined }) : undefined;
    });
    if (keep !== undefined && keep !== true) {
      const anchor = sh.get(g.r1, g.c1);
      const f = slotFormula(keep);
      const nw = mkSlot(anchor, f !== undefined ? { f } : { v: slotRaw(keep) });
      block(tx, sh, g.r1, g.c1, 1, 1, [nw]);
    }
  }
  setMeta(tx, sh, 'merges', [...rest, { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 }]);
}
export function unmergeRange(tx, sh, g) {
  const rest = sh.merges.filter((m) => !rangesIntersect(m, g));
  if (rest.length !== sh.merges.length) setMeta(tx, sh, 'merges', rest);
}

// ---------------------------------------------------------------- 粘贴
/**
 * 粘贴一个矩阵。clip = {h, w, slots(行优先), srcR, srcC, merges?}；
 * opts.mode = all|values|formats|formulas；opts.transpose；目标区域比源大且为整数倍时平铺。
 * 返回实际写入的区域。
 */
export function paste(tx, sh, target, clipData, opts = {}) {
  const mode = opts.mode || 'all';
  let { h, w } = clipData;
  const tr = !!opts.transpose;
  if (tr) [h, w] = [w, h];
  let th = target.r2 - target.r1 + 1, tw = target.c2 - target.c1 + 1;
  if (th < h || tw < w || th % h !== 0 || tw % w !== 0) { th = h; tw = w; }
  if (isWholeCols(target) && h < MAX_ROWS) th = h;
  if (isWholeRows(target) && w < MAX_COLS) tw = w;
  const r0 = target.r1, c0 = target.c1;
  if (r0 + th > MAX_ROWS || c0 + tw > MAX_COLS) throw new UserError('err.pasteOutOfBounds');
  if (th * tw > CELL_LIMIT) throw new UserError('err.rangeTooLarge');
  const g = { r1: r0, c1: c0, r2: r0 + th - 1, c2: c0 + tw - 1 };
  const wb = tx.wb;
  const src = clipData.slots, sw = clipData.w;
  mapRange(tx, sh, g, (old, r, c) => {
    const i = (r - r0) % h, j = (c - c0) % w;
    const si = tr ? j : i, sj = tr ? i : j;
    const s = src[si * sw + sj];
    const s0 = s === null ? undefined : s;
    if (mode === 'formats') return mkSlot(old, { s: slotStyle(s0) || undefined });
    if (mode === 'values') { const v = slotVal(s0); return mkSlot(old, { v: isErr(v) ? v.e : v ?? undefined }); }
    const f = slotFormula(s0);
    const patch = {};
    if (f !== undefined) {
      patch.f = clipData.srcR === undefined ? f : shiftFormula(f, r - (clipData.srcR + si), c - (clipData.srcC + sj));
    } else patch.v = slotRaw(s0) ?? undefined;
    if (mode === 'all') { patch.s = slotStyle(s0) || undefined; patch.n = typeof s0 === 'object' && s0 !== null ? s0.n : undefined; }
    return mkSlot(old, patch);
  });
  if (mode === 'all' && !tr) {
    const hit = sh.merges.filter((m) => rangesIntersect(m, g));
    if (hit.length || (clipData.merges && clipData.merges.length)) {
      const rest = sh.merges.filter((m) => !rangesIntersect(m, g));
      const add = [];
      for (let i = 0; i < th; i += h) for (let j = 0; j < tw; j += w) for (const m of clipData.merges || []) add.push({ r1: r0 + i + m.r1, c1: c0 + j + m.c1, r2: r0 + i + m.r2, c2: c0 + j + m.c2 });
      setMeta(tx, sh, 'merges', [...rest, ...add]);
    }
  }
  void wb;
  return g;
}

/** 剪切后的移动：目标得到源内容，引用被移动单元格的公式随之改写 */
export function moveRange(tx, srcSh, src, dstSh, r0, c0) {
  const wb = tx.wb;
  const h = src.r2 - src.r1 + 1, w = src.c2 - src.c1 + 1;
  if (h * w > CELL_LIMIT) throw new UserError('err.rangeTooLarge');
  if (r0 + h > MAX_ROWS || c0 + w > MAX_COLS) throw new UserError('err.pasteOutOfBounds');
  const dr = r0 - src.r1, dc = c0 - src.c1;
  const lower = srcSh.name.toLowerCase();
  const sameSheet = srcSh === dstSh;
  const d = new Array(h * w);
  let k = 0;
  for (let r = src.r1; r <= src.r2; r++) for (let c = src.c1; c <= src.c2; c++, k++) {
    const s = srcSh.get(r, c);
    const f = slotFormula(s);
    d[k] = s === undefined ? null : (f !== undefined && sameSheet ? mkSlot(s, { f: moveAdjust(f, true, lower, src, dr, dc), c: s.c }) : s);
  }
  const srcMerges = srcSh.merges.filter((m) => m.r1 >= src.r1 && m.r2 <= src.r2 && m.c1 >= src.c1 && m.c2 <= src.c2);
  block(tx, srcSh, src.r1, src.c1, h, w, new Array(h * w).fill(null));
  block(tx, dstSh, r0, c0, h, w, d);
  const dst = { r1: r0, c1: c0, r2: r0 + h - 1, c2: c0 + w - 1 };
  if (srcMerges.length || dstSh.merges.some((m) => rangesIntersect(m, dst))) {
    if (sameSheet) {
      const rest = srcSh.merges.filter((m) => !srcMerges.includes(m) && !rangesIntersect(m, dst));
      setMeta(tx, srcSh, 'merges', [...rest, ...srcMerges.map((m) => ({ r1: m.r1 + dr, c1: m.c1 + dc, r2: m.r2 + dr, c2: m.c2 + dc }))]);
    } else {
      setMeta(tx, srcSh, 'merges', srcSh.merges.filter((m) => !srcMerges.includes(m)));
      setMeta(tx, dstSh, 'merges', [...dstSh.merges.filter((m) => !rangesIntersect(m, dst)), ...srcMerges.map((m) => ({ r1: m.r1 + dr, c1: m.c1 + dc, r2: m.r2 + dr, c2: m.c2 + dc }))]);
    }
  }
  // 其它公式中指向被移动区域的引用跟随（仅同表移动时）
  if (sameSheet) {
    const todo = [];
    wb.eachFormula((s2, r, c, s) => {
      if (s2 === dstSh && r >= dst.r1 && r <= dst.r2 && c >= dst.c1 && c <= dst.c2) return;
      const nf = moveAdjust(s.f, s2 === srcSh, lower, src, dr, dc);
      if (nf !== s.f) todo.push([s2, r, c, mkSlot(s, { f: nf, c: s.c })]);
    });
    for (const [s2, r, c, nw] of todo) block(tx, s2, r, c, 1, 1, [nw]);
  }
  return dst;
}

// ---------------------------------------------------------------- 填充
/** 把 src 区域沿一个方向填充到 dst（dst 必须包含 src 并只在一个方向上延伸） */
export function fillRange(tx, sh, src, dst) {
  const wb = tx.wb;
  const vertical = dst.c1 === src.c1 && dst.c2 === src.c2;
  const g = vertical
    ? (dst.r2 > src.r2 ? { r1: src.r2 + 1, c1: src.c1, r2: dst.r2, c2: src.c2 } : { r1: dst.r1, c1: src.c1, r2: src.r1 - 1, c2: src.c2 })
    : (dst.c2 > src.c2 ? { r1: src.r1, c1: src.c2 + 1, r2: src.r2, c2: dst.c2 } : { r1: src.r1, c1: dst.c1, r2: src.r2, c2: src.c1 - 1 });
  if (g.r2 < g.r1 || g.c2 < g.c1) return;
  checkSize(g);
  const n = vertical ? src.r2 - src.r1 + 1 : src.c2 - src.c1 + 1;
  const lanes = vertical ? src.c2 - src.c1 + 1 : src.r2 - src.r1 + 1;
  const fillers = [], srcSlots = [];
  for (let l = 0; l < lanes; l++) {
    const slots = [];
    for (let i = 0; i < n; i++) slots.push(vertical ? sh.get(src.r1 + i, src.c1 + l) : sh.get(src.r1 + l, src.c1 + i));
    srcSlots.push(slots);
    const vals = slots.map((s) => (slotFormula(s) !== undefined ? undefined : slotRaw(s)));
    const sid = vertical ? sh.styleAt(src.r1, src.c1 + l) : sh.styleAt(src.r1 + l, src.c1);
    fillers.push(makeFiller(vals, isDateFormat((wb.styles[sid] || {}).nf)));
  }
  mapRange(tx, sh, g, (old, r, c) => {
    const l = vertical ? c - src.c1 : r - src.r1;
    const k = vertical ? r - src.r1 : c - src.c1;
    const res = fillers[l](k);
    const idx = ((k % n) + n) % n;
    const s = srcSlots[l][idx];
    const style = slotStyle(s) || undefined;
    if (res.copy !== undefined) {
      const f = slotFormula(s);
      if (f !== undefined) return mkSlot(undefined, { f: shiftFormula(f, vertical ? k - idx : 0, vertical ? 0 : k - idx), s: style });
      return mkSlot(undefined, { v: slotRaw(s) ?? undefined, s: style });
    }
    return mkSlot(undefined, { v: res.v, s: style });
  });
}

// ---------------------------------------------------------------- 排序
const typeRank = (v) => (v === null ? 9 : typeof v === 'number' ? 1 : typeof v === 'string' ? 2 : typeof v === 'boolean' ? 3 : 4);
export function compareCells(a, b) {
  const ra = typeRank(a), rb = typeRank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 1) return a - b;
  if (ra === 2) return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);
  if (ra === 3) return a === b ? 0 : a ? 1 : -1;
  return 0;
}
/** 多关键字排序。keys = [{col, desc}]；空白始终排最后；稳定排序 */
export function sortRange(tx, sh, g0, keys, header) {
  const g = clip(sh, g0);
  if (!g) return;
  const r1 = g.r1 + (header ? 1 : 0);
  if (r1 >= g.r2) return;
  if (sh.merges.some((m) => rangesIntersect(m, { ...g, r1 }))) throw new UserError('err.sortMerged');
  const n = g.r2 - r1 + 1, w = g.c2 - g.c1 + 1;
  if (n * w > CELL_LIMIT) throw new UserError('err.rangeTooLarge');
  const kv = keys.map((k) => { const col = new Array(n); for (let i = 0; i < n; i++) col[i] = sh.valueAt(r1 + i, k.col); return col; });
  const order = Array.from({ length: n }, (_, i) => i);
  order.sort((a, b) => {
    for (let k = 0; k < keys.length; k++) {
      const x = kv[k][a], y = kv[k][b];
      if (x === null || y === null) { if (x === y) continue; return x === null ? 1 : -1; }
      const c = compareCells(x, y);
      if (c) return keys[k].desc ? -c : c;
    }
    return a - b;
  });
  const d = new Array(n * w);
  for (let i = 0; i < n; i++) {
    const from = r1 + order[i], to = r1 + i;
    for (let j = 0; j < w; j++) {
      const s = sh.get(from, g.c1 + j);
      const f = slotFormula(s);
      d[i * w + j] = s === undefined ? null : (f !== undefined && from !== to ? mkSlot(s, { f: shiftFormula(f, to - from, 0), c: s.c }) : s);
    }
  }
  block(tx, sh, r1, g.c1, n, w, d);
}

// ---------------------------------------------------------------- 工作表
export function uniqueSheetName(wb, base) {
  if (!wb.sheetByName(base)) return base;
  const m = /^(.*?)(\d+)$/.exec(base);
  const stem = m ? m[1] : base + ' ';
  for (let i = m ? Number(m[2]) + 1 : 2; ; i++) if (!wb.sheetByName(stem + i)) return stem + i;
}
/** 校验工作表名；非法时抛 UserError */
export function checkSheetName(wb, name, self) {
  if (!name || name.length > 31 || /[\\/?*[\]:]/.test(name) || /^'|'$/.test(name)) throw new UserError('err.sheetName');
  const ex = wb.sheetByName(name);
  if (ex && ex !== self) throw new UserError('err.sheetNameDup');
}
export function addSheet(tx, name, at) {
  const wb = tx.wb;
  const id = wb.nextId;
  tx.do({ t: 'addSheet', at: at === undefined ? wb.sheets.length : at, data: { id, name: uniqueSheetName(wb, name) } });
  return wb.sheetById(id);
}
export function duplicateSheet(tx, sh, name) {
  const wb = tx.wb;
  const data = sh.toJSON();
  data.id = wb.nextId; data.name = uniqueSheetName(wb, name);
  data.charts = (data.charts || []).map((c, i) => ({ ...c, id: 'c' + Date.now().toString(36) + i }));
  tx.do({ t: 'addSheet', at: wb.sheets.indexOf(sh) + 1, data });
  return wb.sheetById(data.id);
}
export function deleteSheet(tx, sh) { if (tx.wb.sheets.length < 2) throw new UserError('err.lastSheet'); tx.do({ t: 'delSheet', id: sh.id }); }
export function renameSheet(tx, sh, name) { checkSheetName(tx.wb, name, sh); if (name !== sh.name) tx.do({ t: 'meta', sh: sh.id, k: 'name', v: name }); }
export function setNames(tx, list) { tx.do({ t: 'names', v: list }); }
export { clone };

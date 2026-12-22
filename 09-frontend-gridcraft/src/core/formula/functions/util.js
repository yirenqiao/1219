// 函数实现的公共工具：聚合遍历（区域内忽略文本/布尔，直接参数则强制转换）、条件匹配、网格访问
import { E, isErr, Arr, RangeRef, toNum, compare, wildcardRe } from '../../values.js';
import { parseNumeric } from '../../parseinput.js';

/** SUM 语义遍历数字；遇到错误返回该错误 */
export function eachNum(args, ctx, cb) {
  for (const a of args) {
    if (a instanceof RangeRef) {
      let err;
      ctx.each(a, (v) => { if (typeof v === 'number') cb(v); else if (err === undefined && isErr(v)) err = v; });
      if (err) return err;
    } else if (a instanceof Arr) {
      for (const row of a.d) for (const v of row) { if (typeof v === 'number') cb(v); else if (isErr(v)) return v; }
    } else if (a !== null && a !== undefined) {
      const n = toNum(a);
      if (isErr(n)) return n;
      cb(n);
    }
  }
  return undefined;
}

export function nums(args, ctx) {
  const out = [];
  const err = eachNum(args, ctx, (v) => out.push(v));
  return err || out;
}

/** 遍历所有非空值（含文本、布尔、错误） */
export function eachVal(args, ctx, cb) {
  for (const a of args) {
    if (a instanceof RangeRef) ctx.each(a, cb);
    else if (a instanceof Arr) { for (const row of a.d) for (const v of row) if (v !== null) cb(v); }
    else if (a !== null && a !== undefined) cb(a);
  }
}

/** 统一的二维访问器：区域（裁剪到已用范围）或数组或标量 */
export function grid(a, ctx) {
  if (a instanceof RangeRef) {
    const sh = a.s;
    const used = Math.max(sh.rows.length, sh.spR || 0), usedC = Math.max(sh.maxC + 1, sh.spC || 0);
    return {
      rows: a.r2 - a.r1 + 1, cols: a.c2 - a.c1 + 1,
      usedRows: Math.max(0, Math.min(a.r2 + 1, used) - a.r1), usedCols: Math.max(0, Math.min(a.c2 + 1, usedC) - a.c1),
      get: (i, j) => ctx.cell(sh, a.r1 + i, a.c1 + j), ref: a,
    };
  }
  if (a instanceof Arr) return { rows: a.rows, cols: a.cols, usedRows: a.rows, usedCols: a.cols, get: (i, j) => a.d[i][j] };
  return { rows: 1, cols: 1, usedRows: 1, usedCols: 1, get: () => (a === undefined ? null : a) };
}

/** 把条件（如 ">=10"、"a*"、5）编译为谓词 */
export function criteria(crit) {
  if (crit === null || crit === undefined) return (v) => v === 0;
  if (typeof crit !== 'string') return (v) => v !== null && typeof v === typeof crit && compare(v, crit) === 0;
  const m = /^(<=|>=|<>|<|>|=)?(.*)$/s.exec(crit);
  const op = m[1] || '=', rhs = m[2];
  if (rhs === '') {
    if (op === '=') return (v) => v === null || v === '';
    if (op === '<>') return (v) => v !== null && v !== '';
  }
  const n = parseNumeric(rhs);
  const up = rhs.toUpperCase();
  const bool = up === 'TRUE' ? true : up === 'FALSE' ? false : null;
  if (n !== null) {
    switch (op) {
      case '=': return (v) => (typeof v === 'number' && compare(v, n) === 0) || (typeof v === 'string' && parseNumeric(v) === n);
      case '<>': return (v) => !((typeof v === 'number' && compare(v, n) === 0) || (typeof v === 'string' && parseNumeric(v) === n));
      case '<': return (v) => typeof v === 'number' && v < n;
      case '>': return (v) => typeof v === 'number' && v > n;
      case '<=': return (v) => typeof v === 'number' && v <= n;
      default: return (v) => typeof v === 'number' && v >= n;
    }
  }
  if (bool !== null) return op === '<>' ? (v) => v !== bool : (v) => v === bool;
  if (op === '=' || op === '<>') {
    const re = wildcardRe(rhs);
    const t = (v) => typeof v === 'string' && re.test(v);
    return op === '=' ? t : (v) => !t(v);
  }
  const lo = rhs.toLowerCase();
  return (v) => {
    if (typeof v !== 'string') return false;
    const c = v.toLowerCase() < lo ? -1 : v.toLowerCase() > lo ? 1 : 0;
    return op === '<' ? c < 0 : op === '>' ? c > 0 : op === '<=' ? c <= 0 : c >= 0;
  };
}

/**
 * 多条件匹配：pairs = [[区域, 条件], ...]，对每个全部满足的位置调用 cb(i, j)。
 * 返回 {err} 或 {extra}（extra = 已用范围之外、全为空且匹配的单元格数，供 COUNTIFS 使用）
 */
export function matchAll(pairs, ctx, cb) {
  const gs = [], preds = [];
  for (const [rg, crit] of pairs) {
    if (isErr(rg)) return { err: rg };
    const c = ctx.scalar(crit);
    if (isErr(c)) return { err: c };
    gs.push(grid(rg, ctx)); preds.push(criteria(c));
  }
  const g0 = gs[0];
  for (const g of gs) if (g.rows !== g0.rows || g.cols !== g0.cols) return { err: E.VALUE };
  const emptyOk = preds.every((p) => p(null));
  const check = (i, j, from) => { for (let k = from; k < gs.length; k++) if (!preds[k](gs[k].get(i, j))) return false; return true; };
  if (!preds[0](null) && g0.ref) {
    // 稀疏路径：首个条件不匹配空单元格 → 只需遍历非空单元格
    const a = g0.ref;
    ctx.each(a, (v, r, c) => { if (preds[0](v) && check(r - a.r1, c - a.c1, 1)) cb(r - a.r1, c - a.c1); });
    return { extra: 0 };
  }
  let ur = 0, uc = 0;
  for (const g of gs) { ur = Math.max(ur, g.usedRows); uc = Math.max(uc, g.usedCols); }
  ur = Math.min(ur, g0.rows); uc = Math.min(uc, g0.cols);
  for (let i = 0; i < ur; i++) for (let j = 0; j < uc; j++) if (check(i, j, 0)) cb(i, j);
  return { extra: emptyOk ? g0.rows * g0.cols - ur * uc : 0 };
}

/** 标量数值函数包装：参数转数字、结果检查有限性 */
export const numFn = (f) => (a) => {
  const xs = new Array(a.length);
  for (let i = 0; i < a.length; i++) { const n = toNum(a[i]); if (isErr(n)) return n; xs[i] = n; }
  const r = f(...xs);
  return typeof r === 'number' && !Number.isFinite(r) ? E.NUM : r;
};

/** 消除除法等产生的浮点尾差 */
export const clean = (x) => (Number.isFinite(x) ? Number(x.toPrecision(15)) : x);

/** 把参数展开为一维值列表（数组/区域按行优先），用于 TEXTJOIN、CONCAT 等 */
export function flat(args, ctx, dense = false) {
  const out = [];
  for (let a of args) {
    if (a instanceof RangeRef) a = ctx.deref(a);
    if (a instanceof Arr) { for (const row of a.d) for (const v of row) if (dense || v !== null) out.push(v); }
    else out.push(a === undefined ? null : a);
  }
  return out;
}

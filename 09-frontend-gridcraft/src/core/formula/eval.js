// 公式求值器：对 AST 求值；提供函数注册表、数组广播、区域读取等公共设施
import { E, isErr, Arr, RangeRef, toNum, toStr, compare, snap } from '../values.js';
import { parseFormula } from './parser.js';

export const FUNCS = new Map();
/** 数组结果的单元格上限，防止恶意公式耗尽内存 */
export const ARRAY_LIMIT = 2000000;

/**
 * 注册函数。opts: s=标量函数（参数为数组时逐元素广播）; lazy=惰性求值（收到 AST）;
 * vol=易失; min/max=参数个数范围; cat=分类; sig=参数提示
 */
export function def(name, fn, opts = {}) { FUNCS.set(name, { name, fn, ...opts }); }

/** 求值上下文基类：直接读取单元格缓存值（主线程临时求值用）；引擎会覆盖 slotValue 以支持按需计算 */
export class EvalContext {
  constructor(wb, locale = 'en') {
    this.wb = wb; this.locale = locale; this.sheet = null; this.r = 0; this.c = 0; this.depth = 0; this.now = null;
  }
  slotValue(slot) {
    if (typeof slot === 'object' && slot !== null) return slot.f !== undefined ? (slot.c ?? null) : (slot.v ?? null);
    return slot ?? null;
  }
  cell(sheet, r, c) {
    const row = sheet.rows[r];
    const slot = row && row[c];
    if (slot !== undefined && slot !== null) {
      const v = this.slotValue(slot, sheet, r, c);
      if (v !== null || (typeof slot === 'object' && slot.f !== undefined)) return v;
    }
    if (sheet.spill.size) { const e = sheet.spill.get(r * 16384 + c); if (e) return e.v; }
    return null;
  }
  /** 遍历区域内的非空单元格（稀疏，整列引用也很快） */
  each(ref, cb) {
    const sh = ref.s, rows = sh.rows;
    const rEnd = Math.min(ref.r2, rows.length - 1);
    for (let r = ref.r1; r <= rEnd; r++) {
      const row = rows[r];
      if (!row) continue;
      const cEnd = Math.min(ref.c2, row.length - 1);
      for (let c = ref.c1; c <= cEnd; c++) {
        const slot = row[c];
        if (slot === undefined || slot === null) continue;
        const v = this.slotValue(slot, sh, r, c);
        if (v !== null) cb(v, r, c);
      }
    }
    if (sh.spill.size) {
      for (const [k, e] of sh.spill) {
        const r = Math.floor(k / 16384), c = k % 16384;
        if (r >= ref.r1 && r <= ref.r2 && c >= ref.c1 && c <= ref.c2 && e.v !== null) cb(e.v, r, c);
      }
    }
  }
  /** 区域 → 数组（裁剪到已用范围，避免整列引用生成百万行数组） */
  arr(ref) {
    const sh = ref.s;
    const maxR = Math.max(sh.rows.length, sh.spR || 0) - 1, maxC = Math.max(sh.maxC + 1, sh.spC || 0) - 1;
    const r2 = Math.max(ref.r1, Math.min(ref.r2, maxR)), c2 = Math.max(ref.c1, Math.min(ref.c2, maxC));
    const h = r2 - ref.r1 + 1, w = c2 - ref.c1 + 1;
    if (h * w > ARRAY_LIMIT) return E.NUM;
    return Arr.make(h, w, (i, j) => this.cell(sh, ref.r1 + i, ref.c1 + j));
  }
  /** 解引用：单格引用 → 值；多格引用 → 数组 */
  deref(v) {
    if (v instanceof RangeRef) return v.single ? this.cell(v.s, v.r1, v.c1) : this.arr(v);
    return v;
  }
  /** 取标量：数组取左上角 */
  scalar(v) {
    v = this.deref(v);
    if (v instanceof Arr) return v.rows && v.cols ? v.d[0][0] : E.VALUE;
    return v === undefined ? null : v;
  }
}

function pick(a, i, j) {
  if (!(a instanceof Arr)) return a;
  const r = a.rows === 1 ? 0 : i, c = a.cols === 1 ? 0 : j;
  if (r >= a.rows || c >= a.cols) return E.NA;
  return a.d[r][c];
}

/** 对（已解引用的）参数做数组广播；没有数组参数时直接调用 */
export function broadcast(args, fn) {
  let rows = 1, cols = 1, any = false;
  for (const a of args) if (a instanceof Arr) { any = true; if (a.rows > rows) rows = a.rows; if (a.cols > cols) cols = a.cols; }
  if (!any) return fn(args);
  if (rows * cols > ARRAY_LIMIT) return E.NUM;
  return Arr.make(rows, cols, (i, j) => fn(args.map((a) => pick(a, i, j))));
}

export function binop(op, a, b) {
  if (isErr(a)) return a;
  if (isErr(b)) return b;
  switch (op) {
    case '&': return toStr(a) + toStr(b);
    case '=': return compare(a, b) === 0;
    case '<>': return compare(a, b) !== 0;
    case '<': return compare(a, b) < 0;
    case '>': return compare(a, b) > 0;
    case '<=': return compare(a, b) <= 0;
    case '>=': return compare(a, b) >= 0;
    default: break;
  }
  const x = toNum(a); if (isErr(x)) return x;
  const y = toNum(b); if (isErr(y)) return y;
  let r;
  switch (op) {
    case '+': r = snap(x + y, x, y); break;
    case '-': r = snap(x - y, x, y); break;
    case '*': r = x * y; break;
    case '/': if (y === 0) return E.DIV0; r = x / y; break;
    case '^':
      if (x === 0 && y === 0) return E.NUM;
      if (x === 0 && y < 0) return E.DIV0;
      r = Math.pow(x, y);
      if (Number.isNaN(r)) return E.NUM;
      break;
    default: return E.VALUE;
  }
  return Number.isFinite(r) ? r : E.NUM;
}

const neg = (v) => { if (isErr(v)) return v; const n = toNum(v); return isErr(n) ? n : -n; };
const pos = (v) => v;
const pct = (v) => { if (isErr(v)) return v; const n = toNum(v); return isErr(n) ? n : n / 100; };

/** 解析命名区域的定义并缓存 AST */
function nameAst(nm) {
  if (nm._ast === undefined) {
    try { nm._ast = parseFormula(nm.ref); } catch { nm._ast = null; }
  }
  return nm._ast;
}

export function evalAst(n, ctx) {
  switch (n.t) {
    case 'num': case 'str': case 'bool': case 'err': return n.v;
    case 'empty': return null;
    case 'ref': {
      const sh = n.sheet !== undefined ? ctx.wb.sheetByName(n.sheet) : ctx.sheet;
      if (!sh) return E.REF;
      return new RangeRef(sh, n.r1, n.c1, n.r2, n.c2);
    }
    case 'bin': {
      const a = ctx.deref(evalAst(n.l, ctx)), b = ctx.deref(evalAst(n.r, ctx));
      if (a instanceof Arr || b instanceof Arr) return broadcast([a, b], (x) => binop(n.op, x[0], x[1]));
      return binop(n.op, a, b);
    }
    case 'un': case 'pos': case 'pct': {
      const f = n.t === 'un' ? neg : n.t === 'pos' ? pos : pct;
      const a = ctx.deref(evalAst(n.x, ctx));
      return a instanceof Arr ? broadcast([a], (x) => f(x[0])) : f(a);
    }
    case 'call': {
      const d = FUNCS.get(n.name);
      if (!d) return E.NAME;
      const na = n.args.length;
      if ((d.min !== undefined && na < d.min) || (d.max !== undefined && na > d.max)) return E.NA;
      if (d.lazy) return d.fn(n.args, ctx);
      const args = new Array(na);
      for (let i = 0; i < na; i++) args[i] = evalAst(n.args[i], ctx);
      if (d.s) {
        for (let i = 0; i < na; i++) args[i] = ctx.deref(args[i]);
        return broadcast(args, (x) => d.fn(x, ctx));
      }
      return d.fn(args, ctx);
    }
    case 'name': {
      const nm = ctx.wb.names.get(n.v.toLowerCase());
      if (!nm) return E.NAME;
      const ast = nameAst(nm);
      if (!ast) return E.NAME;
      if (ctx.depth > 32) return E.CIRC;
      ctx.depth++;
      const save = ctx.sheet;
      try {
        // 命名区域中未带表名的引用按定义所在的第一个工作表解析
        if (ast.t === 'ref' && ast.sheet === undefined) ctx.sheet = ctx.wb.sheets[0];
        return evalAst(ast, ctx);
      } finally { ctx.depth--; ctx.sheet = save; }
    }
    case 'arr': return new Arr(n.v);
    default: return E.VALUE;
  }
}

/** 公式最终结果规范化：引用 → 值/数组；1×1 数组 → 标量；空 → 0 */
export function finalize(v, ctx) {
  v = ctx.deref(v);
  if (v instanceof Arr) {
    if (v.rows === 0 || v.cols === 0) return E.VALUE;
    if (v.rows === 1 && v.cols === 1) v = v.d[0][0];
    else return v;
  }
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number' && !Number.isFinite(v)) return E.NUM;
  if (v instanceof RangeRef) return E.VALUE;
  return v;
}

/** 在给定上下文中一次性计算公式文本（不建依赖图）；任何异常都转为错误值 */
export function evalFormulaText(text, ctx) {
  try { return finalize(evalAst(parseFormula(text), ctx), ctx); } catch (err) {
    if (err && err.need) throw err;
    return err && err.key ? E.SYNTAX : E.VALUE;
  }
}

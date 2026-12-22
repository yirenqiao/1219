// 公式值类型：错误值、数组、区域引用，以及与 Excel 兼容的类型强制转换与比较
import { generalText } from './numfmt.js';
import { parseNumeric } from './parseinput.js';

const mk = (e) => Object.freeze({ e });
/** 错误值单例 */
export const E = {
  DIV0: mk('#DIV/0!'), VALUE: mk('#VALUE!'), REF: mk('#REF!'), NAME: mk('#NAME?'), NA: mk('#N/A'),
  NUM: mk('#NUM!'), NULL: mk('#NULL!'), CIRC: mk('#CIRC!'), SPILL: mk('#SPILL!'), SYNTAX: mk('#ERROR!'),
};
export const ERR_BY_CODE = Object.fromEntries(Object.values(E).map((x) => [x.e, x]));
export const isErr = (v) => v !== null && typeof v === 'object' && v.e !== undefined;

/** 二维数组值（公式的数组结果，可溢出） */
export class Arr {
  constructor(d) { this.d = d; this.rows = d.length; this.cols = d.length ? d[0].length : 0; }
  static make(rows, cols, fn) {
    const d = new Array(rows);
    for (let i = 0; i < rows; i++) { const row = new Array(cols); for (let j = 0; j < cols; j++) row[j] = fn(i, j); d[i] = row; }
    return new Arr(d);
  }
}

/** 区域引用（惰性读取单元格） */
export class RangeRef {
  constructor(s, r1, c1, r2, c2) { this.s = s; this.r1 = r1; this.c1 = c1; this.r2 = r2; this.c2 = c2; }
  get single() { return this.r1 === this.r2 && this.c1 === this.c2; }
}

export function toNum(v) {
  if (typeof v === 'number') return v;
  if (v === null || v === undefined) return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const n = parseNumeric(v);
    return n === null ? E.VALUE : n;
  }
  if (isErr(v)) return v;
  return E.VALUE;
}

export function toStr(v) {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return generalText(v);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (isErr(v)) return v;
  return E.VALUE;
}

export function toBool(v) {
  if (typeof v === 'boolean') return v;
  if (v === null || v === undefined) return false;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const u = v.toUpperCase();
    if (u === 'TRUE') return true;
    if (u === 'FALSE') return false;
    return E.VALUE;
  }
  if (isErr(v)) return v;
  return E.VALUE;
}

const rank = (v) => typeof v === 'number' ? 1 : typeof v === 'string' ? 2 : typeof v === 'boolean' ? 3 : 0;
/** 15 位有效数字意义上的相等，屏蔽浮点尾差 */
export function numEq(a, b) {
  if (a === b) return true;
  const d = Math.abs(a - b);
  return d <= Math.max(Math.abs(a), Math.abs(b)) * 1e-15;
}

/** Excel 比较语义：数字 < 文本 < 布尔；空单元格按对方类型取默认值；文本不区分大小写 */
export function compare(a, b) {
  if (a === null || a === undefined) a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0;
  if (b === null || b === undefined) b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0;
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (ra === 1) return numEq(a, b) ? 0 : (a < b ? -1 : 1);
  if (ra === 2) { const x = a.toLowerCase(), y = b.toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; }
  return a === b ? 0 : (a ? 1 : -1);
}

/** 加减结果的零点吸附：相对量级小于 1e-15 的残差视为 0（0.1+0.2-0.3 = 0） */
export function snap(res, a, b) {
  if (res !== 0 && Math.abs(res) < Math.max(Math.abs(a), Math.abs(b)) * 1e-15) return 0;
  return res;
}

/** 把通配符条件（* ? ~）编译为正则 */
export function wildcardRe(pat, whole = true) {
  let re = '';
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === '~' && i + 1 < pat.length) { re += pat[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
    else if (ch === '*') re += '.*';
    else if (ch === '?') re += '.';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(whole ? '^' + re + '$' : re, 'is');
}

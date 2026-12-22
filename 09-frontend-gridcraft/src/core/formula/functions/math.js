// 数学与三角函数
import { def } from '../eval.js';
import { E, isErr, Arr, RangeRef, toNum } from '../../values.js';
import { roundTo } from '../../numfmt.js';
import { eachNum, nums, numFn, clean, matchAll, grid, eachVal } from './util.js';

const M = { cat: 'math' };
const S = { cat: 'math', s: 1 };

def('SUM', (a, ctx) => { let s = 0, c = 0; const err = eachNum(a, ctx, (v) => { const y = v - c, t = s + y; c = (t - s) - y; s = t; }); return err || clean(s); }, { ...M, min: 1, sig: 'number1, [number2], …' });
def('PRODUCT', (a, ctx) => { let p = 1, n = 0; const err = eachNum(a, ctx, (v) => { p *= v; n++; }); return err || (n ? p : 0); }, { ...M, min: 1, sig: 'number1, [number2], …' });
def('SUMSQ', (a, ctx) => { let s = 0; const err = eachNum(a, ctx, (v) => { s += v * v; }); return err || s; }, { ...M, min: 1, sig: 'number1, [number2], …' });
def('SUMPRODUCT', (a, ctx) => {
  const gs = a.map((x) => grid(ctx.deref(x), ctx));
  for (const g of gs) if (g.rows !== gs[0].rows || g.cols !== gs[0].cols) return E.VALUE;
  let s = 0;
  for (let i = 0; i < gs[0].rows; i++) for (let j = 0; j < gs[0].cols; j++) {
    let p = 1;
    for (const g of gs) { const v = g.get(i, j); if (isErr(v)) return v; p *= typeof v === 'number' ? v : 0; }
    s += p;
  }
  return clean(s);
}, { ...M, min: 1, sig: 'array1, [array2], …' });

function sumIfs(sumRange, pairs, ctx, mode) {
  let s = 0, n = 0, mx = -Infinity, mn = Infinity, err;
  const first = pairs[0][0];
  let g;
  if (sumRange instanceof RangeRef && first instanceof RangeRef) {
    // 与 Excel 一致：求和区域以其左上角为锚点，按条件区域的形状取数
    g = { get: (i, j) => ctx.cell(sumRange.s, sumRange.r1 + i, sumRange.c1 + j) };
  } else g = grid(ctx.deref(sumRange), ctx);
  const res = matchAll(pairs, ctx, (i, j) => {
    const v = g.get(i, j);
    if (typeof v === 'number') { s += v; n++; if (v > mx) mx = v; if (v < mn) mn = v; } else if (isErr(v) && !err) err = v;
  });
  if (res.err) return res.err;
  if (err) return err;
  if (mode === 'sum') return clean(s);
  if (mode === 'avg') return n ? clean(s / n) : E.DIV0;
  if (mode === 'max') return n ? mx : 0;
  return n ? mn : 0;
}
const pairsOf = (a, from) => { const p = []; for (let i = from; i + 1 < a.length; i += 2) p.push([a[i], a[i + 1]]); return p; };
def('SUMIF', (a, ctx) => sumIfs(a[2] === undefined || a[2] === null ? a[0] : a[2], [[a[0], a[1]]], ctx, 'sum'), { ...M, min: 2, max: 3, sig: 'range, criteria, [sum_range]' });
def('SUMIFS', (a, ctx) => (a.length % 2 === 1 ? sumIfs(a[0], pairsOf(a, 1), ctx, 'sum') : E.NA), { ...M, min: 3, sig: 'sum_range, criteria_range1, criteria1, …' });
def('AVERAGEIF', (a, ctx) => sumIfs(a[2] === undefined || a[2] === null ? a[0] : a[2], [[a[0], a[1]]], ctx, 'avg'), { cat: 'stat', min: 2, max: 3, sig: 'range, criteria, [average_range]' });
def('AVERAGEIFS', (a, ctx) => (a.length % 2 === 1 ? sumIfs(a[0], pairsOf(a, 1), ctx, 'avg') : E.NA), { cat: 'stat', min: 3, sig: 'average_range, criteria_range1, criteria1, …' });
def('MAXIFS', (a, ctx) => (a.length % 2 === 1 ? sumIfs(a[0], pairsOf(a, 1), ctx, 'max') : E.NA), { cat: 'stat', min: 3, sig: 'max_range, criteria_range1, criteria1, …' });
def('MINIFS', (a, ctx) => (a.length % 2 === 1 ? sumIfs(a[0], pairsOf(a, 1), ctx, 'min') : E.NA), { cat: 'stat', min: 3, sig: 'min_range, criteria_range1, criteria1, …' });
def('COUNTIF', (a, ctx) => { let n = 0; const r = matchAll([[a[0], a[1]]], ctx, () => { n++; }); return r.err || n + r.extra; }, { cat: 'stat', min: 2, max: 2, sig: 'range, criteria' });
def('COUNTIFS', (a, ctx) => { if (a.length % 2) return E.NA; let n = 0; const r = matchAll(pairsOf(a, 0), ctx, () => { n++; }); return r.err || n + r.extra; }, { cat: 'stat', min: 2, sig: 'criteria_range1, criteria1, …' });

def('ABS', numFn(Math.abs), { ...S, min: 1, max: 1, sig: 'number' });
def('SIGN', numFn(Math.sign), { ...S, min: 1, max: 1, sig: 'number' });
def('SQRT', numFn((x) => (x < 0 ? E.NUM : Math.sqrt(x))), { ...S, min: 1, max: 1, sig: 'number' });
def('POWER', numFn((x, y) => { if (x === 0 && y === 0) return E.NUM; if (x === 0 && y < 0) return E.DIV0; const r = Math.pow(x, y); return Number.isNaN(r) ? E.NUM : r; }), { ...S, min: 2, max: 2, sig: 'number, power' });
def('EXP', numFn(Math.exp), { ...S, min: 1, max: 1, sig: 'number' });
def('LN', numFn((x) => (x <= 0 ? E.NUM : Math.log(x))), { ...S, min: 1, max: 1, sig: 'number' });
def('LOG10', numFn((x) => (x <= 0 ? E.NUM : clean(Math.log10(x)))), { ...S, min: 1, max: 1, sig: 'number' });
def('LOG', numFn((x, b = 10) => { if (x <= 0 || b <= 0) return E.NUM; if (b === 1) return E.DIV0; return clean(Math.log(x) / Math.log(b)); }), { ...S, min: 1, max: 2, sig: 'number, [base]' });
def('MOD', numFn((n, d) => (d === 0 ? E.DIV0 : clean(n - d * Math.floor(n / d)))), { ...S, min: 2, max: 2, sig: 'number, divisor' });
def('QUOTIENT', numFn((n, d) => (d === 0 ? E.DIV0 : Math.trunc(n / d))), { ...S, min: 2, max: 2, sig: 'numerator, denominator' });
def('INT', numFn(Math.floor), { ...S, min: 1, max: 1, sig: 'number' });

const shift = (x, d) => { const s = String(x); return s.includes('e') ? x * Math.pow(10, d) : Number(s + 'e' + d); };
function roundDir(x, d, up) {
  d = Math.trunc(d);
  const a = clean(Math.abs(x));
  const s = shift(a, d);
  const r = shift(up ? Math.ceil(s) : Math.floor(s), -d);
  return x < 0 ? -r : r;
}
def('ROUND', numFn((x, d = 0) => roundTo(clean(x), Math.trunc(d))), { ...S, min: 1, max: 2, sig: 'number, [num_digits]' });
def('ROUNDUP', numFn((x, d = 0) => roundDir(x, d, true)), { ...S, min: 1, max: 2, sig: 'number, [num_digits]' });
def('ROUNDDOWN', numFn((x, d = 0) => roundDir(x, d, false)), { ...S, min: 1, max: 2, sig: 'number, [num_digits]' });
def('TRUNC', numFn((x, d = 0) => roundDir(x, d, false)), { ...S, min: 1, max: 2, sig: 'number, [num_digits]' });
def('MROUND', numFn((x, m) => { if (m === 0) return 0; if (x * m < 0) return E.NUM; return clean(Math.round(clean(x / m)) * m); }), { ...S, min: 2, max: 2, sig: 'number, multiple' });
def('CEILING', numFn((x, s = 1) => { if (s === 0) return 0; if (x > 0 && s < 0) return E.NUM; return clean(Math.ceil(clean(x / s)) * s); }), { ...S, min: 1, max: 2, sig: 'number, [significance]' });
def('FLOOR', numFn((x, s = 1) => { if (s === 0) return x === 0 ? 0 : E.DIV0; if (x > 0 && s < 0) return E.NUM; return clean(Math.floor(clean(x / s)) * s); }), { ...S, min: 1, max: 2, sig: 'number, [significance]' });
def('CEILING.MATH', numFn((x, s = 1, mode = 0) => { s = Math.abs(s); if (s === 0) return 0; const q = clean(x / s); return clean((x < 0 && mode ? Math.floor(q) : Math.ceil(q)) * s); }), { ...S, min: 1, max: 3, sig: 'number, [significance], [mode]' });
def('FLOOR.MATH', numFn((x, s = 1, mode = 0) => { s = Math.abs(s); if (s === 0) return 0; const q = clean(x / s); return clean((x < 0 && mode ? Math.ceil(q) : Math.floor(q)) * s); }), { ...S, min: 1, max: 3, sig: 'number, [significance], [mode]' });
def('EVEN', numFn((x) => { const r = Math.ceil(Math.abs(x) / 2) * 2; return x < 0 ? -r : r; }), { ...S, min: 1, max: 1, sig: 'number' });
def('ODD', numFn((x) => { let r = Math.ceil(Math.abs(x)); if (r % 2 === 0) r += 1; return x < 0 ? -r : r; }), { ...S, min: 1, max: 1, sig: 'number' });

const gcd2 = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
def('GCD', (a, ctx) => { const xs = nums(a, ctx); if (isErr(xs)) return xs; let g = 0; for (const x of xs) { if (x < 0) return E.NUM; g = gcd2(g, Math.floor(x)); } return g; }, { ...M, min: 1, sig: 'number1, [number2], …' });
def('LCM', (a, ctx) => { const xs = nums(a, ctx); if (isErr(xs)) return xs; let l = 1; for (let x of xs) { if (x < 0) return E.NUM; x = Math.floor(x); if (x === 0) return 0; l = l / gcd2(l, x) * x; } return Number.isFinite(l) ? l : E.NUM; }, { ...M, min: 1, sig: 'number1, [number2], …' });
const fact = (n) => { let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; };
def('FACT', numFn((x) => { x = Math.floor(x); return x < 0 || x > 170 ? E.NUM : fact(x); }), { ...S, min: 1, max: 1, sig: 'number' });
def('COMBIN', numFn((n, k) => { n = Math.floor(n); k = Math.floor(k); if (n < 0 || k < 0 || k > n) return E.NUM; k = Math.min(k, n - k); let r = 1; for (let i = 1; i <= k; i++) r = r * (n - k + i) / i; return Math.round(r); }), { ...S, min: 2, max: 2, sig: 'number, number_chosen' });
def('PERMUT', numFn((n, k) => { n = Math.floor(n); k = Math.floor(k); if (n < 0 || k < 0 || k > n) return E.NUM; let r = 1; for (let i = 0; i < k; i++) r *= n - i; return r; }), { ...S, min: 2, max: 2, sig: 'number, number_chosen' });
def('PI', () => Math.PI, { ...M, max: 0, sig: '' });
def('RAND', () => Math.random(), { ...M, max: 0, vol: 1, sig: '' });
def('RANDBETWEEN', numFn((lo, hi) => { lo = Math.ceil(lo); hi = Math.floor(hi); return lo > hi ? E.NUM : lo + Math.floor(Math.random() * (hi - lo + 1)); }), { ...S, min: 2, max: 2, vol: 1, sig: 'bottom, top' });
for (const [n, f] of [['SIN', Math.sin], ['COS', Math.cos], ['TAN', Math.tan], ['ATAN', Math.atan], ['SINH', Math.sinh], ['COSH', Math.cosh], ['TANH', Math.tanh]]) {
  def(n, numFn(f), { ...S, min: 1, max: 1, sig: 'number' });
}
def('ASIN', numFn((x) => (x < -1 || x > 1 ? E.NUM : Math.asin(x))), { ...S, min: 1, max: 1, sig: 'number' });
def('ACOS', numFn((x) => (x < -1 || x > 1 ? E.NUM : Math.acos(x))), { ...S, min: 1, max: 1, sig: 'number' });
def('ATAN2', numFn((x, y) => (x === 0 && y === 0 ? E.DIV0 : Math.atan2(y, x))), { ...S, min: 2, max: 2, sig: 'x_num, y_num' });
def('DEGREES', numFn((x) => x * 180 / Math.PI), { ...S, min: 1, max: 1, sig: 'angle' });
def('RADIANS', numFn((x) => x * Math.PI / 180), { ...S, min: 1, max: 1, sig: 'angle' });

// SUBTOTAL：忽略被筛选隐藏的行；功能号 ≥101 时还忽略手动隐藏的行
def('SUBTOTAL', (a, ctx) => {
  let code = toNum(ctx.scalar(a[0]));
  if (isErr(code)) return code;
  code = Math.floor(code);
  const skipHidden = code > 100;
  if (skipHidden) code -= 100;
  if (code < 1 || code > 11) return E.VALUE;
  const xs = []; let cnta = 0, err;
  for (const rg of a.slice(1)) {
    if (!(rg instanceof RangeRef)) return E.VALUE;
    const sh = rg.s;
    ctx.each(rg, (v, r) => {
      if ((sh.filtR && sh.filtR.has(r)) || (skipHidden && sh.hidR && sh.hidR.has(r))) return;
      cnta++;
      if (typeof v === 'number') xs.push(v); else if (isErr(v) && !err) err = v;
    });
  }
  if (code === 3) return cnta;
  if (code === 2) return xs.length;
  if (err) return err;
  const name = [null, 'AVERAGE', null, null, 'MAX', 'MIN', 'PRODUCT', 'STDEV', 'STDEVP', 'SUM', 'VAR', 'VARP'][code];
  return FUNCS_CALL(name, [new Arr([xs])], ctx);
}, { ...M, min: 2, vol: 1, sig: 'function_num, ref1, [ref2], …' });

import { FUNCS } from '../eval.js';
function FUNCS_CALL(name, args, ctx) { return FUNCS.get(name).fn(args, ctx); }
void eachVal; void toNum;

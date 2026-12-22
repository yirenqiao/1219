// 统计函数
import { def } from '../eval.js';
import { E, isErr, Arr, RangeRef, toNum, compare } from '../../values.js';
import { eachNum, nums, eachVal, clean, grid } from './util.js';

const T = { cat: 'stat' };
const V = 'number1, [number2], …';

def('AVERAGE', (a, ctx) => { let s = 0, n = 0; const err = eachNum(a, ctx, (v) => { s += v; n++; }); return err || (n ? clean(s / n) : E.DIV0); }, { ...T, min: 1, sig: V });
def('AVERAGEA', (a, ctx) => {
  let s = 0, n = 0, err;
  eachVal(a, ctx, (v) => { if (isErr(v)) { err = err || v; return; } n++; if (typeof v === 'number') s += v; else if (v === true) s += 1; });
  return err || (n ? clean(s / n) : E.DIV0);
}, { ...T, min: 1, sig: 'value1, [value2], …' });
def('COUNT', (a, ctx) => {
  let n = 0;
  for (const x of a) {
    if (x instanceof RangeRef) ctx.each(x, (v) => { if (typeof v === 'number') n++; });
    else if (x instanceof Arr) { for (const row of x.d) for (const v of row) if (typeof v === 'number') n++; }
    else if (typeof x === 'number' || typeof x === 'boolean' || (typeof x === 'string' && !isErr(toNum(x)))) n++;
  }
  return n;
}, { ...T, min: 1, sig: 'value1, [value2], …' });
def('COUNTA', (a, ctx) => { let n = 0; eachVal(a, ctx, () => { n++; }); return n; }, { ...T, min: 1, sig: 'value1, [value2], …' });
def('COUNTBLANK', (a, ctx) => {
  const rg = a[0];
  if (!(rg instanceof RangeRef)) return E.VALUE;
  let n = 0;
  ctx.each(rg, (v) => { if (v !== '') n++; });
  return (rg.r2 - rg.r1 + 1) * (rg.c2 - rg.c1 + 1) - n;
}, { ...T, min: 1, max: 1, sig: 'range' });
def('MAX', (a, ctx) => { let m = -Infinity; const err = eachNum(a, ctx, (v) => { if (v > m) m = v; }); return err || (m === -Infinity ? 0 : m); }, { ...T, min: 1, sig: V });
def('MIN', (a, ctx) => { let m = Infinity; const err = eachNum(a, ctx, (v) => { if (v < m) m = v; }); return err || (m === Infinity ? 0 : m); }, { ...T, min: 1, sig: V });

const sorted = (a, ctx) => { const xs = nums(a, ctx); if (isErr(xs)) return xs; return Float64Array.from(xs).sort(); };
def('MEDIAN', (a, ctx) => {
  const xs = sorted(a, ctx); if (isErr(xs)) return xs;
  const n = xs.length; if (!n) return E.NUM;
  return n % 2 ? xs[(n - 1) / 2] : clean((xs[n / 2 - 1] + xs[n / 2]) / 2);
}, { ...T, min: 1, sig: V });
const mode = (a, ctx) => {
  const xs = nums(a, ctx); if (isErr(xs)) return xs;
  const cnt = new Map(); let best, bc = 1;
  for (const x of xs) { const c = (cnt.get(x) || 0) + 1; cnt.set(x, c); if (c > bc) { bc = c; best = x; } }
  return best === undefined ? E.NA : best;
};
def('MODE', mode, { ...T, min: 1, sig: V });
def('MODE.SNGL', mode, { ...T, min: 1, sig: V });

function variance(a, ctx, sample) {
  const xs = nums(a, ctx); if (isErr(xs)) return xs;
  const n = xs.length;
  if (n < (sample ? 2 : 1)) return E.DIV0;
  let m = 0; for (const x of xs) m += x; m /= n;
  let s = 0; for (const x of xs) s += (x - m) * (x - m);
  return s / (sample ? n - 1 : n);
}
const sq = (v) => (isErr(v) ? v : Math.sqrt(v));
for (const n of ['VAR', 'VAR.S']) def(n, (a, ctx) => variance(a, ctx, true), { ...T, min: 1, sig: V });
for (const n of ['VARP', 'VAR.P']) def(n, (a, ctx) => variance(a, ctx, false), { ...T, min: 1, sig: V });
for (const n of ['STDEV', 'STDEV.S']) def(n, (a, ctx) => sq(variance(a, ctx, true)), { ...T, min: 1, sig: V });
for (const n of ['STDEVP', 'STDEV.P']) def(n, (a, ctx) => sq(variance(a, ctx, false)), { ...T, min: 1, sig: V });
def('DEVSQ', (a, ctx) => { const xs = nums(a, ctx); if (isErr(xs)) return xs; if (!xs.length) return E.NUM; let m = 0; for (const x of xs) m += x; m /= xs.length; let s = 0; for (const x of xs) s += (x - m) ** 2; return s; }, { ...T, min: 1, sig: V });
def('AVEDEV', (a, ctx) => { const xs = nums(a, ctx); if (isErr(xs)) return xs; if (!xs.length) return E.NUM; let m = 0; for (const x of xs) m += x; m /= xs.length; let s = 0; for (const x of xs) s += Math.abs(x - m); return s / xs.length; }, { ...T, min: 1, sig: V });
def('GEOMEAN', (a, ctx) => { const xs = nums(a, ctx); if (isErr(xs)) return xs; if (!xs.length) return E.NUM; let s = 0; for (const x of xs) { if (x <= 0) return E.NUM; s += Math.log(x); } return clean(Math.exp(s / xs.length)); }, { ...T, min: 1, sig: V });
def('HARMEAN', (a, ctx) => { const xs = nums(a, ctx); if (isErr(xs)) return xs; if (!xs.length) return E.NUM; let s = 0; for (const x of xs) { if (x <= 0) return E.NUM; s += 1 / x; } return clean(xs.length / s); }, { ...T, min: 1, sig: V });

const kth = (large) => (a, ctx) => {
  const xs = sorted([a[0]], ctx); if (isErr(xs)) return xs;
  let k = toNum(ctx.scalar(a[1])); if (isErr(k)) return k;
  k = Math.ceil(k);
  if (k < 1 || k > xs.length) return E.NUM;
  return large ? xs[xs.length - k] : xs[k - 1];
};
def('LARGE', kth(true), { ...T, min: 2, max: 2, sig: 'array, k' });
def('SMALL', kth(false), { ...T, min: 2, max: 2, sig: 'array, k' });
const rank = (a, ctx) => {
  const x = toNum(ctx.scalar(a[0])); if (isErr(x)) return x;
  const xs = nums([a[1]], ctx); if (isErr(xs)) return xs;
  const asc = a[2] !== undefined && a[2] !== null && toNum(ctx.scalar(a[2])) !== 0;
  let r = 1, found = false;
  for (const v of xs) { if (v === x) found = true; else if (asc ? v < x : v > x) r++; }
  return found ? r : E.NA;
};
def('RANK', rank, { ...T, min: 2, max: 3, sig: 'number, ref, [order]' });
def('RANK.EQ', rank, { ...T, min: 2, max: 3, sig: 'number, ref, [order]' });
function percentile(xs, p) {
  if (!xs.length || p < 0 || p > 1) return E.NUM;
  const pos = p * (xs.length - 1), lo = Math.floor(pos), f = pos - lo;
  return lo + 1 < xs.length ? clean(xs[lo] + f * (xs[lo + 1] - xs[lo])) : xs[lo];
}
const pctl = (a, ctx) => { const xs = sorted([a[0]], ctx); if (isErr(xs)) return xs; const p = toNum(ctx.scalar(a[1])); return isErr(p) ? p : percentile(xs, p); };
def('PERCENTILE', pctl, { ...T, min: 2, max: 2, sig: 'array, k' });
def('PERCENTILE.INC', pctl, { ...T, min: 2, max: 2, sig: 'array, k' });
const quart = (a, ctx) => { const xs = sorted([a[0]], ctx); if (isErr(xs)) return xs; let q = toNum(ctx.scalar(a[1])); if (isErr(q)) return q; q = Math.floor(q); return q < 0 || q > 4 ? E.NUM : percentile(xs, q / 4); };
def('QUARTILE', quart, { ...T, min: 2, max: 2, sig: 'array, quart' });
def('QUARTILE.INC', quart, { ...T, min: 2, max: 2, sig: 'array, quart' });

/** 取两组成对数据（忽略任一方非数字的位置） */
function pairs(a, b, ctx) {
  const ga = grid(ctx.deref(a), ctx), gb = grid(ctx.deref(b), ctx);
  if (ga.rows * ga.cols !== gb.rows * gb.cols) return E.NA;
  const xs = [], ys = [];
  const n = ga.rows * ga.cols;
  for (let k = 0; k < n; k++) {
    const x = ga.get(Math.floor(k / ga.cols), k % ga.cols), y = gb.get(Math.floor(k / gb.cols), k % gb.cols);
    if (isErr(x)) return x; if (isErr(y)) return y;
    if (typeof x === 'number' && typeof y === 'number') { xs.push(x); ys.push(y); }
  }
  return { xs, ys };
}
function regress(ys0, xs0, ctx) {
  const p = pairs(xs0, ys0, ctx); if (isErr(p)) return p;
  const { xs, ys } = p, n = xs.length;
  if (n < 2) return E.DIV0;
  let mx = 0, my = 0; for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; } mx /= n; my /= n;
  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < n; i++) { sxx += (xs[i] - mx) ** 2; sxy += (xs[i] - mx) * (ys[i] - my); syy += (ys[i] - my) ** 2; }
  return { n, mx, my, sxx, sxy, syy };
}
def('CORREL', (a, ctx) => { const g = regress(a[1], a[0], ctx); if (isErr(g)) return g; return g.sxx === 0 || g.syy === 0 ? E.DIV0 : clean(g.sxy / Math.sqrt(g.sxx * g.syy)); }, { ...T, min: 2, max: 2, sig: 'array1, array2' });
def('RSQ', (a, ctx) => { const g = regress(a[0], a[1], ctx); if (isErr(g)) return g; return g.sxx === 0 || g.syy === 0 ? E.DIV0 : clean(g.sxy * g.sxy / (g.sxx * g.syy)); }, { ...T, min: 2, max: 2, sig: 'known_ys, known_xs' });
def('SLOPE', (a, ctx) => { const g = regress(a[0], a[1], ctx); if (isErr(g)) return g; return g.sxx === 0 ? E.DIV0 : clean(g.sxy / g.sxx); }, { ...T, min: 2, max: 2, sig: 'known_ys, known_xs' });
def('INTERCEPT', (a, ctx) => { const g = regress(a[0], a[1], ctx); if (isErr(g)) return g; return g.sxx === 0 ? E.DIV0 : clean(g.my - g.sxy / g.sxx * g.mx); }, { ...T, min: 2, max: 2, sig: 'known_ys, known_xs' });
def('FORECAST', (a, ctx) => { const x = toNum(ctx.scalar(a[0])); if (isErr(x)) return x; const g = regress(a[1], a[2], ctx); if (isErr(g)) return g; return g.sxx === 0 ? E.DIV0 : clean(g.my + g.sxy / g.sxx * (x - g.mx)); }, { ...T, min: 3, max: 3, sig: 'x, known_ys, known_xs' });
def('COVAR', (a, ctx) => { const g = regress(a[1], a[0], ctx); if (isErr(g)) return g; return clean(g.sxy / g.n); }, { ...T, min: 2, max: 2, sig: 'array1, array2' });
void compare;

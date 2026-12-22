// 财务函数（基础）
import { def } from '../eval.js';
import { E, isErr, toNum } from '../../values.js';
import { numFn, nums, clean } from './util.js';

const F = { cat: 'fin', s: 1 };
const pmt = (r, n, pv, fv = 0, t = 0) => {
  if (n === 0) return E.NUM;
  if (r === 0) return -(pv + fv) / n;
  const p = Math.pow(1 + r, n);
  return -(r * (pv * p + fv)) / ((1 + r * (t ? 1 : 0)) * (p - 1));
};
const fv = (r, n, pm, pv = 0, t = 0) => {
  if (r === 0) return -(pv + pm * n);
  const p = Math.pow(1 + r, n);
  return -(pv * p + pm * (1 + r * (t ? 1 : 0)) * (p - 1) / r);
};
def('PMT', numFn(pmt), { ...F, min: 3, max: 5, sig: 'rate, nper, pv, [fv], [type]' });
def('FV', numFn(fv), { ...F, min: 3, max: 5, sig: 'rate, nper, pmt, [pv], [type]' });
def('PV', numFn((r, n, pm, f = 0, t = 0) => {
  if (r === 0) return -(f + pm * n);
  const p = Math.pow(1 + r, n);
  return -(f + pm * (1 + r * (t ? 1 : 0)) * (p - 1) / r) / p;
}), { ...F, min: 3, max: 5, sig: 'rate, nper, pmt, [fv], [type]' });
def('NPER', numFn((r, pm, pv, f = 0, t = 0) => {
  if (r === 0) return pm === 0 ? E.NUM : -(pv + f) / pm;
  const k = pm * (1 + r * (t ? 1 : 0)) / r;
  const x = (k - f) / (pv + k);
  return x <= 0 ? E.NUM : Math.log(x) / Math.log(1 + r);
}), { ...F, min: 3, max: 5, sig: 'rate, pmt, pv, [fv], [type]' });
def('RATE', numFn((n, pm, pv, f = 0, t = 0, guess = 0.1) => {
  let r = guess;
  const g = (x) => (Math.abs(x) < 1e-10 ? pv + pm * n + f : pv * Math.pow(1 + x, n) + pm * (1 + x * (t ? 1 : 0)) * (Math.pow(1 + x, n) - 1) / x + f);
  for (let i = 0; i < 100; i++) {
    const y = g(r), d = (g(r + 1e-7) - y) / 1e-7;
    if (!Number.isFinite(y) || d === 0) return E.NUM;
    const nr = r - y / d;
    if (Math.abs(nr - r) < 1e-10) return clean(nr);
    r = nr;
  }
  return E.NUM;
}), { ...F, min: 3, max: 6, sig: 'nper, pmt, pv, [fv], [type], [guess]' });
const ipmt = (r, per, n, pv, f = 0, t = 0) => {
  if (per < 1 || per > n) return E.NUM;
  const pm = pmt(r, n, pv, f, t);
  let interest;
  if (per === 1) interest = t ? 0 : -pv;
  else interest = t ? fv(r, per - 2, pm, pv, 1) - pm : fv(r, per - 1, pm, pv, 0);
  return interest * r;
};
def('IPMT', numFn(ipmt), { ...F, min: 4, max: 6, sig: 'rate, per, nper, pv, [fv], [type]' });
def('PPMT', numFn((r, per, n, pv, f = 0, t = 0) => {
  const i = ipmt(r, per, n, pv, f, t);
  return typeof i === 'number' ? pmt(r, n, pv, f, t) - i : i;
}), { ...F, min: 4, max: 6, sig: 'rate, per, nper, pv, [fv], [type]' });
def('NPV', (a, ctx) => {
  const r = toNum(ctx.scalar(a[0])); if (isErr(r)) return r;
  const xs = nums(a.slice(1), ctx); if (isErr(xs)) return xs;
  if (r === -1) return E.DIV0;
  let s = 0; xs.forEach((v, i) => { s += v / Math.pow(1 + r, i + 1); });
  return Number.isFinite(s) ? s : E.NUM;
}, { cat: 'fin', min: 2, sig: 'rate, value1, [value2], …' });
const npvAt = (xs, r) => { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i] / Math.pow(1 + r, i); return s; };
def('IRR', (a, ctx) => {
  const xs = nums([a[0]], ctx); if (isErr(xs)) return xs;
  if (!xs.some((v) => v > 0) || !xs.some((v) => v < 0)) return E.NUM;
  let r = a[1] === undefined || a[1] === null ? 0.1 : toNum(ctx.scalar(a[1]));
  if (isErr(r)) return r;
  // 牛顿法，失败时退回二分法
  for (let i = 0; i < 60; i++) {
    const y = npvAt(xs, r);
    let d = 0; for (let k = 1; k < xs.length; k++) d -= k * xs[k] / Math.pow(1 + r, k + 1);
    if (!Number.isFinite(y) || !Number.isFinite(d) || d === 0) break;
    const nr = r - y / d;
    if (nr <= -1) break;
    if (Math.abs(nr - r) < 1e-11) return clean(nr);
    r = nr;
  }
  let lo = -0.999999, hi = 1e6, flo = npvAt(xs, lo), fhi = npvAt(xs, hi);
  if (!(flo * fhi < 0)) return E.NUM;
  for (let i = 0; i < 300; i++) {
    const mid = (lo + hi) / 2, fm = npvAt(xs, mid);
    if (Math.abs(fm) < 1e-10 || hi - lo < 1e-13) return clean(mid);
    if (fm * flo < 0) { hi = mid; fhi = fm; } else { lo = mid; flo = fm; }
  }
  return clean((lo + hi) / 2);
}, { cat: 'fin', min: 1, max: 2, sig: 'values, [guess]' });
def('MIRR', (a, ctx) => {
  const xs = nums([a[0]], ctx); if (isErr(xs)) return xs;
  const fr = toNum(ctx.scalar(a[1])), rr = toNum(ctx.scalar(a[2]));
  if (isErr(fr)) return fr; if (isErr(rr)) return rr;
  const n = xs.length; let pos = 0, neg = 0;
  xs.forEach((v, i) => { if (v > 0) pos += v / Math.pow(1 + rr, i); else neg += v / Math.pow(1 + fr, i); });
  if (pos === 0 || neg === 0 || n < 2) return E.DIV0;
  return Math.pow(-pos * Math.pow(1 + rr, n - 1) / neg, 1 / (n - 1)) - 1;
}, { cat: 'fin', min: 3, max: 3, sig: 'values, finance_rate, reinvest_rate' });
def('SLN', numFn((c, s, l) => (l === 0 ? E.DIV0 : (c - s) / l)), { ...F, min: 3, max: 3, sig: 'cost, salvage, life' });
def('SYD', numFn((c, s, l, p) => (l <= 0 || p < 1 || p > l ? E.NUM : (c - s) * (l - p + 1) * 2 / (l * (l + 1)))), { ...F, min: 4, max: 4, sig: 'cost, salvage, life, per' });
def('DDB', numFn((c, s, l, p, f = 2) => {
  if (l <= 0 || p < 1 || p > l || c < 0 || s < 0) return E.NUM;
  let bv = c, dep = 0;
  for (let i = 1; i <= Math.floor(p); i++) { dep = Math.min(bv * f / l, Math.max(0, bv - s)); bv -= dep; }
  return dep;
}), { ...F, min: 4, max: 5, sig: 'cost, salvage, life, period, [factor]' });

// 逻辑函数与信息函数
import { def, evalAst, broadcast } from '../eval.js';
import { E, isErr, Arr, RangeRef, toNum, toBool, compare } from '../../values.js';
import { eachVal } from './util.js';

const L = { cat: 'logical' };
const I = { cat: 'info', s: 1 };

// IF 惰性求值：只计算被选中的分支（条件为数组时两支都算并逐元素选择）
def('IF', (a, ctx) => {
  const c = ctx.deref(evalAst(a[0], ctx));
  if (c instanceof Arr) {
    const t = ctx.deref(evalAst(a[1], ctx)), f = a[2] ? ctx.deref(evalAst(a[2], ctx)) : false;
    return broadcast([c, t, f], ([x, y, z]) => { const b = toBool(x); return isErr(b) ? b : (b ? y : z); });
  }
  const b = toBool(c);
  if (isErr(b)) return b;
  if (b) return evalAst(a[1], ctx);
  return a[2] ? evalAst(a[2], ctx) : false;
}, { ...L, lazy: 1, min: 2, max: 3, sig: 'logical_test, value_if_true, [value_if_false]' });
def('IFS', (a, ctx) => {
  if (a.length % 2) return E.NA;
  for (let i = 0; i < a.length; i += 2) {
    const b = toBool(ctx.scalar(evalAst(a[i], ctx)));
    if (isErr(b)) return b;
    if (b) return evalAst(a[i + 1], ctx);
  }
  return E.NA;
}, { ...L, lazy: 1, min: 2, sig: 'logical_test1, value_if_true1, …' });
const ifErr = (test) => (a, ctx) => {
  const v = ctx.deref(evalAst(a[0], ctx));
  if (v instanceof Arr) {
    const alt = ctx.deref(evalAst(a[1], ctx));
    return broadcast([v, alt], ([x, y]) => (test(x) ? y : x));
  }
  return test(v) ? evalAst(a[1], ctx) : v;
};
def('IFERROR', ifErr(isErr), { ...L, lazy: 1, min: 2, max: 2, sig: 'value, value_if_error' });
def('IFNA', ifErr((v) => v === E.NA), { ...L, lazy: 1, min: 2, max: 2, sig: 'value, value_if_na' });
def('SWITCH', (a, ctx) => {
  const v = ctx.scalar(evalAst(a[0], ctx));
  if (isErr(v)) return v;
  let i = 1;
  for (; i + 1 < a.length; i += 2) {
    const c = ctx.scalar(evalAst(a[i], ctx));
    if (isErr(c)) return c;
    if (compare(v, c) === 0 && (v === null) === (c === null)) return evalAst(a[i + 1], ctx);
  }
  return i < a.length ? evalAst(a[i], ctx) : E.NA;
}, { ...L, lazy: 1, min: 3, sig: 'expression, value1, result1, [default]' });
def('CHOOSE', (a, ctx) => {
  const n = toNum(ctx.scalar(evalAst(a[0], ctx)));
  if (isErr(n)) return n;
  const k = Math.floor(n);
  return k < 1 || k >= a.length ? E.VALUE : evalAst(a[k], ctx);
}, { cat: 'lookup', lazy: 1, min: 2, sig: 'index_num, value1, [value2], …' });

/** AND/OR/XOR：区域中的文本与空值被忽略，直接给出的文本则报错 */
function logical(a, ctx, init, step) {
  let acc = init, n = 0, err;
  for (const x of a) {
    if (x instanceof RangeRef || x instanceof Arr) {
      eachVal([x], ctx, (v) => { if (isErr(v)) err = err || v; else if (typeof v === 'boolean' || typeof v === 'number') { acc = step(acc, !!v); n++; } });
    } else if (x !== null && x !== undefined) {
      const b = toBool(x);
      if (isErr(b)) return b;
      acc = step(acc, b); n++;
    }
  }
  return err || (n ? acc : E.VALUE);
}
def('AND', (a, ctx) => logical(a, ctx, true, (p, q) => p && q), { ...L, min: 1, sig: 'logical1, [logical2], …' });
def('OR', (a, ctx) => logical(a, ctx, false, (p, q) => p || q), { ...L, min: 1, sig: 'logical1, [logical2], …' });
def('XOR', (a, ctx) => logical(a, ctx, false, (p, q) => p !== q), { ...L, min: 1, sig: 'logical1, [logical2], …' });
def('NOT', ([v]) => { const b = toBool(v); return isErr(b) ? b : !b; }, { ...L, s: 1, min: 1, max: 1, sig: 'logical' });
def('TRUE', () => true, { ...L, max: 0, sig: '' });
def('FALSE', () => false, { ...L, max: 0, sig: '' });

def('ISBLANK', ([v]) => v === null, { ...I, min: 1, max: 1, sig: 'value' });
def('ISNUMBER', ([v]) => typeof v === 'number', { ...I, min: 1, max: 1, sig: 'value' });
def('ISTEXT', ([v]) => typeof v === 'string', { ...I, min: 1, max: 1, sig: 'value' });
def('ISNONTEXT', ([v]) => typeof v !== 'string', { ...I, min: 1, max: 1, sig: 'value' });
def('ISLOGICAL', ([v]) => typeof v === 'boolean', { ...I, min: 1, max: 1, sig: 'value' });
def('ISERROR', ([v]) => isErr(v), { ...I, min: 1, max: 1, sig: 'value' });
def('ISERR', ([v]) => isErr(v) && v !== E.NA, { ...I, min: 1, max: 1, sig: 'value' });
def('ISNA', ([v]) => v === E.NA, { ...I, min: 1, max: 1, sig: 'value' });
def('ISEVEN', ([v]) => { const n = toNum(v); return isErr(n) ? n : Math.trunc(n) % 2 === 0; }, { ...I, min: 1, max: 1, sig: 'number' });
def('ISODD', ([v]) => { const n = toNum(v); return isErr(n) ? n : Math.abs(Math.trunc(n) % 2) === 1; }, { ...I, min: 1, max: 1, sig: 'number' });
def('ISREF', ([v]) => v instanceof RangeRef, { cat: 'info', min: 1, max: 1, sig: 'value' });
def('ISFORMULA', ([v]) => {
  if (!(v instanceof RangeRef)) return E.VALUE;
  const row = v.s.rows[v.r1], slot = row && row[v.c1];
  return !!slot && typeof slot === 'object' && slot.f !== undefined;
}, { cat: 'info', min: 1, max: 1, sig: 'reference' });
def('NA', () => E.NA, { cat: 'info', max: 0, sig: '' });
def('N', ([v]) => (isErr(v) ? v : typeof v === 'number' ? v : v === true ? 1 : 0), { ...I, min: 1, max: 1, sig: 'value' });
def('TYPE', (a, ctx) => { const v = ctx.deref(a[0]); return v instanceof Arr ? 64 : typeof v === 'number' || v === null ? 1 : typeof v === 'string' ? 2 : typeof v === 'boolean' ? 4 : 16; }, { cat: 'info', min: 1, max: 1, sig: 'value' });
const ET = { '#NULL!': 1, '#DIV/0!': 2, '#VALUE!': 3, '#REF!': 4, '#NAME?': 5, '#NUM!': 6, '#N/A': 7, '#SPILL!': 9, '#CIRC!': 8, '#ERROR!': 8 };
def('ERROR.TYPE', ([v]) => (isErr(v) ? ET[v.e] || 8 : E.NA), { ...I, min: 1, max: 1, sig: 'error_val' });

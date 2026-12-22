// 文本函数（按 Unicode 码位计数，代理对、CJK、emoji 不会被截断）
import { def } from '../eval.js';
import { E, isErr, Arr, toNum, toStr, toBool, wildcardRe } from '../../values.js';
import { formatValue, roundTo } from '../../numfmt.js';
import { parseNumeric } from '../../parseinput.js';
import { flat } from './util.js';

const X = { cat: 'text', s: 1 };
const cps = (s) => Array.from(s);
/** 字符串参数包装：自动转文本并传播错误 */
const strFn = (f, nStr = 1) => (a, ctx) => {
  const xs = a.slice();
  for (let i = 0; i < xs.length; i++) {
    if (isErr(xs[i])) return xs[i];
    if (i < nStr) xs[i] = toStr(xs[i]);
  }
  return f(xs, ctx);
};
const int = (v, dflt) => { if (v === undefined || v === null) return dflt; const n = toNum(v); return isErr(n) ? n : Math.floor(n); };

def('LEN', strFn(([s]) => cps(s).length), { ...X, min: 1, max: 1, sig: 'text' });
def('LEFT', strFn(([s, n]) => { n = int(n, 1); if (isErr(n)) return n; return n < 0 ? E.VALUE : cps(s).slice(0, n).join(''); }), { ...X, min: 1, max: 2, sig: 'text, [num_chars]' });
def('RIGHT', strFn(([s, n]) => { n = int(n, 1); if (isErr(n)) return n; if (n < 0) return E.VALUE; const c = cps(s); return n === 0 ? '' : c.slice(Math.max(0, c.length - n)).join(''); }), { ...X, min: 1, max: 2, sig: 'text, [num_chars]' });
def('MID', strFn(([s, st, n]) => { st = int(st, 1); n = int(n, 0); if (isErr(st)) return st; if (isErr(n)) return n; return st < 1 || n < 0 ? E.VALUE : cps(s).slice(st - 1, st - 1 + n).join(''); }), { ...X, min: 3, max: 3, sig: 'text, start_num, num_chars' });
def('LOWER', strFn(([s]) => s.toLowerCase()), { ...X, min: 1, max: 1, sig: 'text' });
def('UPPER', strFn(([s]) => s.toUpperCase()), { ...X, min: 1, max: 1, sig: 'text' });
def('PROPER', strFn(([s]) => s.toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (m, a, b) => a + b.toUpperCase())), { ...X, min: 1, max: 1, sig: 'text' });
def('TRIM', strFn(([s]) => s.replace(/ +/g, ' ').replace(/^ | $/g, '')), { ...X, min: 1, max: 1, sig: 'text' });
def('CLEAN', strFn(([s]) => s.replace(/[\x00-\x1f]/g, '')), { ...X, min: 1, max: 1, sig: 'text' });
def('EXACT', strFn(([a, b]) => a === b, 2), { ...X, min: 2, max: 2, sig: 'text1, text2' });
def('REPT', strFn(([s, n]) => { n = int(n, 0); if (isErr(n)) return n; if (n < 0 || s.length * n > 32767) return E.VALUE; return s.repeat(n); }), { ...X, min: 2, max: 2, sig: 'text, number_times' });
def('SUBSTITUTE', strFn(([s, from, to, nth]) => {
  if (from === '') return s;
  if (nth === undefined || nth === null) return s.split(from).join(to);
  nth = int(nth); if (isErr(nth)) return nth; if (nth < 1) return E.VALUE;
  let pos = -1;
  for (let k = 0; k < nth; k++) { pos = s.indexOf(from, pos + (k ? from.length : 1) - (k ? 0 : 1)); if (pos < 0) return s; }
  return s.slice(0, pos) + to + s.slice(pos + from.length);
}, 3), { ...X, min: 3, max: 4, sig: 'text, old_text, new_text, [instance_num]' });
def('REPLACE', strFn(([s, st, n, rep]) => {
  st = int(st); n = int(n); if (isErr(st)) return st; if (isErr(n)) return n; if (st < 1 || n < 0) return E.VALUE;
  rep = toStr(rep); const c = cps(s);
  return c.slice(0, st - 1).join('') + rep + c.slice(st - 1 + n).join('');
}), { ...X, min: 4, max: 4, sig: 'old_text, start_num, num_chars, new_text' });
const finder = (ci) => strFn(([needle, hay, st]) => {
  st = int(st, 1); if (isErr(st)) return st;
  const h = cps(hay);
  if (st < 1 || st > h.length + (needle === '' ? 1 : 0)) return E.VALUE;
  const tail = h.slice(st - 1).join('');
  let idx;
  if (ci) { const m = wildcardRe(needle, false).exec(tail); idx = m ? m.index : -1; } else idx = tail.indexOf(needle);
  if (idx < 0) return E.VALUE;
  return st + cps(tail.slice(0, idx)).length;
}, 2);
def('FIND', finder(false), { ...X, min: 2, max: 3, sig: 'find_text, within_text, [start_num]' });
def('SEARCH', finder(true), { ...X, min: 2, max: 3, sig: 'find_text, within_text, [start_num]' });
def('CONCAT', (a, ctx) => { let s = ''; for (const v of flat(a, ctx)) { if (isErr(v)) return v; s += toStr(v); } return s; }, { cat: 'text', min: 1, sig: 'text1, [text2], …' });
def('CONCATENATE', (a, ctx) => { let s = ''; for (const v of a) { const x = ctx.scalar(v); if (isErr(x)) return x; s += toStr(x); } return s; }, { cat: 'text', min: 1, sig: 'text1, [text2], …' });
def('TEXTJOIN', (a, ctx) => {
  const d = ctx.scalar(a[0]), ig = toBool(ctx.scalar(a[1]));
  if (isErr(d)) return d; if (isErr(ig)) return ig;
  const parts = [];
  for (const v of flat(a.slice(2), ctx, true)) { if (isErr(v)) return v; const s = toStr(v); if (s !== '' || !ig) parts.push(s); }
  const out = parts.join(toStr(d));
  return out.length > 32767 ? E.VALUE : out;
}, { cat: 'text', min: 3, sig: 'delimiter, ignore_empty, text1, …' });
def('TEXT', (a, ctx) => {
  const [v, f] = a; if (isErr(v)) return v; if (isErr(f)) return f;
  let x = v;
  if (typeof v === 'string') { const n = parseNumeric(v); if (n !== null) x = n; }
  if (typeof x === 'boolean') return x ? 'TRUE' : 'FALSE';
  return formatValue(x === null ? 0 : x, toStr(f) || 'General', ctx.locale).text;
}, { ...X, min: 2, max: 2, sig: 'value, format_text' });
def('VALUE', ([v]) => { if (isErr(v)) return v; if (typeof v === 'number') return v; if (typeof v !== 'string') return v === null ? 0 : E.VALUE; return toNum(v); }, { ...X, min: 1, max: 1, sig: 'text' });
def('NUMBERVALUE', ([v, dec, grp]) => {
  if (isErr(v)) return v;
  let s = toStr(v).replace(/\s/g, '');
  const d = dec === undefined || dec === null ? '.' : toStr(dec)[0], g = grp === undefined || grp === null ? ',' : toStr(grp)[0];
  if (s === '') return 0;
  s = s.split(g).join('').replace(d, '.');
  let pct = 0; while (s.endsWith('%')) { s = s.slice(0, -1); pct++; }
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return E.VALUE;
  return Number(s) / Math.pow(100, pct);
}, { ...X, min: 1, max: 3, sig: 'text, [decimal_separator], [group_separator]' });
def('FIXED', ([v, d, noComma]) => {
  const n = toNum(v); if (isErr(n)) return n;
  d = int(d, 2); if (isErr(d)) return d;
  const r = roundTo(n, d);
  const fmt = (noComma && toBool(noComma) === true ? '0' : '#,##0') + (d > 0 ? '.' + '0'.repeat(Math.min(d, 30)) : '');
  return formatValue(r, fmt).text;
}, { ...X, min: 1, max: 3, sig: 'number, [decimals], [no_commas]' });
def('DOLLAR', ([v, d], ctx) => {
  const n = toNum(v); if (isErr(n)) return n;
  d = int(d, 2); if (isErr(d)) return d;
  const sym = ctx.locale === 'en' ? '$' : '¥';
  return formatValue(roundTo(n, d), `"${sym}"#,##0${d > 0 ? '.' + '0'.repeat(Math.min(d, 30)) : ''}`).text;
}, { ...X, min: 1, max: 2, sig: 'number, [decimals]' });
def('CHAR', ([v]) => { const n = toNum(v); if (isErr(n)) return n; const c = Math.floor(n); return c < 1 || c > 255 ? E.VALUE : String.fromCharCode(c); }, { ...X, min: 1, max: 1, sig: 'number' });
def('UNICHAR', ([v]) => { const n = toNum(v); if (isErr(n)) return n; const c = Math.floor(n); if (c < 1 || c > 0x10ffff || (c >= 0xd800 && c <= 0xdfff)) return E.VALUE; return String.fromCodePoint(c); }, { ...X, min: 1, max: 1, sig: 'number' });
const code = strFn(([s]) => (s === '' ? E.VALUE : s.codePointAt(0)));
def('CODE', code, { ...X, min: 1, max: 1, sig: 'text' });
def('UNICODE', code, { ...X, min: 1, max: 1, sig: 'text' });
def('T', ([v]) => (isErr(v) ? v : typeof v === 'string' ? v : ''), { ...X, min: 1, max: 1, sig: 'value' });
const around = (after) => strFn(([s, d, inst]) => {
  inst = int(inst, 1); if (isErr(inst)) return inst; if (inst === 0 || d === '') return E.VALUE;
  let pos;
  if (inst > 0) { pos = -1; for (let k = 0; k < inst; k++) { pos = s.indexOf(d, pos + 1); if (pos < 0) return E.NA; } }
  else { pos = s.length; for (let k = 0; k < -inst; k++) { pos = s.lastIndexOf(d, pos - 1); if (pos < 0) return E.NA; } }
  return after ? s.slice(pos + d.length) : s.slice(0, pos);
}, 2);
def('TEXTBEFORE', around(false), { ...X, min: 2, max: 3, sig: 'text, delimiter, [instance_num]' });
def('TEXTAFTER', around(true), { ...X, min: 2, max: 3, sig: 'text, delimiter, [instance_num]' });
def('TEXTSPLIT', (a, ctx) => {
  const s = ctx.scalar(a[0]), cd = ctx.scalar(a[1]), rd = a[2] === undefined ? null : ctx.scalar(a[2]);
  for (const v of [s, cd, rd]) if (isErr(v)) return v;
  const rows = rd === null || rd === '' ? [toStr(s)] : toStr(s).split(toStr(rd));
  const cells = rows.map((r) => (cd === null || cd === '' ? [r] : r.split(toStr(cd))));
  const w = Math.max(...cells.map((r) => r.length));
  return new Arr(cells.map((r) => { const o = r.slice(); while (o.length < w) o.push(E.NA); return o; }));
}, { cat: 'text', min: 2, max: 3, sig: 'text, col_delimiter, [row_delimiter]' });

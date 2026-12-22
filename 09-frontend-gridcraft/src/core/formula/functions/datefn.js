// 日期与时间函数（Excel 1900 序列值语义）
import { def } from '../eval.js';
import { E, isErr, toNum, toStr } from '../../values.js';
import { ymdToSerial, serialToYmd, weekdayOf, jsDateToSerial, daysInMonth, isLeap } from '../../dates.js';
import { parseDateText, parseTimeText } from '../../parseinput.js';
import { numFn, nums, clean } from './util.js';

const D = { cat: 'date', s: 1 };
const MAXD = 2958465;
const chk = (n) => (Number.isNaN(n) || n < 0 || n > MAXD ? E.NUM : n);
const dateFn = (f) => numFn((d, ...rest) => (d < 0 || d > MAXD + 1 ? E.NUM : f(d, ...rest)));
const now = (ctx) => jsDateToSerial(ctx.now || new Date());

def('DATE', numFn((y, m, d) => {
  y = Math.floor(y); m = Math.floor(m); d = Math.floor(d);
  if (y < 0 || y > 9999) return E.NUM;
  if (y < 1900) y += 1900;
  return chk(ymdToSerial(y, m, d));
}), { ...D, min: 3, max: 3, sig: 'year, month, day' });
def('TIME', numFn((h, m, s) => { const t = (Math.floor(h) * 3600 + Math.floor(m) * 60 + Math.floor(s)) / 86400; return t < 0 ? E.NUM : t - Math.floor(t); }), { ...D, min: 3, max: 3, sig: 'hour, minute, second' });
def('TODAY', (a, ctx) => Math.floor(now(ctx)), { cat: 'date', max: 0, vol: 1, sig: '' });
def('NOW', (a, ctx) => now(ctx), { cat: 'date', max: 0, vol: 1, sig: '' });
def('YEAR', dateFn((d) => serialToYmd(d).y), { ...D, min: 1, max: 1, sig: 'serial_number' });
def('MONTH', dateFn((d) => serialToYmd(d).m), { ...D, min: 1, max: 1, sig: 'serial_number' });
def('DAY', dateFn((d) => serialToYmd(d).d), { ...D, min: 1, max: 1, sig: 'serial_number' });
const secs = (d) => Math.round((d - Math.floor(d)) * 86400) % 86400;
def('HOUR', dateFn((d) => Math.floor(secs(d) / 3600)), { ...D, min: 1, max: 1, sig: 'serial_number' });
def('MINUTE', dateFn((d) => Math.floor(secs(d) / 60) % 60), { ...D, min: 1, max: 1, sig: 'serial_number' });
def('SECOND', dateFn((d) => secs(d) % 60), { ...D, min: 1, max: 1, sig: 'serial_number' });
def('WEEKDAY', dateFn((d, type = 1) => {
  const w = weekdayOf(d); // 0=周日
  type = Math.floor(type);
  if (type === 1) return w + 1;
  if (type === 2) return ((w + 6) % 7) + 1;
  if (type === 3) return (w + 6) % 7;
  if (type >= 11 && type <= 17) return ((w - (type - 10) + 7) % 7) + 1;
  return E.NUM;
}), { ...D, min: 1, max: 2, sig: 'serial_number, [return_type]' });
def('WEEKNUM', dateFn((d, type = 1) => {
  type = Math.floor(type);
  if (type !== 1 && type !== 2) return E.NUM;
  const { y } = serialToYmd(d);
  const jan1 = ymdToSerial(y, 1, 1);
  const off = type === 1 ? weekdayOf(jan1) : (weekdayOf(jan1) + 6) % 7;
  return Math.floor((Math.floor(d) - jan1 + off) / 7) + 1;
}), { ...D, min: 1, max: 2, sig: 'serial_number, [return_type]' });
def('ISOWEEKNUM', dateFn((d) => {
  d = Math.floor(d);
  const wd = (weekdayOf(d) + 6) % 7; // 0=周一
  const thu = d - wd + 3;
  const { y } = serialToYmd(thu);
  return Math.floor((thu - ymdToSerial(y, 1, 1)) / 7) + 1;
}), { ...D, min: 1, max: 1, sig: 'date' });
function addMonths(d, n, eom) {
  const { y, m, d: day } = serialToYmd(d);
  const t = (y * 12 + (m - 1)) + Math.trunc(n);
  const ny = Math.floor(t / 12), nm = (t % 12 + 12) % 12 + 1;
  return chk(ymdToSerial(ny, nm, eom ? daysInMonth(ny, nm) : Math.min(day, daysInMonth(ny, nm))));
}
def('EDATE', dateFn((d, n) => addMonths(d, n, false)), { ...D, min: 2, max: 2, sig: 'start_date, months' });
def('EOMONTH', dateFn((d, n) => addMonths(d, n, true)), { ...D, min: 2, max: 2, sig: 'start_date, months' });
def('DAYS', numFn((e, s) => Math.floor(e) - Math.floor(s)), { ...D, min: 2, max: 2, sig: 'end_date, start_date' });
function d360(s, e, eu) {
  const a = serialToYmd(s), b = serialToYmd(e);
  let d1 = a.d, d2 = b.d;
  if (eu) { if (d1 === 31) d1 = 30; if (d2 === 31) d2 = 30; } else {
    if (d1 === 31 || (a.m === 2 && d1 === daysInMonth(a.y, 2))) d1 = 30;
    if (d2 === 31 && d1 === 30) d2 = 30;
  }
  return (b.y - a.y) * 360 + (b.m - a.m) * 30 + (d2 - d1);
}
def('DAYS360', numFn((s, e, m = 0) => d360(s, e, !!m)), { ...D, min: 2, max: 3, sig: 'start_date, end_date, [method]' });
def('YEARFRAC', numFn((s, e, basis = 0) => {
  s = Math.floor(s); e = Math.floor(e);
  if (s > e) [s, e] = [e, s];
  basis = Math.floor(basis);
  if (basis === 0) return d360(s, e, false) / 360;
  if (basis === 4) return d360(s, e, true) / 360;
  if (basis === 2) return (e - s) / 360;
  if (basis === 3) return (e - s) / 365;
  if (basis === 1) {
    const a = serialToYmd(s), b = serialToYmd(e);
    if (a.y === b.y) return (e - s) / (isLeap(a.y) ? 366 : 365);
    let tot = 0; for (let y = a.y; y <= b.y; y++) tot += isLeap(y) ? 366 : 365;
    return (e - s) / (tot / (b.y - a.y + 1));
  }
  return E.NUM;
}), { ...D, min: 2, max: 3, sig: 'start_date, end_date, [basis]' });
def('DATEDIF', ([s, e, unit]) => {
  s = toNum(s); e = toNum(e); if (isErr(s)) return s; if (isErr(e)) return e; if (isErr(unit)) return unit;
  s = Math.floor(s); e = Math.floor(e);
  if (s > e || s < 0) return E.NUM;
  const a = serialToYmd(s), b = serialToYmd(e);
  const u = toStr(unit).toUpperCase();
  let months = (b.y - a.y) * 12 + (b.m - a.m) - (b.d < a.d ? 1 : 0);
  switch (u) {
    case 'D': return e - s;
    case 'M': return months;
    case 'Y': return Math.floor(months / 12);
    case 'YM': return months % 12;
    case 'MD': { let d = b.d - a.d; if (d < 0) { const pm = b.m === 1 ? 12 : b.m - 1, py = b.m === 1 ? b.y - 1 : b.y; d += daysInMonth(py, pm); } return d; }
    case 'YD': { let t = ymdToSerial(b.y, a.m, a.d); if (t > e) t = ymdToSerial(b.y - 1, a.m, a.d); return e - t; }
    default: return E.NUM;
  }
}, { ...D, min: 3, max: 3, sig: 'start_date, end_date, unit' });
const holidays = (h, ctx) => { if (h === undefined || h === null) return new Set(); const xs = nums([h], ctx); return isErr(xs) ? xs : new Set(xs.map(Math.floor)); };
const isWork = (d, hs) => { const w = weekdayOf(d); return w !== 0 && w !== 6 && !hs.has(d); };
def('NETWORKDAYS', (a, ctx) => {
  let s = toNum(ctx.scalar(a[0])), e = toNum(ctx.scalar(a[1]));
  if (isErr(s)) return s; if (isErr(e)) return e;
  const hs = holidays(a[2], ctx); if (isErr(hs)) return hs;
  s = Math.floor(s); e = Math.floor(e);
  const sgn = s <= e ? 1 : -1; if (sgn < 0) [s, e] = [e, s];
  if (e - s > 4000000) return E.NUM;
  // 整周直接计算，余数逐日检查
  const weeks = Math.floor((e - s + 1) / 7);
  let n = weeks * 5;
  for (let d = s + weeks * 7; d <= e; d++) { const w = weekdayOf(d); if (w !== 0 && w !== 6) n++; }
  for (const h of hs) if (h >= s && h <= e) { const w = weekdayOf(h); if (w !== 0 && w !== 6) n--; }
  return sgn * n;
}, { cat: 'date', min: 2, max: 3, sig: 'start_date, end_date, [holidays]' });
def('WORKDAY', (a, ctx) => {
  let s = toNum(ctx.scalar(a[0])), n = toNum(ctx.scalar(a[1]));
  if (isErr(s)) return s; if (isErr(n)) return n;
  const hs = holidays(a[2], ctx); if (isErr(hs)) return hs;
  s = Math.floor(s); n = Math.trunc(n);
  if (Math.abs(n) > 1000000) return E.NUM;
  const step = n < 0 ? -1 : 1;
  let d = s;
  for (let left = Math.abs(n); left > 0;) { d += step; if (d < 0) return E.NUM; if (isWork(d, hs)) left--; }
  return chk(d);
}, { cat: 'date', min: 2, max: 3, sig: 'start_date, days, [holidays]' });
def('DATEVALUE', ([t]) => { if (isErr(t)) return t; const p = parseDateText(toStr(t)); return p && p.kind !== 'time' ? Math.floor(p.n) : E.VALUE; }, { ...D, min: 1, max: 1, sig: 'date_text' });
def('TIMEVALUE', ([t]) => { if (isErr(t)) return t; const s = toStr(t); const x = parseTimeText(s); if (x !== null) return x; const p = parseDateText(s); return p ? clean(p.n - Math.floor(p.n)) : E.VALUE; }, { ...D, min: 1, max: 1, sig: 'time_text' });

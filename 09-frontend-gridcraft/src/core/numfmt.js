// 数字格式引擎：Excel 格式代码的常用子集（分段、占位符、千分位、百分比、科学计数、日期时间、分数、颜色、条件）
import { getLocale } from './locale.js';
import { serialToYmd, weekdayOf } from './dates.js';

/** 十进制意义上的四舍五入（远离零），避免 1.005 → 1.00 这类二进制误差 */
export function roundTo(x, dec) {
  if (!Number.isFinite(x)) return x;
  const a = Math.abs(x);
  const s = String(a);
  let r;
  if (s.includes('e')) {
    r = dec >= 0 && dec <= 100 ? Number(a.toFixed(dec)) : a;
  } else {
    r = Number(Math.round(Number(s + 'e' + dec)) + 'e' + (-dec));
  }
  if (!Number.isFinite(r)) r = a;
  return x < 0 ? -r : r;
}

/** 常规格式：最多 15 位有效数字，消除 0.1+0.2 这类浮点尾巴 */
export function generalText(n) {
  if (n === 0) return '0';
  if (!Number.isFinite(n)) return '#NUM!';
  const a = Math.abs(n);
  if (a >= 1e15 || a < 1e-6) {
    const [m, e] = n.toExponential(14).split('e');
    const en = Number(e);
    return String(Number(m)) + 'E' + (en < 0 ? '-' : '+') + String(Math.abs(en)).padStart(2, '0');
  }
  return String(Number(n.toPrecision(15)));
}

const NAMED = { '@date': 'date', '@time': 'time', '@datetime': 'datetime', '@longdate': 'longDate', '@currency': 'currency' };
const COLORS = { black: '#000000', blue: '#0000ff', cyan: '#00a0b0', green: '#008000', magenta: '#c000c0', red: '#d00000', white: '#ffffff', yellow: '#b09000' };
const DATE_RE = /^(yyyy|yy|mmmmm|mmmm|mmm|mm|m|dddd|ddd|dd|d|hh|h|ss|s|aaaa|aaa|am\/pm|a\/p)/i;
const cache = new Map();

function splitSections(fmt) {
  const out = []; let cur = '', q = false, b = false;
  for (let i = 0; i < fmt.length; i++) {
    const ch = fmt[i];
    if (ch === '\\' && !q) { cur += ch + (fmt[i + 1] || ''); i++; continue; }
    if (ch === '"') q = !q;
    else if (!q && ch === '[') b = true;
    else if (!q && ch === ']') b = false;
    if (ch === ';' && !q && !b) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.slice(0, 4);
}

function parseSection(src) {
  const sec = { toks: [], color: null, cond: null, date: false, num: false, text: false, gen: false, frac: null };
  const toks = sec.toks;
  const fm = /^([#0?]*) ?([#?0]+)\/([#?0]+|[1-9]\d*)$/.exec(src.trim());
  if (fm) { sec.frac = { int: fm[1].length > 0, den: /^\d+$/.test(fm[3]) ? Number(fm[3]) : 0, digits: fm[3].length }; sec.num = true; return sec; }
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"') { let j = src.indexOf('"', i + 1); if (j < 0) j = src.length; toks.push({ t: 'lit', v: src.slice(i + 1, j) }); i = j + 1; continue; }
    if (ch === '\\') { toks.push({ t: 'lit', v: src[i + 1] || '' }); i += 2; continue; }
    if (ch === '_') { toks.push({ t: 'lit', v: ' ' }); i += 2; continue; }
    if (ch === '*') { i += 2; continue; }
    if (ch === '[') {
      const j = src.indexOf(']', i);
      if (j < 0) { toks.push({ t: 'lit', v: ch }); i++; continue; }
      const inner = src.slice(i + 1, j); i = j + 1;
      let m;
      if (/^(h+|m+|s+)$/i.test(inner)) { toks.push({ t: 'el', u: inner[0].toLowerCase(), n: inner.length }); sec.date = true; }
      else if (COLORS[inner.toLowerCase()]) sec.color = COLORS[inner.toLowerCase()];
      else if ((m = /^(<=|>=|<>|<|>|=)\s*(-?\d+(?:\.\d+)?)$/.exec(inner))) sec.cond = { op: m[1], v: Number(m[2]) };
      else if (inner[0] === '$') { const cur = inner.slice(1).split('-')[0]; if (cur) toks.push({ t: 'lit', v: cur }); }
      continue;
    }
    const rest = src.slice(i);
    let m;
    if (/^general/i.test(rest)) { toks.push({ t: 'gen' }); sec.gen = true; i += 7; continue; }
    if ((m = /^E([+-])(0+)/i.exec(rest)) && sec.num) { toks.push({ t: 'exp', plus: m[1] === '+', n: m[2].length }); i += m[0].length; continue; }
    if ((m = DATE_RE.exec(rest))) { toks.push({ t: 'd', v: m[1].toLowerCase() }); sec.date = true; i += m[1].length; continue; }
    if (ch === '0' || ch === '#' || ch === '?') { toks.push({ t: 'dig', v: ch }); sec.num = true; }
    else if (ch === '.') toks.push({ t: 'dot' });
    else if (ch === ',') toks.push({ t: 'comma' });
    else if (ch === '%') toks.push({ t: 'pct' });
    else if (ch === '@') { toks.push({ t: 'text' }); sec.text = true; }
    else toks.push({ t: 'lit', v: ch });
    i++;
  }
  if (sec.date) analyzeDate(sec); else analyzeNum(sec);
  return sec;
}

function analyzeDate(sec) {
  const ds = sec.toks.filter((t) => t.t === 'd' || t.t === 'el');
  sec.h12 = ds.some((t) => t.v === 'am/pm' || t.v === 'a/p');
  ds.forEach((t, k) => {
    if (t.t === 'd' && (t.v === 'm' || t.v === 'mm')) {
      const p = ds[k - 1], n = ds[k + 1];
      const isH = (x) => x && ((x.t === 'd' && (x.v === 'h' || x.v === 'hh')) || (x.t === 'el' && x.u === 'h'));
      const isS = (x) => x && x.t === 'd' && (x.v === 's' || x.v === 'ss');
      if (isH(p) || isS(n)) t.min = true;
    }
  });
}

function analyzeNum(sec) {
  const toks = sec.toks;
  let dot = -1, exp = -1, pct = 0;
  toks.forEach((t, k) => { if (t.t === 'dot' && dot < 0) dot = k; if (t.t === 'exp') exp = k; if (t.t === 'pct') pct++; });
  const intEnd = dot >= 0 ? dot : (exp >= 0 ? exp : toks.length);
  let firstInt = -1, lastInt = -1, zeros = 0, innerLit = false;
  for (let k = 0; k < intEnd; k++) if (toks[k].t === 'dig') { if (firstInt < 0) firstInt = k; lastInt = k; if (toks[k].v === '0') zeros++; }
  let group = false, scale = 0, lastDig = -1;
  toks.forEach((t, k) => { if (t.t === 'dig') lastDig = k; });
  toks.forEach((t, k) => {
    if (t.t === 'comma') {
      if (firstInt >= 0 && k > firstInt && k < lastInt) { group = true; t.used = true; }
      else if (lastDig >= 0 && k > lastDig) { scale++; t.used = true; } // 末尾逗号：每个缩小 1000 倍
    } else if (t.t === 'lit' && k > firstInt && k < lastInt) innerLit = true;
  });
  const dec = [];
  if (dot >= 0) for (let k = dot + 1; k < toks.length && toks[k].t !== 'exp'; k++) if (toks[k].t === 'dig') { toks[k].dec = dec.length; dec.push(toks[k].v); }
  Object.assign(sec, { pct, group, scale, zeros, firstInt, lastInt, dec, exp: exp >= 0 ? toks[exp] : null, mapMode: innerLit && !group });
}

function compile(fmt) {
  let c = cache.get(fmt);
  if (!c) {
    c = splitSections(fmt).map(parseSection);
    if (cache.size > 2000) cache.clear();
    cache.set(fmt, c);
  }
  return c;
}

function groupDigits(s) { return s.replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

function renderNumber(sec, val) {
  if (sec.frac) return renderFraction(sec.frac, val);
  let v = val * Math.pow(100, sec.pct) / Math.pow(1000, sec.scale);
  const nd = sec.dec.length;
  let expText = '';
  if (sec.exp) {
    let e = v === 0 ? 0 : Math.floor(Math.log10(v));
    let m = roundTo(v / Math.pow(10, e), nd);
    if (m >= 10) { m /= 10; e++; }
    v = m;
    expText = 'E' + (e < 0 ? '-' : (sec.exp.plus ? '+' : '')) + String(Math.abs(e)).padStart(sec.exp.n, '0');
  } else v = roundTo(v, nd);
  let str = v.toFixed(Math.min(nd, 100));
  if (str.includes('e')) str = String(v);
  let [ip, dp = ''] = str.split('.');
  if (ip === '0' && sec.zeros === 0) ip = '';
  // 小数部分：从右向左去掉可选位上的 0
  const decOut = dp.split('');
  for (let k = nd - 1; k >= 0; k--) {
    if (decOut[k] !== '0' || sec.dec[k] === '0') break;
    decOut[k] = sec.dec[k] === '?' ? ' ' : '';
  }
  ip = ip.padStart(sec.zeros, '0');
  let intMap = null;
  if (sec.mapMode) {
    // 逐占位符映射（如 000-0000），多余的高位数字放在首个占位符
    const slots = sec.toks.filter((t, k) => t.t === 'dig' && k <= sec.lastInt);
    intMap = new Map();
    let p = ip.length - 1;
    for (let k = slots.length - 1; k >= 0; k--) {
      if (k === 0) intMap.set(slots[k], p >= 0 ? ip.slice(0, p + 1) : (slots[k].v === '0' ? '0' : ''));
      else { intMap.set(slots[k], p >= 0 ? ip[p] : (slots[k].v === '0' ? '0' : '')); p--; }
    }
  } else if (sec.group) ip = groupDigits(ip);
  let out = '';
  sec.toks.forEach((t, k) => {
    switch (t.t) {
      case 'lit': out += t.v; break;
      case 'dig':
        if (t.dec !== undefined) out += decOut[t.dec] ?? '';
        else if (intMap) out += intMap.get(t) ?? '';
        else if (k === sec.firstInt) out += ip;
        break;
      case 'dot': out += '.'; break;
      case 'comma': if (!t.used) out += ','; break;
      case 'pct': out += '%'; break;
      case 'exp': out += expText; break;
      case 'gen': out += generalText(val); break;
      default: break;
    }
  });
  return out;
}

function renderFraction(fr, val) {
  let ip = Math.floor(val), f = val - ip, bestN = 0, bestD = 1;
  if (fr.den) { bestD = fr.den; bestN = Math.round(f * bestD); }
  else {
    const maxD = Math.pow(10, fr.digits) - 1; let bestErr = Infinity;
    for (let d = 1; d <= maxD; d++) {
      const n = Math.round(f * d), err = Math.abs(f - n / d);
      if (err < bestErr - 1e-12) { bestErr = err; bestN = n; bestD = d; }
    }
  }
  if (bestN === bestD) { ip += 1; bestN = 0; }
  if (!fr.int) { bestN += ip * bestD; return bestN + '/' + bestD; }
  if (bestN === 0) return String(ip);
  return (ip ? ip + ' ' : '') + bestN + '/' + bestD;
}

function renderDate(sec, serial, L) {
  if (serial < 0 || serial >= 2958466) return '########';
  const total = Math.round(serial * 86400);
  const day = Math.floor(total / 86400), secs = total - day * 86400;
  const { y, m, d } = serialToYmd(day);
  const wd = weekdayOf(day);
  const h = Math.floor(secs / 3600), mi = Math.floor(secs / 60) % 60, s = secs % 60;
  const p2 = (n) => String(n).padStart(2, '0');
  let out = '';
  for (const t of sec.toks) {
    if (t.t === 'lit') out += t.v;
    else if (t.t === 'dot') out += '.';
    else if (t.t === 'comma') out += ',';
    else if (t.t === 'el') out += String(t.u === 'h' ? Math.floor(total / 3600) : t.u === 'm' ? Math.floor(total / 60) : total).padStart(t.n, '0');
    else if (t.t === 'd') {
      switch (t.v) {
        case 'yyyy': out += String(y).padStart(4, '0'); break;
        case 'yy': out += p2(y % 100); break;
        case 'm': out += t.min ? mi : m; break;
        case 'mm': out += t.min ? p2(mi) : p2(m); break;
        case 'mmm': out += L.monthsShort[m - 1]; break;
        case 'mmmm': out += L.monthsLong[m - 1]; break;
        case 'mmmmm': out += L.monthsLong[m - 1][0]; break;
        case 'd': out += d; break;
        case 'dd': out += p2(d); break;
        case 'ddd': case 'aaa': out += L.daysShort[wd]; break;
        case 'dddd': case 'aaaa': out += L.daysLong[wd]; break;
        case 'h': out += sec.h12 ? (h % 12 || 12) : h; break;
        case 'hh': out += p2(sec.h12 ? (h % 12 || 12) : h); break;
        case 's': out += s; break;
        case 'ss': out += p2(s); break;
        case 'am/pm': out += h < 12 ? L.am : L.pm; break;
        case 'a/p': out += h < 12 ? 'A' : 'P'; break;
        default: break;
      }
    }
  }
  return out;
}

function renderText(sec, s) {
  let out = '';
  for (const t of sec.toks) out += t.t === 'lit' ? t.v : t.t === 'text' ? s : '';
  return out;
}

const condOk = (c, v) => c.op === '<' ? v < c.v : c.op === '>' ? v > c.v : c.op === '<=' ? v <= c.v : c.op === '>=' ? v >= c.v : c.op === '=' ? v === c.v : v !== c.v;

/** 把命名格式（@date 等）解析为当前语言的实际格式代码 */
export function resolveFormat(fmt, loc) {
  if (!fmt) return 'General';
  const n = NAMED[fmt];
  return n ? getLocale(loc)[n] : fmt;
}

export function isDateFormat(fmt) {
  if (!fmt || fmt === 'General') return false;
  if (NAMED[fmt]) return fmt !== '@currency';
  try { return compile(fmt)[0].date; } catch { return false; }
}

/** 格式化任意单元格值 → {text, color?} */
export function formatValue(v, fmt, loc = 'en') {
  if (v === null || v === undefined) return { text: '' };
  if (typeof v === 'boolean') return { text: v ? 'TRUE' : 'FALSE' };
  if (typeof v === 'object') return { text: v.e || '' };
  const L = getLocale(loc);
  fmt = resolveFormat(fmt, loc);
  if (typeof v === 'string') {
    if (fmt === 'General' || fmt === '@') return { text: v };
    const secs = compile(fmt);
    const sec = secs.length >= 4 ? secs[3] : (secs.length === 1 && secs[0].text ? secs[0] : null);
    return sec ? { text: renderText(sec, v), color: sec.color } : { text: v };
  }
  if (fmt === 'General') return { text: generalText(v) };
  if (fmt === '@') return { text: generalText(v) };
  let secs;
  try { secs = compile(fmt); } catch { return { text: generalText(v) }; }
  let sec, abs = false;
  const [s0, s1, s2] = secs;
  if (s0.cond || (s1 && s1.cond)) {
    if (s0.cond && condOk(s0.cond, v)) sec = s0;
    else if (s1 && (!s1.cond || condOk(s1.cond, v))) sec = s1;
    else sec = s2 || s0;
    abs = sec !== s0 && v < 0 && !!(sec.cond);
  } else if (secs.length === 1 || (secs.length >= 2 && secs.length < 4 && false)) sec = s0;
  else if (v > 0) sec = s0;
  else if (v < 0) { sec = s1 || s0; abs = !!s1; }
  else sec = s2 || s0;
  if (sec.text && !sec.num && !sec.date) return { text: renderText(sec, generalText(v)), color: sec.color };
  if (sec.date) return { text: renderDate(sec, v, L), color: sec.color };
  if (sec.gen && !sec.num) {
    let out = '';
    for (const t of sec.toks) out += t.t === 'lit' ? t.v : t.t === 'gen' ? generalText(abs ? Math.abs(v) : v) : '';
    return { text: out, color: sec.color };
  }
  let text = renderNumber(sec, Math.abs(v));
  if (v < 0 && !abs) text = '-' + text;
  return { text, color: sec.color };
}

/** 增减小数位：返回新的格式代码 */
export function changeDecimals(fmt, delta, loc) {
  fmt = resolveFormat(fmt, loc);
  if (fmt === 'General' || isDateFormat(fmt)) fmt = '0';
  return splitSections(fmt).map((s) => {
    const m = /^(.*?[0#])(\.([0#]+))?([^0#.]*)$/.exec(s);
    if (!m) return s;
    const n = Math.max(0, Math.min(15, (m[3] ? m[3].length : 0) + delta));
    return m[1] + (n ? '.' + '0'.repeat(n) : '') + m[4];
  }).join(';');
}

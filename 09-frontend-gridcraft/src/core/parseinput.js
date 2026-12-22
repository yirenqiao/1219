// 用户输入与文本的类型识别：数字、百分比、货币、日期、时间、布尔、公式
import { ymdToSerial, daysInMonth } from './dates.js';
import { getLocale, CURRENCY_FORMATS } from './locale.js';

let current = 'en';
/** 设置解析所用语言（影响 3/4 被理解为 月/日 还是其它，以及货币默认格式） */
export function setParseLocale(id) { current = getLocale(id).id; }
export function getParseLocale() { return current; }

const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const GROUP_RE = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d*)?$/;

/** 纯数字文本 → 数字；不是数字返回 null（不含日期） */
export function parseNumberText(str) {
  let s = str.trim();
  if (!s || s.length > 60) return null;
  let neg = false, pct = false, cur = null;
  if (/^\(.+\)$/.test(s)) { neg = true; s = s.slice(1, -1).trim(); }
  if (s[0] === '-' || s[0] === '+') { if (s[0] === '-') neg = !neg; s = s.slice(1).trim(); }
  const cm = /^[$¥￥€£]/.exec(s);
  if (cm) { cur = cm[0]; s = s.slice(1).trim(); if (s[0] === '-') { neg = !neg; s = s.slice(1); } }
  if (s.endsWith('%')) { pct = true; s = s.slice(0, -1).trim(); }
  let n;
  if (NUM_RE.test(s) && !/^[+-]/.test(s)) n = Number(s);
  else if (GROUP_RE.test(s) && !/^[+-]/.test(s)) n = Number(s.replace(/,/g, ''));
  else return null;
  if (!Number.isFinite(n)) return null;
  if (pct) n /= 100;
  if (neg) n = -n;
  return { n, pct, cur, dec: (s.split('.')[1] || '').replace(/[eE].*$/, '').length };
}

function mkDate(y, m, d) {
  if (y < 100) y += y < 30 ? 2000 : 1900;
  if (y < 1900 || y > 9999 || m < 1 || m > 12 || d < 1) return null;
  if (!(y === 1900 && m === 2 && d === 29) && d > daysInMonth(y, m)) return null;
  const n = ymdToSerial(y, m, d);
  return Number.isNaN(n) ? null : n;
}

/** 时间文本 → 一天中的小数；失败返回 null */
export function parseTimeText(s) {
  const m = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.\d+)?)?\s*(am|pm|a|p|上午|下午|午前|午後)?$/i.exec(s.trim());
  if (!m) return null;
  let h = Number(m[1]); const mi = Number(m[2]), sec = Number(m[3] || 0);
  if (mi > 59 || sec > 59) return null;
  if (m[4]) {
    const pm = /^(p|下午|午後)/i.test(m[4]);
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (pm ? 12 : 0);
  } else if (h > 23) return null;
  return (h * 3600 + mi * 60 + sec) / 86400;
}

/** 日期（可带时间）文本 → {n, kind:'date'|'datetime'|'time'}；失败返回 null */
export function parseDateText(str, loc = current) {
  const s = str.trim();
  if (s.length < 3 || s.length > 40 || !/^\d/.test(s) && !/^[A-Za-z]/.test(s)) return null;
  const t0 = parseTimeText(s);
  if (t0 !== null) return { n: t0, kind: 'time' };
  let datePart = s, timePart = null;
  const tm = /^(.*?)[ T]+(\d{1,2}:\d{1,2}(?::\d{1,2}(?:\.\d+)?)?(?:\s*(?:am|pm|a|p|上午|下午|午前|午後))?)$/i.exec(s);
  if (tm) { datePart = tm[1].trim(); timePart = parseTimeText(tm[2]); if (timePart === null) return null; }
  let m, n = null;
  const L = getLocale(loc);
  const nowY = new Date().getFullYear();
  if ((m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(datePart))) n = mkDate(+m[1], +m[2], +m[3]);
  else if ((m = /^(\d{4})年(\d{1,2})月(\d{1,2})日$/.exec(datePart))) n = mkDate(+m[1], +m[2], +m[3]);
  else if ((m = /^(\d{1,2})月(\d{1,2})日$/.exec(datePart))) n = mkDate(nowY, +m[1], +m[2]);
  else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(datePart))) n = mkDate(+m[3], +m[1], +m[2]);
  else if ((m = /^(\d{1,2})\/(\d{1,2})$/.exec(datePart))) n = mkDate(nowY, +m[1], +m[2]);
  else if ((m = /^([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})$/.exec(datePart)) || (m = /^(\d{1,2})[- ]([A-Za-z]{3,9})[- ](\d{4})$/.exec(datePart))) {
    const en = getLocale('en');
    const [mon, day] = /^\d/.test(m[1]) ? [m[2], m[1]] : [m[1], m[2]];
    const mi = en.monthsShort.findIndex((x) => mon.toLowerCase().startsWith(x.toLowerCase()) && en.monthsLong[en.monthsShort.indexOf(x)].toLowerCase().startsWith(mon.toLowerCase().replace('.', '')));
    if (mi >= 0) n = mkDate(+m[3], mi + 1, +day);
  }
  void L;
  if (n === null) return null;
  return timePart !== null ? { n: n + timePart, kind: 'datetime' } : { n, kind: 'date' };
}

/** 公式内部的文本→数字强制转换（"12"、"5%"、"2024-01-05" 等）；失败返回 null */
export function parseNumeric(str) {
  const p = parseNumberText(str);
  if (p) return p.n;
  const d = parseDateText(str);
  return d ? d.n : null;
}

/**
 * 解析用户在单元格中键入的文本 → {v} | {f} | {v, nf}
 * nf 为建议的数字格式（仅当单元格当前为常规格式时采用）
 */
export function parseInput(text, loc = current) {
  if (text === '' || text === null || text === undefined) return { v: null };
  if (text[0] === "'") return { v: text.slice(1) };
  if (text[0] === '=' && text.length > 1) return { f: text };
  const s = text.trim();
  const up = s.toUpperCase();
  if (up === 'TRUE') return { v: true };
  if (up === 'FALSE') return { v: false };
  const p = parseNumberText(s);
  if (p) {
    let nf;
    if (p.pct) nf = p.dec ? '0.' + '0'.repeat(Math.min(p.dec, 10)) + '%' : '0%';
    else if (p.cur === '$') nf = CURRENCY_FORMATS.USD;
    else if (p.cur === '¥' || p.cur === '￥') nf = loc === 'ja' ? CURRENCY_FORMATS.JPY : CURRENCY_FORMATS.CNY;
    else if (p.cur) nf = `"${p.cur}"#,##0.00`;
    else if (s.includes(',')) nf = p.dec ? '#,##0.' + '0'.repeat(Math.min(p.dec, 10)) : '#,##0';
    return nf ? { v: p.n, nf } : { v: p.n };
  }
  const d = parseDateText(s, loc);
  if (d) return { v: d.n, nf: d.kind === 'date' ? '@date' : d.kind === 'time' ? '@time' : '@datetime' };
  return { v: text };
}

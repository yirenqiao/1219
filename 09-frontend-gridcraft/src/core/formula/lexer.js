// 公式词法分析：把公式文本切成记号；引用（含工作表前缀、区域、整列、整行）作为单个记号，便于按记号改写引用
import { MAX_ROWS, MAX_COLS, colIndex, colName, quoteSheet } from '../refs.js';

const SHEET = String.raw`(?:(?:'((?:[^']|'')+)'|([\p{L}_][\p{L}\p{N}_.]*))!)?`;
const CELL = String.raw`(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})`;
const RE_CELL = new RegExp(`${SHEET}${CELL}(?::${CELL})?(?![\\p{L}\\p{N}_.(!])`, 'yu');
const RE_COLS = new RegExp(`${SHEET}(\\$?)([A-Za-z]{1,3}):(\\$?)([A-Za-z]{1,3})(?![\\p{L}\\p{N}_.(!$])`, 'yu');
const RE_ROWS = new RegExp(`${SHEET}(\\$?)(\\d{1,7}):(\\$?)(\\d{1,7})(?![\\p{L}\\p{N}_.])`, 'yu');
const RE_NUM = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const RE_STR = /"(?:[^"]|"")*"/y;
const RE_ERR = /#(?:DIV\/0!|VALUE!|REF!|NAME\?|N\/A|NUM!|NULL!|SPILL!|CIRC!|ERROR!)/yi;
const RE_NAME = /[\p{L}_\\][\p{L}\p{N}_.?]*/yu;
const RE_OP = /<=|>=|<>|[+\-*/^&=<>%]/y;
const RE_WS = /\s+/y;
const PUNCT = { '(': 'lp', ')': 'rp', ',': 'comma', ';': 'semi', '{': 'lb', '}': 'rb' };

/** 公式语法错误：key 为 i18n 键，pos 为出错位置 */
export class FormulaSyntaxError extends Error {
  constructor(key, pos) { super(key); this.key = key; this.pos = pos; }
}

function sheetOf(m) { return m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2]; }

/**
 * 词法分析。text 不含前导 "="。keepWs 为真时保留空白记号（用于引用改写后原样拼回）。
 * 引用记号：{t:'ref', k:'cell'|'range'|'cols'|'rows', sheet, r1,c1,r2,c2, a:[c1abs,r1abs,c2abs,r2abs]}
 */
export function tokenize(text, keepWs = false) {
  const out = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    let m;
    RE_WS.lastIndex = i;
    if ((m = RE_WS.exec(text))) { if (keepWs) out.push({ t: 'ws', v: m[0], s: i, e: i + m[0].length }); i += m[0].length; continue; }
    if (ch === '"') {
      RE_STR.lastIndex = i;
      if (!(m = RE_STR.exec(text))) throw new FormulaSyntaxError('ferr.unclosedString', i);
      out.push({ t: 'str', v: m[0].slice(1, -1).replace(/""/g, '"'), s: i, e: i + m[0].length }); i += m[0].length; continue;
    }
    if (ch === '#') {
      RE_ERR.lastIndex = i;
      if ((m = RE_ERR.exec(text))) { out.push({ t: 'err', v: m[0].toUpperCase(), s: i, e: i + m[0].length }); i += m[0].length; continue; }
      throw new FormulaSyntaxError('ferr.unexpected', i);
    }
    // 引用（先试单元格/区域，再试整列、整行）
    const tok = lexRef(text, i);
    if (tok) { out.push(tok); i = tok.e; continue; }
    RE_NUM.lastIndex = i;
    if ((m = RE_NUM.exec(text))) { out.push({ t: 'num', v: Number(m[0]), raw: m[0], s: i, e: i + m[0].length }); i += m[0].length; continue; }
    RE_NAME.lastIndex = i;
    if ((m = RE_NAME.exec(text))) { out.push({ t: 'name', v: m[0], s: i, e: i + m[0].length }); i += m[0].length; continue; }
    if (ch === "'") {
      // 带引号的工作表名但后面不是合法引用
      throw new FormulaSyntaxError('ferr.unexpected', i);
    }
    RE_OP.lastIndex = i;
    if ((m = RE_OP.exec(text))) { out.push({ t: 'op', v: m[0], s: i, e: i + m[0].length }); i += m[0].length; continue; }
    if (PUNCT[ch]) { out.push({ t: PUNCT[ch], v: ch, s: i, e: i + 1 }); i++; continue; }
    throw new FormulaSyntaxError('ferr.unexpected', i);
  }
  return out;
}

function lexRef(text, i) {
  let m;
  RE_CELL.lastIndex = i;
  if ((m = RE_CELL.exec(text))) {
    const c1 = colIndex(m[4]), r1 = Number(m[6]) - 1;
    const two = m[8] !== undefined;
    const c2 = two ? colIndex(m[8]) : c1, r2 = two ? Number(m[10]) - 1 : r1;
    if (r1 >= 0 && r2 >= 0 && r1 < MAX_ROWS && r2 < MAX_ROWS && c1 < MAX_COLS && c2 < MAX_COLS) {
      return fix({ t: 'ref', k: two ? 'range' : 'cell', sheet: sheetOf(m), r1, c1, r2, c2,
        a: [m[3] === '$', m[5] === '$', two ? m[7] === '$' : m[3] === '$', two ? m[9] === '$' : m[5] === '$'], s: i, e: i + m[0].length });
    }
  }
  RE_COLS.lastIndex = i;
  if ((m = RE_COLS.exec(text))) {
    const c1 = colIndex(m[4]), c2 = colIndex(m[6]);
    if (c1 < MAX_COLS && c2 < MAX_COLS) {
      return fix({ t: 'ref', k: 'cols', sheet: sheetOf(m), r1: 0, c1, r2: MAX_ROWS - 1, c2, a: [m[3] === '$', true, m[5] === '$', true], s: i, e: i + m[0].length });
    }
  }
  RE_ROWS.lastIndex = i;
  if ((m = RE_ROWS.exec(text))) {
    const r1 = Number(m[4]) - 1, r2 = Number(m[6]) - 1;
    if (r1 >= 0 && r2 >= 0 && r1 < MAX_ROWS && r2 < MAX_ROWS) {
      return fix({ t: 'ref', k: 'rows', sheet: sheetOf(m), r1, c1: 0, r2, c2: MAX_COLS - 1, a: [true, m[3] === '$', true, m[5] === '$'], s: i, e: i + m[0].length });
    }
  }
  return null;
}

// 规范化使 r1<=r2、c1<=c2（绝对标记随之交换）
function fix(t) {
  if (t.r1 > t.r2) { [t.r1, t.r2] = [t.r2, t.r1]; [t.a[1], t.a[3]] = [t.a[3], t.a[1]]; }
  if (t.c1 > t.c2) { [t.c1, t.c2] = [t.c2, t.c1]; [t.a[0], t.a[2]] = [t.a[2], t.a[0]]; }
  return t;
}

/** 引用记号 → 文本 */
export function refText(t) {
  const p = t.sheet !== undefined ? quoteSheet(t.sheet) + '!' : '';
  const col = (c, abs) => (abs ? '$' : '') + colName(c);
  const row = (r, abs) => (abs ? '$' : '') + (r + 1);
  if (t.k === 'cols') return p + col(t.c1, t.a[0]) + ':' + col(t.c2, t.a[2]);
  if (t.k === 'rows') return p + row(t.r1, t.a[1]) + ':' + row(t.r2, t.a[3]);
  const a = col(t.c1, t.a[0]) + row(t.r1, t.a[1]);
  if (t.k === 'cell') return p + a;
  return p + a + ':' + col(t.c2, t.a[2]) + row(t.r2, t.a[3]);
}

/** 记号序列 → 公式文本（需由 keepWs=true 的 tokenize 得到，才能保留原有空白） */
export function tokensToText(toks) {
  let s = '';
  for (const t of toks) {
    if (t.t === 'ref') s += t.dead ? '#REF!' : refText(t);
    else if (t.t === 'str') s += '"' + t.v.replace(/"/g, '""') + '"';
    else if (t.t === 'num') s += t.raw ?? String(t.v);
    else s += t.v;
  }
  return s;
}

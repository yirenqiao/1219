// 文档格式（JSON，带版本号与迁移）。导入的文档一律视为不可信：逐字段校验、白名单过滤后才构造工作簿。
import { Workbook } from './model.js';
import { MAX_ROWS, MAX_COLS, parseA1, colIndex } from './refs.js';

export const DOC_VERSION = 2;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const BORDER = /^(thin|medium|thick|dashed|dotted|double) #[0-9a-fA-F]{6}$/;
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);

export function sanitizeStyle(s) {
  const o = {};
  if (!s || typeof s !== 'object') return o;
  for (const k of ['b', 'i', 'u', 'st', 'wr']) if (s[k] === true) o[k] = true;
  if (typeof s.fs === 'number' && s.fs >= 4 && s.fs <= 96) o.fs = s.fs;
  if (COLOR.test(s.fc)) o.fc = s.fc.toLowerCase();
  if (COLOR.test(s.bg)) o.bg = s.bg.toLowerCase();
  if (['left', 'center', 'right'].includes(s.al)) o.al = s.al;
  if (['top', 'middle', 'bottom'].includes(s.va)) o.va = s.va;
  if (typeof s.nf === 'string' && s.nf.length <= 255) o.nf = s.nf;
  if (s.bd && typeof s.bd === 'object') { const bd = {}; for (const k of ['t', 'r', 'b', 'l']) if (BORDER.test(s.bd[k])) bd[k] = s.bd[k]; if (Object.keys(bd).length) o.bd = bd; }
  // 键按字母序输出，与 Workbook.styleId 的规范形式一致
  const out = {};
  for (const k of Object.keys(o).sort()) out[k] = o[k];
  return out;
}
function range(g) {
  if (!g || !int(g.r1, 0, MAX_ROWS - 1) || !int(g.r2, g.r1, MAX_ROWS - 1) || !int(g.c1, 0, MAX_COLS - 1) || !int(g.c2, g.c1, MAX_COLS - 1)) return null;
  return { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 };
}
const ranges = (l) => (Array.isArray(l) ? l.map(range).filter(Boolean).slice(0, 1000) : []);
const scalar = (v) => (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string' || typeof v === 'boolean';
function slot(s, nStyles) {
  if (s === null || s === undefined) return null;
  if (typeof s === 'number') return Number.isFinite(s) ? s : null;
  if (typeof s === 'string') return s.length > 32767 ? s.slice(0, 32767) : s;
  if (typeof s === 'boolean') return s;
  if (typeof s !== 'object') return null;
  const o = {};
  if (typeof s.f === 'string' && s.f[0] === '=' && s.f.length <= 8193) {
    o.f = s.f;
    if (scalar(s.c)) o.c = s.c; else if (s.c && typeof s.c === 'object' && typeof s.c.e === 'string' && /^#[A-Z/0!?]{2,8}$/.test(s.c.e)) o.c = { e: s.c.e };
  } else if (scalar(s.v)) o.v = typeof s.v === 'string' ? s.v.slice(0, 32767) : s.v;
  if (int(s.s, 1, nStyles - 1)) o.s = s.s;
  if (typeof s.n === 'string' && s.n) o.n = s.n.slice(0, 8000);
  return Object.keys(o).length ? o : null;
}
const CHART_TYPES = ['line', 'bar', 'column', 'area', 'pie', 'donut', 'scatter'];
function chart(c, i) {
  if (!c || typeof c !== 'object') return null;
  const num = (v, d, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);
  return {
    id: str(c.id, 40) || 'c' + i, type: CHART_TYPES.includes(c.type) ? c.type : 'column', range: range(c.range),
    x: num(c.x, 40, 0, 1e7), y: num(c.y, 40, 0, 3e7), w: num(c.w, 480, 120, 4000), h: num(c.h, 300, 80, 4000),
    title: str(c.title, 200) || '', stacked: c.stacked === true, headerRow: c.headerRow !== false, headerCol: c.headerCol !== false,
    byRow: c.byRow === true, legend: c.legend !== false, xTitle: str(c.xTitle, 100) || '', yTitle: str(c.yTitle, 100) || '',
  };
}
const pairs = (l, okVal, maxKey) => (Array.isArray(l) ? l.filter((e) => Array.isArray(e) && int(e[0], 0, maxKey) && okVal(e[1])).map((e) => [e[0], e[1]]) : undefined);
const idxList = (l, maxKey) => (Array.isArray(l) ? l.filter((k) => int(k, 0, maxKey)) : undefined);

function sanitizeSheet(s, i, nStyles, used) {
  let name = (str(s && s.name, 31) || 'Sheet' + (i + 1)).replace(/[\\/?*[\]:]/g, '_');
  while (used.has(name.toLowerCase())) name = name.slice(0, 27) + '_' + (used.size + 1);
  used.add(name.toLowerCase());
  const o = { id: int(s.id, 1, 1e9) ? s.id : 0, name };
  if (COLOR.test(s.color)) o.color = s.color;
  const sz = (v) => typeof v === 'number' && v >= 0 && v <= 2000;
  const sid = (v) => int(v, 1, nStyles - 1);
  o.colW = pairs(s.colW, sz, MAX_COLS - 1); o.rowH = pairs(s.rowH, sz, MAX_ROWS - 1);
  o.colS = pairs(s.colS, sid, MAX_COLS - 1); o.rowS = pairs(s.rowS, sid, MAX_ROWS - 1);
  o.hidR = idxList(s.hidR, MAX_ROWS - 1); o.hidC = idxList(s.hidC, MAX_COLS - 1); o.filtR = idxList(s.filtR, MAX_ROWS - 1);
  o.merges = ranges(s.merges).filter((g) => g.r1 !== g.r2 || g.c1 !== g.c2);
  o.freeze = s.freeze && int(s.freeze.r, 0, 1000) && int(s.freeze.c, 0, 200) ? { r: s.freeze.r, c: s.freeze.c } : { r: 0, c: 0 };
  const cond = (c) => (c && typeof c === 'object' ? { op: str(c.op, 12) || 'eq', a: scalar(c.a) ? c.a : null, b: scalar(c.b) ? c.b : null } : undefined);
  if (s.filter && range(s.filter.range)) {
    const cols = {};
    for (const [k, v] of Object.entries(s.filter.cols || {})) {
      if (!int(+k, 0, MAX_COLS - 1) || !v || typeof v !== 'object') continue;
      const e = {};
      if (Array.isArray(v.values)) e.values = v.values.filter((x) => typeof x === 'string').slice(0, 20000);
      if (v.cond) e.cond = cond(v.cond);
      cols[+k] = e;
    }
    o.filter = { range: range(s.filter.range), cols };
  }
  o.validations = (Array.isArray(s.validations) ? s.validations : []).slice(0, 500).map((v) => {
    const r = v && v.rule;
    if (!r || !['list', 'number', 'length', 'custom'].includes(r.type)) return null;
    const rule = { type: r.type, allowBlank: r.allowBlank !== false };
    if (r.type === 'list') rule.source = str(r.source, 4000) || '';
    else if (r.type === 'custom') rule.formula = str(r.formula, 8192) || '=TRUE';
    else { Object.assign(rule, cond(r)); if (r.integer === true) rule.integer = true; }
    return { ranges: ranges(v.ranges), rule };
  }).filter((v) => v && v.ranges.length);
  // 条件格式规则是扁平结构：{type, ranges, …参数}
  o.cf = (Array.isArray(s.cf) ? s.cf : []).slice(0, 500).map((r) => {
    if (!r || !['cell', 'text', 'top', 'dup', 'scale', 'bar'].includes(r.type)) return null;
    const rule = { type: r.type };
    if (r.type === 'cell' || r.type === 'text') Object.assign(rule, cond(r));
    if (r.type === 'top') { rule.n = int(r.n, 1, 1000) ? r.n : 10; rule.bottom = r.bottom === true; }
    if (r.type === 'scale') { rule.min = COLOR.test(r.min) ? r.min : '#f8696b'; rule.max = COLOR.test(r.max) ? r.max : '#63be7b'; if (COLOR.test(r.mid)) rule.mid = r.mid; }
    if (r.type === 'bar') rule.color = COLOR.test(r.color) ? r.color : '#5b9bd5';
    if (r.type !== 'scale' && r.type !== 'bar') rule.style = sanitizeStyle(r.style);
    rule.ranges = ranges(r.ranges);
    return rule.ranges.length ? rule : null;
  }).filter(Boolean);
  o.charts = (Array.isArray(s.charts) ? s.charts : []).slice(0, 100).map(chart).filter(Boolean);
  if (s.print && typeof s.print === 'object') o.print = { landscape: s.print.landscape === true, headers: s.print.headers === true, gridlines: s.print.gridlines !== false, range: range(s.print.range) };
  o.rows = [];
  if (Array.isArray(s.rows)) {
    for (const x of s.rows) {
      if (!Array.isArray(x) || !int(x[0], 0, MAX_ROWS - 1) || !int(x[1], 0, MAX_COLS - 1) || !Array.isArray(x[2])) continue;
      o.rows.push([x[0], x[1], x[2].slice(0, MAX_COLS - x[1]).map((c) => slot(c, nStyles))]);
    }
  }
  return o;
}

/** v1 → v2 迁移：v1 用 {"A1": {...}} 形式的 cells 表与内联样式 */
function migrate1(d) {
  const styles = [{}];
  const key = new Map([['{}', 0]]);
  const sid = (st) => {
    if (!st || typeof st !== 'object') return 0;
    const o = sanitizeStyle({ b: st.bold, i: st.italic, u: st.underline, fc: st.color, bg: st.background, al: st.align, nf: st.format });
    const k = JSON.stringify(o);
    if (!key.has(k)) { key.set(k, styles.length); styles.push(o); }
    return key.get(k);
  };
  const sheets = (Array.isArray(d.sheets) ? d.sheets : []).map((s, i) => {
    const byRow = new Map();
    for (const [addr, cell] of Object.entries((s && s.cells) || {})) {
      const p = parseA1(addr);
      if (!p || !cell || typeof cell !== 'object') continue;
      const sl = {};
      if (typeof cell.f === 'string') sl.f = cell.f[0] === '=' ? cell.f : '=' + cell.f; else if (cell.v !== undefined) sl.v = cell.v;
      const st = sid(cell.style);
      if (st) sl.s = st;
      if (!byRow.has(p.r)) byRow.set(p.r, []);
      byRow.get(p.r)[p.c] = sl;
    }
    const rows = [...byRow.entries()].sort((a, b) => a[0] - b[0]).map(([r, arr]) => [r, 0, Array.from(arr, (x) => x ?? null)]);
    const colW = Object.entries((s && s.colWidths) || {}).filter(([k]) => /^[A-Za-z]{1,3}$/.test(k)).map(([k, w]) => [colIndex(k), w]);
    return { id: i + 1, name: s && s.name, rows, colW };
  });
  return { format: 'gridcraft', version: 2, styles, sheets, names: [] };
}

/** 解析（并在需要时迁移、净化）文档对象 → Workbook；格式不符抛 Error(i18n 键) */
export function parseDoc(d) {
  if (!d || typeof d !== 'object' || d.format !== 'gridcraft') throw new Error('err.notGridcraft');
  if (!Number.isInteger(d.version) || d.version < 1) throw new Error('err.notGridcraft');
  if (d.version > DOC_VERSION) throw new Error('err.docTooNew');
  if (d.version === 1) d = migrate1(d);
  const styles = (Array.isArray(d.styles) ? d.styles : [{}]).slice(0, 65000).map(sanitizeStyle);
  if (!styles.length) styles.push({});
  styles[0] = {};
  const used = new Set();
  const sheets = (Array.isArray(d.sheets) ? d.sheets : []).slice(0, 500).filter((s) => s && typeof s === 'object').map((s, i) => sanitizeSheet(s, i, styles.length, used));
  const names = (Array.isArray(d.names) ? d.names : []).slice(0, 2000)
    .filter((n) => n && typeof n.name === 'string' && /^[\p{L}_\\][\p{L}\p{N}_.]{0,254}$/u.test(n.name) && !parseA1(n.name) && typeof n.ref === 'string' && n.ref.length < 500)
    .map((n) => ({ name: n.name, ref: n.ref }));
  return Workbook.fromJSON({ styles, sheets, names, nextId: int(d.nextId, 1, 1e9) ? d.nextId : 1 });
}

/** Workbook → 可 JSON 序列化的文档对象 */
export function serializeDoc(wb, extra = {}) { return { ...wb.toJSON(), ...extra, format: 'gridcraft', version: DOC_VERSION }; }

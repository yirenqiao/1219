// 数据工具：筛选、条件格式、数据验证（纯逻辑，界面与测试共用）
import { formatValue } from './numfmt.js';
import { isErr, compare } from './values.js';
import { parseNumeric } from './parseinput.js';
import { parseRangeA1 } from './refs.js';
import { compareCells } from './commands.js';

// ---------------------------------------------------------------- 条件判断（筛选与条件格式共用）
/** op: eq neq gt gte lt lte between nbetween contains ncontains begins ends empty nempty */
export function testCond(op, v, a, b) {
  const s = v === null ? '' : isErr(v) ? v.e : String(v);
  const num = (x) => (typeof x === 'number' ? x : typeof x === 'string' ? parseNumeric(x) : null);
  const na = num(a), nb = num(b);
  switch (op) {
    case 'empty': return v === null || v === '';
    case 'nempty': return !(v === null || v === '');
    case 'contains': return s.toLowerCase().includes(String(a ?? '').toLowerCase());
    case 'ncontains': return !s.toLowerCase().includes(String(a ?? '').toLowerCase());
    case 'begins': return s.toLowerCase().startsWith(String(a ?? '').toLowerCase());
    case 'ends': return s.toLowerCase().endsWith(String(a ?? '').toLowerCase());
    case 'eq': return na !== null && typeof v === 'number' ? compare(v, na) === 0 : s.toLowerCase() === String(a ?? '').toLowerCase();
    case 'neq': return !testCond('eq', v, a);
    default: break;
  }
  if (typeof v !== 'number' || na === null) return false;
  switch (op) {
    case 'gt': return v > na;
    case 'gte': return v >= na;
    case 'lt': return v < na;
    case 'lte': return v <= na;
    case 'between': return nb !== null && v >= Math.min(na, nb) && v <= Math.max(na, nb);
    case 'nbetween': return nb !== null && !(v >= Math.min(na, nb) && v <= Math.max(na, nb));
    default: return false;
  }
}

// ---------------------------------------------------------------- 筛选
/** 单元格显示文本（筛选值列表、查找等使用） */
export function displayText(wb, sh, r, c, loc) {
  const v = sh.valueAt(r, c);
  if (v === null) return '';
  return formatValue(v, (wb.styles[sh.styleAt(r, c)] || {}).nf, loc).text;
}
/** 计算筛选后应隐藏的行集合。filter = {range, cols:{列号:{values?:[], cond?:{op,a,b}}}} */
export function filterHiddenRows(wb, sh, loc) {
  const f = sh.filter, hidden = new Set();
  if (!f) return hidden;
  const cols = Object.entries(f.cols || {}).map(([c, crit]) => [Number(c), crit, crit.values ? new Set(crit.values) : null]);
  if (!cols.length) return hidden;
  const last = Math.min(f.range.r2, sh.extent().rows - 1);
  for (let r = f.range.r1 + 1; r <= last; r++) {
    for (const [c, crit, set] of cols) {
      if (set && !set.has(displayText(wb, sh, r, c, loc))) { hidden.add(r); break; }
      if (crit.cond && !testCond(crit.cond.op, sh.valueAt(r, c), crit.cond.a, crit.cond.b)) { hidden.add(r); break; }
    }
  }
  return hidden;
}
/** 列中不重复的显示值（排序后，最多 limit 个） */
export function distinctValues(wb, sh, range, c, loc, limit = 5000) {
  const seen = new Map();
  const last = Math.min(range.r2, sh.extent().rows - 1);
  for (let r = range.r1 + 1; r <= last && seen.size < limit; r++) {
    const t = displayText(wb, sh, r, c, loc);
    if (!seen.has(t)) seen.set(t, sh.valueAt(r, c));
  }
  return [...seen.entries()].sort((x, y) => compareCells(x[1], y[1])).map((e) => e[0]);
}

// ---------------------------------------------------------------- 条件格式
function hexToRgb(h) { const n = parseInt(h.replace('#', ''), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
export function mixColor(a, b, t) {
  const x = hexToRgb(a), y = hexToRgb(b);
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
}
/** 规则覆盖区域的统计量（最小/最大/排序数组/计数），供色阶、数据条、前 N、重复值使用 */
export function cfStats(sh, rule) {
  const nums = []; const counts = new Map();
  const e = sh.extent();
  for (const g of rule.ranges) {
    const r2 = Math.min(g.r2, e.rows - 1), c2 = Math.min(g.c2, e.cols - 1);
    for (let r = g.r1; r <= r2; r++) for (let c = g.c1; c <= c2; c++) {
      const v = sh.valueAt(r, c);
      if (typeof v === 'number') nums.push(v);
      if (v !== null && !isErr(v)) { const k = typeof v === 'string' ? v.toLowerCase() : v; counts.set(k, (counts.get(k) || 0) + 1); }
    }
  }
  nums.sort((a, b) => a - b);
  return { min: nums[0], max: nums[nums.length - 1], nums, counts };
}
/**
 * 计算某个值在规则下的效果：{style:{fc,bg,b,i,…}} | {bg} | {bar: 0..1, color} | null
 * rule.type: cell(op,a,b) | text(op,a) | top(n,bottom) | dup | scale(min,mid?,max 颜色) | bar(color)
 */
export function cfEval(rule, v, stats) {
  switch (rule.type) {
    case 'cell': case 'text': return testCond(rule.op, v, rule.a, rule.b) ? { style: rule.style } : null;
    case 'dup': { if (v === null || isErr(v)) return null; const k = typeof v === 'string' ? v.toLowerCase() : v; return (stats.counts.get(k) || 0) > 1 ? { style: rule.style } : null; }
    case 'top': {
      if (typeof v !== 'number' || !stats.nums.length) return null;
      const n = Math.max(1, Math.min(stats.nums.length, Math.floor(rule.n || 10)));
      const th = rule.bottom ? stats.nums[n - 1] : stats.nums[stats.nums.length - n];
      return (rule.bottom ? v <= th : v >= th) ? { style: rule.style } : null;
    }
    case 'scale': {
      if (typeof v !== 'number' || stats.min === undefined) return null;
      const t = stats.max === stats.min ? 0.5 : (v - stats.min) / (stats.max - stats.min);
      if (rule.mid) return { bg: t < 0.5 ? mixColor(rule.min, rule.mid, t * 2) : mixColor(rule.mid, rule.max, (t - 0.5) * 2) };
      return { bg: mixColor(rule.min, rule.max, t) };
    }
    case 'bar': {
      if (typeof v !== 'number' || stats.max === undefined) return null;
      const lo = Math.min(0, stats.min), hi = Math.max(0, stats.max);
      return { bar: hi === lo ? 0 : Math.max(0, Math.min(1, (v - lo) / (hi - lo))), color: rule.color };
    }
    default: return null;
  }
}

// ---------------------------------------------------------------- 数据验证
/** 找到覆盖单元格的验证规则 */
export function validationAt(sh, r, c) {
  for (const v of sh.validations) for (const g of v.ranges) if (r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2) return v;
  return null;
}
/** 列表型验证的候选项（来源可以是逗号分隔文本或 =区域） */
export function validationList(wb, sh, rule, loc) {
  const src = String(rule.source || '');
  if (src[0] === '=') {
    const g = parseRangeA1(src.slice(1));
    if (!g) return [];
    const s2 = g.sheet !== undefined ? wb.sheetByName(g.sheet) : sh;
    if (!s2) return [];
    const out = [];
    const e = s2.extent();
    for (let r = g.r1; r <= Math.min(g.r2, e.rows - 1) && out.length < 2000; r++) for (let c = g.c1; c <= Math.min(g.c2, e.cols - 1); c++) {
      const t = displayText(wb, s2, r, c, loc);
      if (t !== '') out.push(t);
    }
    return out;
  }
  return src.split(',').map((x) => x.trim()).filter((x) => x !== '');
}
/**
 * 校验即将写入的值。rule.type: list | number(op,a,b,integer) | length(op,a,b) | custom(formula)
 * evalFormula(text) 用于自定义公式（由调用方在目标单元格上下文中求值）。返回 true 表示通过。
 */
export function validateValue(wb, sh, rule, v, text, loc, evalFormula) {
  if (v === null || v === '') return rule.allowBlank !== false;
  switch (rule.type) {
    case 'list': { const t = String(text).toLowerCase(); return validationList(wb, sh, rule, loc).some((x) => x.toLowerCase() === t); }
    case 'number': if (typeof v !== 'number' || (rule.integer && !Number.isInteger(v))) return false; return testCond(rule.op || 'between', v, rule.a, rule.b);
    case 'length': return testCond(rule.op || 'lte', Array.from(String(text)).length, rule.a, rule.b);
    case 'custom': { const res = evalFormula(rule.formula); return res === true || (typeof res === 'number' && res !== 0); }
    default: return true;
  }
}

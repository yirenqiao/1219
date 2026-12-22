// 引用改写：插入/删除行列、复制（相对平移）、移动、工作表改名/删除时调整公式文本与区域对象
import { tokenize, tokensToText } from './formula/lexer.js';
import { MAX_ROWS, MAX_COLS } from './refs.js';

/** 通用改写：对每个引用记号调用 fn(tok)（可就地修改或标记 tok.dead），返回新公式文本（含前导 =） */
export function rewriteRefs(text, fn) {
  if (text.indexOf('!') < 0 && !/[A-Za-z$]\$?\d|\d:\$?\d|[A-Za-z]:\$?[A-Za-z]/.test(text)) return text;
  let toks;
  const body = text[0] === '=' ? text.slice(1) : text;
  try { toks = tokenize(body, true); } catch { return text; }
  let changed = false;
  for (const t of toks) if (t.t === 'ref' && fn(t)) changed = true;
  return changed ? (text[0] === '=' ? '=' : '') + tokensToText(toks) : text;
}

/** 插入后的区域（at 位于区域内部则扩展） */
export function insRange(g, k, at, n) {
  const o = { ...g };
  if (k === 'row') { if (g.r1 >= at) o.r1 += n; if (g.r2 >= at) o.r2 += n; if (o.r2 >= MAX_ROWS) { if (o.r1 >= MAX_ROWS) return null; o.r2 = MAX_ROWS - 1; } }
  else { if (g.c1 >= at) o.c1 += n; if (g.c2 >= at) o.c2 += n; if (o.c2 >= MAX_COLS) { if (o.c1 >= MAX_COLS) return null; o.c2 = MAX_COLS - 1; } }
  return o;
}

/** 删除后的区域（完全落在被删范围内返回 null） */
export function delRange(g, k, at, n) {
  const o = { ...g };
  const end = at + n;
  const a = k === 'row' ? 'r1' : 'c1', b = k === 'row' ? 'r2' : 'c2';
  if (g[a] >= at && g[b] < end) return null;
  o[a] = g[a] < at ? g[a] : (g[a] >= end ? g[a] - n : at);
  o[b] = g[b] < at ? g[b] : (g[b] >= end ? g[b] - n : at - 1);
  return o;
}

const isTarget = (t, selfIsTarget, targetLower) => (t.sheet === undefined ? selfIsTarget : t.sheet.toLowerCase() === targetLower);

/** 行列插入/删除时改写公式 */
export function structAdjust(text, selfIsTarget, targetLower, k, at, n, del) {
  return rewriteRefs(text, (t) => {
    if (!isTarget(t, selfIsTarget, targetLower)) return false;
    if ((k === 'row' && t.k === 'cols') || (k === 'col' && t.k === 'rows')) return false;
    const g = del ? delRange(t, k, at, n) : insRange(t, k, at, n);
    if (!g) { t.dead = true; return true; }
    if (g.r1 === t.r1 && g.r2 === t.r2 && g.c1 === t.c1 && g.c2 === t.c2) return false;
    // 单格引用被挤出表格范围
    if (t.k === 'cell' && (g.r1 !== g.r2 || g.c1 !== g.c2)) { t.dead = true; return true; }
    t.r1 = g.r1; t.r2 = g.r2; t.c1 = g.c1; t.c2 = g.c2;
    return true;
  });
}

/** 复制语义：相对引用平移 (dr, dc)，越界变 #REF! */
export function shiftFormula(text, dr, dc) {
  if (!dr && !dc) return text;
  return rewriteRefs(text, (t) => {
    let ch = false;
    if (dc && t.k !== 'rows') {
      if (!t.a[0]) { t.c1 += dc; ch = true; }
      if (!t.a[2]) { t.c2 += dc; ch = true; }
    }
    if (dr && t.k !== 'cols') {
      if (!t.a[1]) { t.r1 += dr; ch = true; }
      if (!t.a[3]) { t.r2 += dr; ch = true; }
    }
    if (!ch) return false;
    if (t.r1 < 0 || t.c1 < 0 || t.r2 < 0 || t.c2 < 0 || t.r1 >= MAX_ROWS || t.r2 >= MAX_ROWS || t.c1 >= MAX_COLS || t.c2 >= MAX_COLS) { t.dead = true; return true; }
    if (t.r1 > t.r2) { [t.r1, t.r2] = [t.r2, t.r1]; [t.a[1], t.a[3]] = [t.a[3], t.a[1]]; }
    if (t.c1 > t.c2) { [t.c1, t.c2] = [t.c2, t.c1]; [t.a[0], t.a[2]] = [t.a[2], t.a[0]]; }
    return true;
  });
}

/** 移动语义：完全位于被移动区域 src 内的引用跟随平移（不论绝对/相对） */
export function moveAdjust(text, selfIsTarget, targetLower, src, dr, dc) {
  return rewriteRefs(text, (t) => {
    if (!isTarget(t, selfIsTarget, targetLower) || t.k === 'cols' || t.k === 'rows') return false;
    if (t.r1 < src.r1 || t.r2 > src.r2 || t.c1 < src.c1 || t.c2 > src.c2) return false;
    t.r1 += dr; t.r2 += dr; t.c1 += dc; t.c2 += dc;
    if (t.r1 < 0 || t.c1 < 0 || t.r2 >= MAX_ROWS || t.c2 >= MAX_COLS) t.dead = true;
    return true;
  });
}

export function renameSheetRefs(text, oldLower, newName) {
  if (text.indexOf('!') < 0) return text;
  return rewriteRefs(text, (t) => {
    if (t.sheet === undefined || t.sheet.toLowerCase() !== oldLower) return false;
    t.sheet = newName; return true;
  });
}

export function killSheetRefs(text, nameLower) {
  if (text.indexOf('!') < 0) return text;
  return rewriteRefs(text, (t) => {
    if (t.sheet === undefined || t.sheet.toLowerCase() !== nameLower) return false;
    t.dead = true; return true;
  });
}

/** 给未带表名的引用补上表名（跨表移动/命名区域用） */
export function qualifyRefs(text, sheetName) {
  return rewriteRefs(text, (t) => { if (t.sheet !== undefined) return false; t.sheet = sheetName; return true; });
}

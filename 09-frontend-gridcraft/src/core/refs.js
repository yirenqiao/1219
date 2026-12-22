// 单元格引用工具：列字母与索引互转、A1 文本解析与生成（全部 0 基坐标）
export const MAX_ROWS = 1048576;
export const MAX_COLS = 16384;

/** 列索引 → 列字母（0 → A） */
export function colName(c) {
  let s = '';
  c += 1;
  while (c > 0) {
    const m = (c - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    c = (c - m - 1) / 26;
  }
  return s;
}

/** 列字母 → 列索引（A → 0） */
export function colIndex(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) n = n * 26 + ((s.charCodeAt(i) & 0xdf) - 64);
  return n - 1;
}

export function cellName(r, c, absR = false, absC = false) {
  return (absC ? '$' : '') + colName(c) + (absR ? '$' : '') + (r + 1);
}

/** 工作表名在公式中是否需要加引号 */
export function quoteSheet(name) {
  if (/^[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_.\u0080-\uFFFF]*$/.test(name) && !/^[A-Za-z]{1,3}\d+$/.test(name)) return name;
  return "'" + name.replace(/'/g, "''") + "'";
}

/** 区域 → 文本（整列/整行自动识别） */
export function rangeName(g, sheetName) {
  let s;
  if (g.r1 === 0 && g.r2 >= MAX_ROWS - 1) s = colName(g.c1) + ':' + colName(g.c2);
  else if (g.c1 === 0 && g.c2 >= MAX_COLS - 1) s = (g.r1 + 1) + ':' + (g.r2 + 1);
  else if (g.r1 === g.r2 && g.c1 === g.c2) s = cellName(g.r1, g.c1);
  else s = cellName(g.r1, g.c1) + ':' + cellName(g.r2, g.c2);
  return sheetName ? quoteSheet(sheetName) + '!' + s : s;
}

const CELL_RE = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/;

/** 解析 "A1" → {r,c}，非法返回 null */
export function parseA1(str) {
  const m = CELL_RE.exec(str.trim());
  if (!m) return null;
  const c = colIndex(m[1]), r = Number(m[2]) - 1;
  if (c >= MAX_COLS || r < 0 || r >= MAX_ROWS) return null;
  return { r, c };
}

/** 解析 "Sheet1!A1:B2" / "A:B" / "1:3" / "A1" → {sheet?, r1,c1,r2,c2}，非法返回 null */
export function parseRangeA1(str) {
  let s = String(str).trim(), sheet;
  const m = /^(?:'((?:[^']|'')+)'|([^'!:]+))!(.*)$/.exec(s);
  if (m) { sheet = m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2]; s = m[3]; }
  s = s.replace(/\$/g, '');
  let r1, c1, r2, c2, mm;
  if ((mm = /^([A-Za-z]{1,3})(\d{1,7})(?::([A-Za-z]{1,3})(\d{1,7}))?$/.exec(s))) {
    c1 = colIndex(mm[1]); r1 = Number(mm[2]) - 1;
    c2 = mm[3] ? colIndex(mm[3]) : c1; r2 = mm[4] ? Number(mm[4]) - 1 : r1;
  } else if ((mm = /^([A-Za-z]{1,3}):([A-Za-z]{1,3})$/.exec(s))) {
    c1 = colIndex(mm[1]); c2 = colIndex(mm[2]); r1 = 0; r2 = MAX_ROWS - 1;
  } else if ((mm = /^(\d{1,7}):(\d{1,7})$/.exec(s))) {
    r1 = Number(mm[1]) - 1; r2 = Number(mm[2]) - 1; c1 = 0; c2 = MAX_COLS - 1;
  } else return null;
  if (r1 > r2) [r1, r2] = [r2, r1];
  if (c1 > c2) [c1, c2] = [c2, c1];
  if (r1 < 0 || r2 >= MAX_ROWS || c2 >= MAX_COLS) return null;
  return { sheet, r1, c1, r2, c2 };
}

export const normRange = (a) => ({
  r1: Math.min(a.r1, a.r2), c1: Math.min(a.c1, a.c2), r2: Math.max(a.r1, a.r2), c2: Math.max(a.c1, a.c2),
});
export const inRange = (g, r, c) => r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2;
export const rangesIntersect = (a, b) => a.r1 <= b.r2 && a.r2 >= b.r1 && a.c1 <= b.c2 && a.c2 >= b.c1;

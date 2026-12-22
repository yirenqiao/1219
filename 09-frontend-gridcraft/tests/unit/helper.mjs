// 测试辅助：构造工作簿 + 引擎，并提供便捷的写入/读取函数
import { Workbook, applyOp } from '../../src/core/model.js';
import { Engine } from '../../src/core/formula/engine.js';
import { parseA1 } from '../../src/core/refs.js';
import { setParseLocale } from '../../src/core/parseinput.js';

export function makeBook(locale = 'en') {
  setParseLocale(locale);
  const wb = new Workbook();
  const sh = wb.addSheet('Sheet1');
  const eng = new Engine(wb, locale);
  eng.ctx.now = new Date(2024, 5, 15, 12, 30, 0); // 固定“现在”，让 TODAY/NOW 可测
  const api = {
    wb, sh, eng,
    /** set('A1', 值 | '=公式', sheet?) */
    set(addr, v, sheet = sh) {
      const { r, c } = parseA1(addr);
      const slot = typeof v === 'string' && v[0] === '=' && v.length > 1 ? { f: v } : v;
      applyOp(wb, { t: 'block', sh: sheet.id, r, c, h: 1, w: 1, d: [slot] }, false);
    },
    get(addr, sheet = sh) { eng.recalc(); const { r, c } = parseA1(addr); const v = sheet.valueAt(r, c); return v && v.e ? v.e : v; },
    /** 在 Z99 临时计算一个公式 */
    calc(f) { api.set('Z99', f); const v = api.get('Z99'); return v; },
  };
  return api;
}

export function near(a, b, eps = 1e-9) {
  if (typeof a !== 'number' || typeof b !== 'number') return a === b;
  return Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));
}

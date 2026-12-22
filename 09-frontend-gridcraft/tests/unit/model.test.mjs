// 模型与历史：撤销/重做不变量（带种子的随机操作序列）、命令语义、文档格式、布局
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBook } from './helper.mjs';
import { Workbook, applyOp } from '../../src/core/model.js';
import { History } from '../../src/core/history.js';
import * as C from '../../src/core/commands.js';
import { parseDoc, serializeDoc, sanitizeStyle } from '../../src/core/docformat.js';
import { Axis } from '../../src/core/layout.js';
import { makeFiller } from '../../src/core/fill.js';
import { filterHiddenRows, cfEval, cfStats, validateValue, testCond } from '../../src/core/datatools.js';
import { ymdToSerial } from '../../src/core/dates.js';

/** 可复现的伪随机数 */
function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// 样式表与 nextId 只增不减（撤销不回收），比较时排除
const snapshot = (b) => { b.eng.recalc(); const j = b.wb.toJSON(); delete j.styles; delete j.nextId; return JSON.stringify(j); };

function randomOp(b, h, rnd) {
  const wb = b.wb;
  const sh = wb.sheets[Math.floor(rnd() * wb.sheets.length)];
  const R = () => Math.floor(rnd() * 12), Cc = () => Math.floor(rnd() * 8);
  const rg = () => { const r1 = R(), c1 = Cc(); return { r1, c1, r2: r1 + Math.floor(rnd() * 4), c2: c1 + Math.floor(rnd() * 3) }; };
  const inputs = ['1', '2.5', 'abc', '=A1+B2', '=SUM(A1:C3)', '2024-01-05', '50%', 'TRUE', '', '=SEQUENCE(2,2)', '=Sheet1!A1*2', "'007", '=IF(A1>1,"x",B1)', '=A1:A2'];
  const k = Math.floor(rnd() * 22);
  try {
    h.run('op' + k, (tx) => {
      switch (k) {
        case 0: case 1: case 2: case 3: C.setInput(tx, sh, R(), Cc(), inputs[Math.floor(rnd() * inputs.length)], 'en'); break;
        case 4: C.clearRanges(tx, sh, [rg()], ['contents', 'formats', 'all'][Math.floor(rnd() * 3)]); break;
        case 5: C.styleRanges(tx, sh, [rg()], { b: rnd() < 0.5 ? true : null, bg: rnd() < 0.5 ? '#ff0000' : null, nf: rnd() < 0.3 ? '0.00' : null }); break;
        case 6: C.insertAxis(tx, sh, rnd() < 0.5 ? 'row' : 'col', Math.floor(rnd() * 8), 1 + Math.floor(rnd() * 2)); break;
        case 7: C.deleteAxis(tx, sh, rnd() < 0.5 ? 'row' : 'col', Math.floor(rnd() * 8), 1 + Math.floor(rnd() * 2)); break;
        case 8: C.mergeRange(tx, sh, rg()); break;
        case 9: C.unmergeRange(tx, sh, rg()); break;
        case 10: { const src = rg(); const slots = []; for (let r = src.r1; r <= src.r2; r++) for (let c = src.c1; c <= src.c2; c++) slots.push(sh.get(r, c) ?? null); C.paste(tx, sh, { r1: R(), c1: Cc(), r2: 0, c2: 0 }, { h: src.r2 - src.r1 + 1, w: src.c2 - src.c1 + 1, slots, srcR: src.r1, srcC: src.c1 }, { mode: ['all', 'values', 'formats'][Math.floor(rnd() * 3)], transpose: rnd() < 0.2 }); break; }
        case 11: { const s = rg(); C.fillRange(tx, sh, s, { ...s, r2: s.r2 + 3 }); break; }
        case 12: C.sortRange(tx, sh, { r1: 0, c1: 0, r2: 10, c2: 6 }, [{ col: Cc(), desc: rnd() < 0.5 }], rnd() < 0.5); break;
        case 13: C.resizeAxis(tx, sh, rnd() < 0.5 ? 'row' : 'col', [R()], 20 + Math.floor(rnd() * 100)); break;
        case 14: C.hideAxis(tx, sh, 'row', R(), R() + 1, rnd() < 0.5); break;
        case 15: C.addSheet(tx, 'S'); break;
        case 16: if (wb.sheets.length > 1) C.deleteSheet(tx, sh); break;
        case 17: C.renameSheet(tx, sh, 'N' + Math.floor(rnd() * 5)); break;
        case 18: C.setNote(tx, sh, R(), Cc(), rnd() < 0.5 ? 'note' : ''); break;
        case 19: { const s = rg(); C.moveRange(tx, sh, s, sh, R(), Cc()); break; }
        case 20: C.borderRanges(tx, sh, [rg()], ['all', 'outer', 'none'][Math.floor(rnd() * 3)], 'thin #000000'); break;
        default: C.setNames(tx, [['N1', 'Sheet1!$A$1:$B$2']]); break;
      }
    });
  } catch (err) { if (!(err instanceof C.UserError)) throw err; }
}

for (const seed of [1, 7, 42, 1234, 98765, 20240615]) {
  test(`随机操作 250 步后全部撤销 → 与初始状态完全一致（seed=${seed}）`, () => {
    const b = makeBook();
    const h = new History(b.wb);
    h.run('init', (tx) => { for (let r = 0; r < 6; r++) for (let c = 0; c < 4; c++) C.setInput(tx, b.sh, r, c, String(r * 4 + c), 'en'); });
    h.clear();
    const start = snapshot(b);
    const rnd = rng(seed);
    const snaps = [];
    for (let i = 0; i < 250; i++) { randomOp(b, h, rnd); if (i % 50 === 49) snaps.push([h.undoStack.length, snapshot(b)]); }
    const end = snapshot(b);
    const n = h.undoStack.length;
    // 撤销到各检查点时状态一致
    for (let k = snaps.length - 1; k >= 0; k--) { while (h.undoStack.length > snaps[k][0]) h.undo(); assert.equal(snapshot(b), snaps[k][1], `检查点 ${k}`); }
    while (h.canUndo) h.undo();
    assert.equal(snapshot(b), start);
    // 全部重做 → 回到终态
    while (h.canRedo) h.redo();
    assert.equal(h.undoStack.length, n);
    assert.equal(snapshot(b), end);
    while (h.canUndo) h.undo();
    assert.equal(snapshot(b), start);
  });
}

test('主副本一致性：同一 op 序列在镜像工作簿上重放得到相同状态', () => {
  const b = makeBook();
  const mirror = Workbook.fromJSON(b.wb.toJSON());
  const h = new History(b.wb, (ops) => { for (const op of structuredClone(ops)) applyOp(mirror, op, false); });
  const rnd = rng(555);
  for (let i = 0; i < 300; i++) { randomOp(b, h, rnd); if (rnd() < 0.2) h.undo(); if (rnd() < 0.1) h.redo(); }
  const strip = (j) => JSON.stringify(j, (k, v) => (k === 'c' ? undefined : v));
  assert.equal(strip(mirror.toJSON()), strip(b.wb.toJSON()));
});

test('事务中途失败会回滚', () => {
  const b = makeBook();
  const h = new History(b.wb);
  b.set('A1', 1);
  const before = snapshot(b);
  assert.throws(() => h.run('x', (tx) => { C.setInput(tx, b.sh, 0, 0, '99', 'en'); C.setInput(tx, b.sh, 5, 5, 'x', 'en'); throw new C.UserError('err.test'); }));
  assert.equal(snapshot(b), before); assert.equal(h.canUndo, false);
});

test('样式：整列样式 + 单元格覆盖 + 清除格式', () => {
  const b = makeBook();
  const h = new History(b.wb);
  h.run('a', (tx) => { C.setInput(tx, b.sh, 0, 0, '1', 'en'); C.styleRanges(tx, b.sh, [{ r1: 0, c1: 0, r2: 1048575, c2: 0 }], { b: true }); });
  assert.equal(b.wb.styles[b.sh.styleAt(500000, 0)].b, true); assert.equal(b.wb.styles[b.sh.styleAt(0, 0)].b, true);
  h.run('b', (tx) => C.styleRanges(tx, b.sh, [{ r1: 0, c1: 0, r2: 0, c2: 0 }], { i: true, b: null }));
  assert.deepEqual(b.wb.styles[b.sh.styleAt(0, 0)], { i: true }); assert.equal(b.wb.styles[b.sh.styleAt(1, 0)].b, true);
  h.run('c', (tx) => C.clearRanges(tx, b.sh, [{ r1: 0, c1: 0, r2: 1048575, c2: 0 }], 'formats'));
  assert.equal(b.sh.styleAt(0, 0), 0); assert.equal(b.sh.styleAt(9, 0), 0); assert.equal(b.sh.valueAt(0, 0), 1);
  h.undo(); h.undo(); h.undo();
  assert.equal(b.sh.styleAt(3, 0), 0);
});

test('输入自动套用格式；已有格式不被覆盖', () => {
  const b = makeBook();
  const h = new History(b.wb);
  h.run('a', (tx) => { C.setInput(tx, b.sh, 0, 0, '2024-03-05', 'en'); C.setInput(tx, b.sh, 1, 0, '50%', 'en'); });
  assert.equal(b.wb.styles[b.sh.styleAt(0, 0)].nf, '@date'); assert.equal(b.wb.styles[b.sh.styleAt(1, 0)].nf, '0%');
  h.run('b', (tx) => C.setInput(tx, b.sh, 1, 0, '7', 'en'));
  assert.equal(b.wb.styles[b.sh.styleAt(1, 0)].nf, '0%'); assert.equal(b.sh.valueAt(1, 0), 7);
});

test('粘贴：平铺、转置、仅值、公式平移', () => {
  const b = makeBook();
  const h = new History(b.wb);
  h.run('a', (tx) => { C.setInput(tx, b.sh, 0, 0, '1', 'en'); C.setInput(tx, b.sh, 0, 1, '=A1*10', 'en'); });
  b.eng.recalc();
  const clip = { h: 1, w: 2, slots: [b.sh.get(0, 0), b.sh.get(0, 1)], srcR: 0, srcC: 0 };
  h.run('p', (tx) => C.paste(tx, b.sh, { r1: 2, c1: 0, r2: 4, c2: 1 }, clip));
  assert.equal(b.sh.get(4, 1).f, '=A5*10'); assert.equal(b.get('B5'), 10);
  h.run('v', (tx) => C.paste(tx, b.sh, { r1: 6, c1: 0, r2: 6, c2: 0 }, clip, { mode: 'values' }));
  assert.equal(b.sh.get(6, 1), 10);
  h.run('t', (tx) => C.paste(tx, b.sh, { r1: 8, c1: 3, r2: 8, c2: 3 }, clip, { transpose: true }));
  assert.equal(b.sh.get(8, 3), 1); assert.equal(b.sh.get(9, 3).f, '=C10*10');
  assert.throws(() => h.run('x', (tx) => C.paste(tx, b.sh, { r1: 1048575, c1: 0, r2: 1048575, c2: 0 }, { h: 2, w: 1, slots: [1, 2] })), /err.pasteOutOfBounds/);
});

test('粘贴 100 万单元格并撤销', () => {
  const b = makeBook();
  const h = new History(b.wb);
  const slots = new Array(1000000);
  for (let i = 0; i < slots.length; i++) slots[i] = i;
  const t0 = performance.now();
  h.run('big', (tx) => C.paste(tx, b.sh, { r1: 0, c1: 0, r2: 0, c2: 0 }, { h: 10000, w: 100, slots }));
  assert.equal(b.sh.get(9999, 99), 999999);
  h.undo();
  assert.equal(b.sh.get(9999, 99), undefined);
  assert.ok(performance.now() - t0 < 15000);
});

test('填充序列：数字、日期、文本后缀、三种语言的星期与月份', () => {
  const seq = (vals, n, isDate) => { const f = makeFiller(vals, isDate); return Array.from({ length: n }, (_, k) => { const r = f(vals.length + k); return r.copy !== undefined ? vals[r.copy] : r.v; }); };
  assert.deepEqual(seq([1, 2], 3), [3, 4, 5]); assert.deepEqual(seq([10, 7], 2), [4, 1]); assert.deepEqual(seq([5], 2), [5, 5]); assert.deepEqual(seq([1, 2, 4], 3), [1, 2, 4]);
  assert.deepEqual(seq([0.1, 0.2], 2), [0.3, 0.4]);
  const d = ymdToSerial(2024, 1, 30);
  assert.deepEqual(seq([d], 2, true), [d + 1, d + 2]); assert.deepEqual(seq([d, d + 7], 1, true), [d + 14]);
  assert.deepEqual(seq(['Item 1'], 2), ['Item 2', 'Item 3']); assert.deepEqual(seq(['Q01', 'Q03'], 2), ['Q05', 'Q07']); assert.deepEqual(seq(['a', 'b'], 3), ['a', 'b', 'a']);
  assert.deepEqual(seq(['Mon'], 3), ['Tue', 'Wed', 'Thu']); assert.deepEqual(seq(['Saturday'], 2), ['Sunday', 'Monday']); assert.deepEqual(seq(['Jan', 'Mar'], 2), ['May', 'Jul']); assert.deepEqual(seq(['MON'], 1), ['TUE']);
  assert.deepEqual(seq(['星期五'], 3), ['星期六', '星期日', '星期一']); assert.deepEqual(seq(['周一'], 2), ['周二', '周三']); assert.deepEqual(seq(['十二月'], 1), ['一月']); assert.deepEqual(seq(['11月'], 2), ['12月', '1月']);
  assert.deepEqual(seq(['月曜日'], 2), ['火曜日', '水曜日']); assert.deepEqual(seq(['土'], 2), ['日', '月']); assert.deepEqual(seq(['December'], 1), ['January']);
  const f = makeFiller([3, 4]); assert.equal(f(-1).v, 2); assert.equal(f(-2).v, 1);
});

test('填充命令：公式平移、样式跟随、向上填充', () => {
  const b = makeBook();
  const h = new History(b.wb);
  h.run('a', (tx) => { C.setInput(tx, b.sh, 5, 0, '1', 'en'); C.setInput(tx, b.sh, 6, 0, '2', 'en'); C.setInput(tx, b.sh, 5, 1, '=A6*2', 'en'); C.setInput(tx, b.sh, 6, 1, '=A7*2', 'en'); C.styleRanges(tx, b.sh, [{ r1: 5, c1: 0, r2: 5, c2: 0 }], { b: true }); });
  h.run('f', (tx) => C.fillRange(tx, b.sh, { r1: 5, c1: 0, r2: 6, c2: 1 }, { r1: 5, c1: 0, r2: 9, c2: 1 }));
  assert.equal(b.sh.valueAt(9, 0), 5); assert.equal(b.sh.get(9, 1).f, '=A10*2'); assert.equal(b.get('B10'), 10);
  assert.equal(b.wb.styles[b.sh.styleAt(7, 0)].b, true); assert.equal(b.sh.styleAt(8, 0), 0);
  h.run('u', (tx) => C.fillRange(tx, b.sh, { r1: 5, c1: 0, r2: 6, c2: 0 }, { r1: 3, c1: 0, r2: 6, c2: 0 }));
  assert.equal(b.sh.valueAt(3, 0), -1); assert.equal(b.sh.valueAt(4, 0), 0);
  h.run('r', (tx) => C.fillRange(tx, b.sh, { r1: 5, c1: 0, r2: 5, c2: 1 }, { r1: 5, c1: 0, r2: 5, c2: 3 }));
  assert.equal(b.sh.get(5, 3).f, '=C6*2');
});

test('合并单元格保留左上角值', () => {
  const b = makeBook();
  const h = new History(b.wb);
  h.run('a', (tx) => { C.setInput(tx, b.sh, 0, 1, 'keep', 'en'); C.setInput(tx, b.sh, 1, 0, 'drop', 'en'); C.mergeRange(tx, b.sh, { r1: 0, c1: 0, r2: 1, c2: 1 }); });
  assert.equal(b.sh.valueAt(0, 0), 'keep'); assert.equal(b.sh.valueAt(0, 1), null); assert.equal(b.sh.valueAt(1, 0), null);
  assert.deepEqual(b.sh.mergeAt(1, 1), { r1: 0, c1: 0, r2: 1, c2: 1 });
  h.run('b', (tx) => C.unmergeRange(tx, b.sh, { r1: 0, c1: 0, r2: 0, c2: 0 }));
  assert.equal(b.sh.mergeAt(1, 1), null);
});

test('筛选、条件格式、数据验证', () => {
  const b = makeBook();
  [['name', 'n'], ['a', 5], ['b', 15], ['a', 25], ['c', '']].forEach((row, r) => row.forEach((v, c) => b.set(String.fromCharCode(65 + c) + (r + 1), v)));
  b.sh.filter = { range: { r1: 0, c1: 0, r2: 4, c2: 1 }, cols: { 0: { values: ['a', 'c'] }, 1: { cond: { op: 'gt', a: 10 } } } };
  assert.deepEqual([...filterHiddenRows(b.wb, b.sh, 'en')], [1, 2, 4]);
  b.sh.filter.cols = { 1: { cond: { op: 'empty' } } };
  assert.deepEqual([...filterHiddenRows(b.wb, b.sh, 'en')], [1, 2, 3]);
  const rule = { type: 'scale', min: '#ff0000', max: '#00ff00', ranges: [{ r1: 1, c1: 1, r2: 4, c2: 1 }] };
  const st = cfStats(b.sh, rule);
  assert.equal(st.min, 5); assert.equal(st.max, 25);
  assert.equal(cfEval(rule, 5, st).bg, '#ff0000'); assert.equal(cfEval(rule, 25, st).bg, '#00ff00'); assert.equal(cfEval(rule, 15, st).bg, '#808000');
  assert.equal(cfEval({ type: 'bar', color: '#0000ff' }, 15, st).bar, 0.6);
  assert.deepEqual(cfEval({ type: 'cell', op: 'between', a: 10, b: 20, style: { b: true } }, 15, st), { style: { b: true } });
  assert.equal(cfEval({ type: 'cell', op: 'gt', a: 10, style: {} }, 'x', st), null);
  assert.ok(cfEval({ type: 'top', n: 1, style: {} }, 25, st)); assert.equal(cfEval({ type: 'top', n: 1, style: {} }, 15, st), null);
  const st2 = cfStats(b.sh, { ranges: [{ r1: 1, c1: 0, r2: 4, c2: 0 }] });
  assert.ok(cfEval({ type: 'dup', style: {} }, 'A', st2)); assert.equal(cfEval({ type: 'dup', style: {} }, 'b', st2), null);
  assert.equal(testCond('contains', 'Hello', 'ELL'), true); assert.equal(testCond('begins', 'Hello', 'he'), true); assert.equal(testCond('neq', 5, 5), false);
  assert.equal(validateValue(b.wb, b.sh, { type: 'list', source: 'x, y ,z' }, 'Y', 'Y', 'en'), true);
  assert.equal(validateValue(b.wb, b.sh, { type: 'list', source: '=A2:A4' }, 'q', 'q', 'en'), false);
  assert.equal(validateValue(b.wb, b.sh, { type: 'list', source: '=A2:A4' }, 'b', 'b', 'en'), true);
  assert.equal(validateValue(b.wb, b.sh, { type: 'number', op: 'between', a: 1, b: 10 }, 11, '11', 'en'), false);
  assert.equal(validateValue(b.wb, b.sh, { type: 'number', op: 'between', a: 1, b: 10, integer: true }, 2.5, '2.5', 'en'), false);
  assert.equal(validateValue(b.wb, b.sh, { type: 'number', op: 'gte', a: 0 }, 'x', 'x', 'en'), false);
  assert.equal(validateValue(b.wb, b.sh, { type: 'custom', formula: '=1' }, 5, '5', 'en', () => true), true);
  assert.equal(validateValue(b.wb, b.sh, { type: 'list', source: 'x', allowBlank: false }, null, '', 'en'), false);
});

test('布局 Axis：位置换算、隐藏、百万行', () => {
  const sizes = new Map([[2, 50], [10, 5]]), hid = new Set([4, 5]);
  const ax = new Axis(1000000, 20, sizes, [hid]);
  assert.equal(ax.pos(0), 0); assert.equal(ax.pos(3), 90); assert.equal(ax.pos(6), 110); assert.equal(ax.pos(11), 195); assert.equal(ax.total, 1000000 * 20 + 30 - 40 - 15);
  assert.equal(ax.at(0), 0); assert.equal(ax.at(39), 1); assert.equal(ax.at(40), 2); assert.equal(ax.at(89), 2); assert.equal(ax.at(90), 3); assert.equal(ax.at(110), 6); assert.equal(ax.at(109), 3);
  assert.equal(ax.size(4), 0); assert.equal(ax.next(4, 1), 6); assert.equal(ax.next(5, -1), 3); assert.equal(ax.step(3, 1), 6);
  for (const i of [0, 1, 7, 11, 500, 999999]) assert.equal(ax.at(ax.pos(i)), i, 'idx ' + i);
  for (const i of [7, 500, 999999]) assert.equal(ax.at(ax.pos(i) + ax.size(i) - 1), i);
  assert.equal(ax.at(1e12), 999999);
  const big = new Set(); for (let i = 0; i < 500000; i++) big.add(i * 2);
  const ax2 = new Axis(1048576, 22, new Map(), [big]);
  assert.equal(ax2.pos(1000000), 500000 * 22 + 0); assert.equal(ax2.at(22 * 10), 21);
});

test('文档格式：往返、v1 迁移、过高版本、恶意内容净化', () => {
  const b = makeBook();
  const h = new History(b.wb);
  h.run('a', (tx) => { C.setInput(tx, b.sh, 0, 0, '=1+1', 'en'); C.setInput(tx, b.sh, 1, 1, 'テキスト', 'en'); C.styleRanges(tx, b.sh, [{ r1: 0, c1: 0, r2: 0, c2: 0 }], { b: true, fc: '#ff0000' }); C.setNote(tx, b.sh, 0, 0, 'n'); C.resizeAxis(tx, b.sh, 'col', [1], 150); });
  b.eng.recalc();
  const doc = JSON.parse(JSON.stringify(serializeDoc(b.wb, { name: 'x' })));
  assert.equal(doc.version, 2);
  const wb2 = parseDoc(doc);
  assert.equal(JSON.stringify(serializeDoc(wb2, { name: 'x' })), JSON.stringify(doc));
  const v1 = { format: 'gridcraft', version: 1, sheets: [{ name: 'Old', cells: { A1: { v: 5 }, B2: { f: 'A1*2', style: { bold: true, color: '#00ff00' } }, ZZZZ9: { v: 1 } }, colWidths: { B: 120 } }] };
  const wb3 = parseDoc(v1);
  assert.equal(wb3.sheets[0].name, 'Old'); assert.equal(wb3.sheets[0].get(0, 0), 5); assert.equal(wb3.sheets[0].get(1, 1).f, '=A1*2');
  assert.deepEqual(wb3.styles[wb3.sheets[0].get(1, 1).s], { b: true, fc: '#00ff00' }); assert.equal(wb3.sheets[0].colW.get(1), 120);
  assert.throws(() => parseDoc({ format: 'gridcraft', version: 99 }), /err.docTooNew/);
  assert.throws(() => parseDoc({ foo: 1 }), /err.notGridcraft/); assert.throws(() => parseDoc(null), /err.notGridcraft/);
  const evil = { format: 'gridcraft', version: 2, styles: [{}, { fc: 'red;background:url(x)', bg: '#12345', nf: 5, bd: { t: 'thin javascript:1' }, onload: 'x' }],
    sheets: [{ name: '<img src=x onerror=alert(1)>[]:*?/\\', id: 'x', color: 'url(x)', rows: [[0, 0, [{ v: { toString: 1 }, s: 99 }, { f: 'no-equals' }, { f: '=1', c: { e: '<script>' } }, 1e999, { v: 'ok', n: 5 }]], [-1, 0, [1]], 'junk', [0, 99999, [1]]],
      merges: [{ r1: 5, c1: 0, r2: 1, c2: 0 }, 'x'], charts: [{ type: 'evil', title: 5, range: { r1: -1 } }], freeze: { r: 1e9, c: 0 }, colW: [[0, 'wide'], ['a', 5]], validations: [{ ranges: [{}], rule: { type: 'x' } }], filter: { range: 'x' } },
      null, { name: '<img src=x onerror=alert(1)>[]:*?/\\' }], names: [{ name: '<b>', ref: 'A1' }, { name: 'ok', ref: 'Sheet1!A1' }, { name: 'A1', ref: 'x' }] };
  const wb4 = parseDoc(JSON.parse(JSON.stringify(evil)));
  assert.deepEqual(wb4.styles[1], {}); assert.equal(wb4.sheets.length, 2); assert.ok(!/[[\]:*?/\\]/.test(wb4.sheets[0].name)); assert.notEqual(wb4.sheets[0].name.toLowerCase(), wb4.sheets[1].name.toLowerCase());
  assert.equal(wb4.sheets[0].get(0, 0), undefined); assert.equal(wb4.sheets[0].get(0, 1), undefined); assert.deepEqual(wb4.sheets[0].get(0, 2), { f: '=1' }); assert.equal(wb4.sheets[0].get(0, 4), 'ok');
  assert.equal(wb4.sheets[0].merges.length, 0); assert.equal(wb4.sheets[0].charts[0].type, 'column'); assert.equal(wb4.sheets[0].charts[0].range, null); assert.deepEqual(wb4.sheets[0].freeze, { r: 0, c: 0 });
  assert.equal(wb4.sheets[0].color, null); assert.equal(wb4.names.size, 1);
  // 回归：条件格式与数据验证规则必须在往返中保留（曾因读取了错误的字段而被整体丢弃）
  const cfDoc = { format: 'gridcraft', version: 2, styles: [{}], sheets: [{ id: 1, name: 'S', rows: [], cf: [{ type: 'cell', op: 'gt', a: 5, b: null, style: { bg: '#ff0000', onclick: 'x' }, ranges: [{ r1: 0, c1: 0, r2: 3, c2: 0 }] }, { type: 'scale', min: '#ff0000', max: 'javascript:1', ranges: [{ r1: 0, c1: 1, r2: 3, c2: 1 }] }, { type: 'evil', ranges: [{ r1: 0, c1: 0, r2: 0, c2: 0 }] }],
    validations: [{ ranges: [{ r1: 0, c1: 0, r2: 9, c2: 0 }], rule: { type: 'list', source: 'a,b' } }] }] };
  const wb5 = parseDoc(cfDoc);
  assert.equal(wb5.sheets[0].cf.length, 2); assert.deepEqual(wb5.sheets[0].cf[0].style, { bg: '#ff0000' }); assert.equal(wb5.sheets[0].cf[0].op, 'gt'); assert.equal(wb5.sheets[0].cf[1].max, '#63be7b');
  assert.equal(wb5.sheets[0].validations.length, 1); assert.equal(wb5.sheets[0].validations[0].rule.source, 'a,b');
  assert.deepEqual(sanitizeStyle({ fc: '#ABCDEF', al: 'center', va: 'x', fs: 500 }), { fc: '#abcdef', al: 'center' });
});

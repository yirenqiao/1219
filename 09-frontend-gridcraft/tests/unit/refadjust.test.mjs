// 引用改写：插入/删除/复制/移动/改名
import test from 'node:test';
import assert from 'node:assert/strict';
import { structAdjust, shiftFormula, moveAdjust, renameSheetRefs, killSheetRefs, insRange, delRange } from '../../src/core/refadjust.js';
import { makeBook } from './helper.mjs';
import { applyOp } from '../../src/core/model.js';
import { History } from '../../src/core/history.js';
import * as C from '../../src/core/commands.js';

const ins = (f, k, at, n) => structAdjust(f, true, 'sheet1', k, at, n, false);
const del = (f, k, at, n) => structAdjust(f, true, 'sheet1', k, at, n, true);

test('插入行/列', () => {
  assert.equal(ins('=A1+A5', 'row', 2, 1), '=A1+A6');
  assert.equal(ins('=SUM(A1:A5)', 'row', 2, 2), '=SUM(A1:A7)');
  assert.equal(ins('=SUM(A1:A5)', 'row', 5, 1), '=SUM(A1:A5)');
  assert.equal(ins('=SUM(A1:A5)', 'row', 0, 1), '=SUM(A2:A6)');
  assert.equal(ins('=$A$3 + B3', 'row', 1, 1), '=$A$4 + B4');
  assert.equal(ins('=A1+C1', 'col', 1, 2), '=A1+E1');
  assert.equal(ins('=SUM(A:C)', 'col', 1, 1), '=SUM(A:D)');
  assert.equal(ins('=SUM(A:C)', 'row', 1, 1), '=SUM(A:C)');
  assert.equal(ins('=SUM(2:4)', 'row', 2, 1), '=SUM(2:5)');
  assert.equal(ins('=Sheet2!A5+A5', 'row', 0, 1), '=Sheet2!A5+A6');
  assert.equal(ins('="A5"&A5', 'row', 0, 1), '="A5"&A6');
  assert.equal(ins('=A1048576', 'row', 0, 1), '=#REF!');
  assert.equal(ins('=LOG10(A5)+TOTAL_1', 'row', 0, 1), '=LOG10(A6)+TOTAL_1');
});

test('删除行/列', () => {
  assert.equal(del('=A1+A5', 'row', 2, 1), '=A1+A4');
  assert.equal(del('=A3', 'row', 2, 1), '=#REF!');
  assert.equal(del('=SUM(A1:A5)', 'row', 1, 2), '=SUM(A1:A3)');
  assert.equal(del('=SUM(A2:A3)', 'row', 1, 2), '=SUM(#REF!)');
  assert.equal(del('=SUM(A2:A5)', 'row', 0, 3), '=SUM(A1:A2)');
  assert.equal(del('=SUM(A2:A5)', 'row', 3, 5), '=SUM(A2:A3)');
  assert.equal(del('=B1+D1', 'col', 2, 1), '=B1+C1');
  assert.equal(del('=SUM(B:D)', 'col', 2, 1), '=SUM(B:C)');
  assert.equal(del("='Sheet1'!A5", 'row', 0, 1), '=Sheet1!A4');
});

test('其它工作表上的公式只改写带表名的引用', () => {
  assert.equal(structAdjust('=A5+Sheet1!A5', false, 'sheet1', 'row', 0, 1, false), '=A5+Sheet1!A6');
});

test('复制平移：相对/绝对/混合', () => {
  assert.equal(shiftFormula('=A1+$A$1+$A1+A$1', 2, 3), '=D3+$A$1+$A3+D$1');
  assert.equal(shiftFormula('=SUM(A1:B2)', 1, 0), '=SUM(A2:B3)');
  assert.equal(shiftFormula('=A1', -1, 0), '=#REF!');
  assert.equal(shiftFormula('=SUM(A:A)', 5, 1), '=SUM(B:B)');
  assert.equal(shiftFormula('=SUM($A:$A)', 5, 1), '=SUM($A:$A)');
  assert.equal(shiftFormula('=SUM(1:2)', 1, 5), '=SUM(2:3)');
  assert.equal(shiftFormula('=Sheet2!B2*2', 1, 1), '=Sheet2!C3*2');
  assert.equal(shiftFormula('=IF(A1>0, "A1", B1)', 1, 0), '=IF(A2>0, "A1", B2)');
});

test('移动、改名、删表', () => {
  const src = { r1: 0, c1: 0, r2: 1, c2: 0 };
  assert.equal(moveAdjust('=A1+A2+A3+$A$1', true, 'sheet1', src, 5, 2), '=C6+C7+A3+$C$6');
  assert.equal(moveAdjust('=SUM(A1:A2)+SUM(A1:A3)', true, 'sheet1', src, 5, 2), '=SUM(C6:C7)+SUM(A1:A3)');
  assert.equal(renameSheetRefs("=Old!A1+'old'!B2+New!C3", 'old', 'My Data'), "='My Data'!A1+'My Data'!B2+New!C3");
  assert.equal(killSheetRefs('=Old!A1+B1', 'old'), '=#REF!+B1');
});

test('区域对象的插入/删除', () => {
  assert.deepEqual(insRange({ r1: 2, c1: 0, r2: 4, c2: 1 }, 'row', 3, 2), { r1: 2, c1: 0, r2: 6, c2: 1 });
  assert.equal(delRange({ r1: 2, c1: 0, r2: 4, c2: 1 }, 'row', 2, 3), null);
  assert.deepEqual(delRange({ r1: 2, c1: 0, r2: 4, c2: 1 }, 'row', 0, 3), { r1: 0, c1: 0, r2: 1, c2: 1 });
});

test('模型层：插入行调整公式、合并、验证、图表区域，撤销后完全复原', () => {
  const b = makeBook();
  const h = new History(b.wb);
  h.run('init', (tx) => {
    for (let i = 0; i < 5; i++) C.setInput(tx, b.sh, i, 0, String(i + 1), 'en');
    C.setInput(tx, b.sh, 5, 0, '=SUM(A1:A5)', 'en');
    C.setInput(tx, b.sh, 0, 2, '=A3*2', 'en');
    C.mergeRange(tx, b.sh, { r1: 7, c1: 0, r2: 8, c2: 1 });
    C.setMeta(tx, b.sh, 'validations', [{ ranges: [{ r1: 0, c1: 0, r2: 4, c2: 0 }], rule: { type: 'number', op: 'gte', a: 0 } }]);
    C.setMeta(tx, b.sh, 'charts', [{ id: 'c1', type: 'line', range: { r1: 0, c1: 0, r2: 4, c2: 0 }, x: 0, y: 0, w: 300, h: 200 }]);
    C.setMeta(tx, b.sh, 'freeze', { r: 1, c: 0 });
  });
  b.eng.recalc();
  const snap = JSON.stringify(b.wb.toJSON());
  h.run('ins', (tx) => C.insertAxis(tx, b.sh, 'row', 2, 2));
  assert.equal(b.sh.get(7, 0).f, '=SUM(A1:A7)');
  assert.equal(b.sh.get(0, 2).f, '=A5*2');
  assert.equal(b.get('A8'), 15); assert.equal(b.get('C1'), 6);
  assert.deepEqual(b.sh.merges[0], { r1: 9, c1: 0, r2: 10, c2: 1 });
  assert.deepEqual(b.sh.validations[0].ranges[0], { r1: 0, c1: 0, r2: 6, c2: 0 });
  assert.deepEqual(b.sh.charts[0].range, { r1: 0, c1: 0, r2: 6, c2: 0 });
  h.run('del', (tx) => C.deleteAxis(tx, b.sh, 'row', 4, 1)); // 删掉原第 3 行（值 3）
  assert.equal(b.sh.get(0, 2).f, '=#REF!*2');
  assert.equal(b.get('A7'), 12);
  h.run('delcol', (tx) => C.deleteAxis(tx, b.sh, 'col', 0, 1));
  assert.equal(b.get('B1'), '#REF!');
  h.undo(); h.undo(); h.undo();
  b.eng.recalc();
  assert.equal(JSON.stringify(b.wb.toJSON()), snap);
  assert.equal(b.get('A6'), 15); assert.equal(b.get('C1'), 6);
  h.redo(); h.redo(); h.redo();
  assert.equal(b.get('B1'), '#REF!');
  h.undo(); h.undo(); h.undo();
  b.eng.recalc();
  assert.equal(JSON.stringify(b.wb.toJSON()), snap);
  void applyOp;
});

test('删除工作表使引用变 #REF!，撤销恢复；改名同步公式', () => {
  const b = makeBook();
  const h = new History(b.wb);
  let s2;
  h.run('a', (tx) => { s2 = C.addSheet(tx, 'Data'); });
  h.run('b', (tx) => { C.setInput(tx, s2, 0, 0, '42', 'en'); C.setInput(tx, b.sh, 0, 0, '=Data!A1+1', 'en'); });
  assert.equal(b.get('A1'), 43);
  h.run('ren', (tx) => C.renameSheet(tx, s2, 'My Data'));
  assert.equal(b.sh.get(0, 0).f, "='My Data'!A1+1"); assert.equal(b.get('A1'), 43);
  h.run('del', (tx) => C.deleteSheet(tx, s2));
  assert.equal(b.sh.get(0, 0).f, '=#REF!+1'); assert.equal(b.get('A1'), '#REF!');
  h.undo();
  assert.equal(b.sh.get(0, 0).f, "='My Data'!A1+1"); assert.equal(b.get('A1'), 43);
  h.undo();
  assert.equal(b.sh.get(0, 0).f, '=Data!A1+1');
  assert.throws(() => h.run('bad', (tx) => C.renameSheet(tx, b.sh, 'a/b')), /err.sheetName/);
});

test('剪切移动：被移动单元格与引用它们的公式一起更新', () => {
  const b = makeBook();
  const h = new History(b.wb);
  h.run('i', (tx) => { C.setInput(tx, b.sh, 0, 0, '5', 'en'); C.setInput(tx, b.sh, 1, 0, '=A1*2', 'en'); C.setInput(tx, b.sh, 0, 3, '=A1+A2', 'en'); });
  h.run('mv', (tx) => C.moveRange(tx, b.sh, { r1: 0, c1: 0, r2: 1, c2: 0 }, b.sh, 4, 1));
  assert.equal(b.sh.get(5, 1).f, '=B5*2'); assert.equal(b.sh.get(0, 3).f, '=B5+B6');
  assert.equal(b.get('D1'), 15); assert.equal(b.sh.get(0, 0), undefined);
  h.undo();
  assert.equal(b.sh.get(0, 3).f, '=A1+A2'); assert.equal(b.get('D1'), 15);
});

test('排序：多关键字、表头、公式相对引用跟随行', () => {
  const b = makeBook();
  const h = new History(b.wb);
  const rows = [['name', 'grp', 'n', 'f'], ['b', 2, 5, '=C2*2'], ['a', 1, 9, '=C3*2'], ['c', 1, 3, '=C4*2'], ['d', 2, '', '=C5*2']];
  h.run('i', (tx) => rows.forEach((row, r) => row.forEach((v, c) => C.setInput(tx, b.sh, r, c, String(v), 'en'))));
  h.run('s', (tx) => C.sortRange(tx, b.sh, { r1: 0, c1: 0, r2: 4, c2: 3 }, [{ col: 1 }, { col: 2, desc: true }], true));
  assert.deepEqual([1, 2, 3, 4].map((r) => b.sh.valueAt(r, 0)), ['a', 'c', 'b', 'd']);
  assert.equal(b.sh.get(1, 3).f, '=C2*2'); assert.equal(b.get('D2'), 18); assert.equal(b.get('D4'), 10);
  h.undo();
  assert.deepEqual([1, 2, 3, 4].map((r) => b.sh.valueAt(r, 0)), ['b', 'a', 'c', 'd']);
});

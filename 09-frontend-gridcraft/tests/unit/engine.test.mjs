// 引擎行为：增量重算、依赖传播、循环引用、溢出、跨表、命名区域、易失函数
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBook } from './helper.mjs';
import { applyOp } from '../../src/core/model.js';

test('增量重算沿依赖链传播', () => {
  const b = makeBook();
  b.set('A1', 1); b.set('A2', '=A1+1'); b.set('A3', '=A2*2'); b.set('B1', '=SUM(A1:A3)');
  assert.equal(b.get('B1'), 7);
  b.set('A1', 10);
  assert.equal(b.get('A3'), 22); assert.equal(b.get('B1'), 43);
});

test('recalc 只返回发生变化的单元格', () => {
  const b = makeBook();
  b.set('A1', 1); b.set('B1', '=A1*2'); b.set('C1', '=5');
  b.eng.recalc();
  b.set('A1', 2);
  const res = b.eng.recalc();
  assert.equal(res.full, false);
  assert.deepEqual(res.sheets[0].cells, [0, 1, 4]);
});

test('循环引用：直接、间接、自引用区域', () => {
  const b = makeBook();
  b.set('A1', '=A1'); assert.equal(b.get('A1'), '#CIRC!');
  b.set('B1', '=B2'); b.set('B2', '=B3'); b.set('B3', '=B1+1');
  assert.equal(b.get('B1'), '#CIRC!'); assert.equal(b.get('B3'), '#CIRC!');
  b.set('C1', '=SUM(C1:C5)'); assert.equal(b.get('C1'), '#CIRC!');
  b.set('D1', '=B1+1'); assert.equal(b.get('D1'), '#CIRC!');
  // 打破循环后恢复
  b.set('B3', 5); assert.equal(b.get('B1'), 5); assert.equal(b.get('D1'), 6);
});

test('通过 INDIRECT/OFFSET 的动态循环不会挂死', () => {
  const b = makeBook();
  b.set('A1', '=INDIRECT("A1")'); assert.equal(b.get('A1'), '#CIRC!');
  b.set('B1', '=OFFSET(B1,0,0)'); assert.equal(b.get('B1'), '#CIRC!');
  b.set('C1', '=INDIRECT("C2")'); b.set('C2', '=INDIRECT("C1")');
  assert.equal(b.get('C1'), '#CIRC!');
  b.set('D1', '=SUM(OFFSET(D1,0,0,3,1))'); assert.equal(b.get('D1'), '#CIRC!');
});

test('10 万级依赖链不溢出栈', () => {
  const b = makeBook();
  const N = 100000, d = [];
  for (let i = 0; i < N; i++) d.push(i === 0 ? 1 : { f: `=A${i}+1` });
  applyOp(b.wb, { t: 'block', sh: b.sh.id, r: 0, c: 0, h: N, w: 1, d }, false);
  assert.equal(b.get('A100000'), N);
  b.set('A1', 5);
  assert.equal(b.get('A100000'), N + 4);
});

test('数组溢出、#SPILL! 与解除阻塞', () => {
  const b = makeBook();
  b.set('A1', '=SEQUENCE(3,2)');
  assert.equal(b.get('A1'), 1); assert.equal(b.get('B3'), 6);
  b.set('C1', '=B3*10'); assert.equal(b.get('C1'), 60);
  b.set('B2', 'x'); assert.equal(b.get('A1'), '#SPILL!'); assert.equal(b.get('B3'), null);
  assert.equal(b.get('C1'), 0);
  b.set('B2', null); assert.equal(b.get('A1'), 1); assert.equal(b.get('B2'), 4); assert.equal(b.get('C1'), 60);
  // 溢出区随源数据变化
  b.set('E1', 2); b.set('F1', '=SEQUENCE(E1)'); assert.equal(b.get('F2'), 2); assert.equal(b.get('F3'), null);
  b.set('E1', 3); assert.equal(b.get('F3'), 3);
  b.set('E1', 1); assert.equal(b.get('F2'), null);
  // 两个溢出区互相冲突
  b.set('H1', '=SEQUENCE(3)'); b.set('H3', '=SEQUENCE(2)');
  assert.equal(b.get('H1'), '#SPILL!');
});

test('循环溢出终止且不抛异常', () => {
  const b = makeBook();
  b.set('A1', '=SEQUENCE(B2+2)'); b.set('B2', '=COUNT(A1:A10)');
  assert.doesNotThrow(() => b.eng.recalc());
  b.set('D1', '=TRANSPOSE(D1:E2)');
  assert.doesNotThrow(() => b.eng.recalc());
});

test('超出表格边界的溢出 → #SPILL!', () => {
  const b = makeBook();
  b.set('XFD1', '=SEQUENCE(1,2)');
  assert.equal(b.get('XFD1'), '#SPILL!');
});

test('跨工作表引用与整列引用', () => {
  const b = makeBook();
  const s2 = b.wb.addSheet('Data Sheet');
  b.eng.all = true;
  b.set('A1', 5, s2); b.set('A2', 7, s2);
  b.set('A1', "='Data Sheet'!A1+'Data Sheet'!A2"); b.set('A2', "=SUM('Data Sheet'!A:A)");
  assert.equal(b.get('A1'), 12); assert.equal(b.get('A2'), 12);
  b.set('A3', 100, s2); assert.equal(b.get('A2'), 112);
});

test('命名区域', () => {
  const b = makeBook();
  b.set('A1', 3); b.set('A2', 4);
  applyOp(b.wb, { t: 'names', v: [['Total', 'Sheet1!$A$1:$A$2'], ['税率', '0.1']] }, false);
  b.set('B1', '=SUM(Total)'); b.set('B2', '=SUM(total)*税率');
  assert.equal(b.get('B1'), 7); assert.ok(Math.abs(b.get('B2') - 0.7) < 1e-12);
  b.set('A1', 10); assert.equal(b.get('B1'), 14);
});

test('易失函数每次重算都更新，依赖它的单元格跟随', () => {
  const b = makeBook();
  b.set('A1', '=NOW()'); b.set('B1', '=A1+1');
  const v1 = b.get('B1');
  b.eng.ctx.now = new Date(2024, 5, 16, 12, 30, 0);
  b.set('Z1', 1);
  assert.equal(b.get('B1'), v1 + 1);
});

test('大量区域依赖时增量传播仍然正确（超预算退化为全量）', () => {
  const b = makeBook();
  const N = 3000, d = [];
  for (let i = 0; i < N; i++) d.push(1, { f: `=SUM(A$1:A${i + 1})` }, { f: `=B${i + 1}*2` });
  applyOp(b.wb, { t: 'block', sh: b.sh.id, r: 0, c: 0, h: N, w: 3, d }, false);
  assert.equal(b.get('C3000'), 6000);
  b.set('A1', 11);
  assert.equal(b.get('C3000'), 6020); assert.equal(b.get('B1'), 11);
});

test('SUBTOTAL 忽略筛选隐藏行', () => {
  const b = makeBook();
  for (let i = 1; i <= 5; i++) b.set('A' + i, i);
  b.set('B1', '=SUBTOTAL(9,A1:A5)'); b.set('B2', '=SUBTOTAL(109,A1:A5)');
  assert.equal(b.get('B1'), 15);
  applyOp(b.wb, { t: 'rc', sh: b.sh.id, k: 'filtR', idx: [1], val: true }, false);
  applyOp(b.wb, { t: 'rc', sh: b.sh.id, k: 'hidR', idx: [2], val: true }, false);
  assert.equal(b.get('B1'), 13); assert.equal(b.get('B2'), 10);
});

test('空单元格语义', () => {
  const b = makeBook();
  b.set('A1', '=B1'); assert.equal(b.get('A1'), 0);
  b.set('A2', '=B1&""'); assert.equal(b.get('A2'), '');
  b.set('A3', '=ISBLANK(B1)'); assert.equal(b.get('A3'), true);
  b.set('A4', '=COUNTA(B1:B3)'); assert.equal(b.get('A4'), 0);
  b.set('B1', ''); assert.equal(b.get('A3'), true);
});

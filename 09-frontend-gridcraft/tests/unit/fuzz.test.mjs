// 对抗性测试：公式解析器/求值器模糊（绝不抛未捕获异常、绝不挂死）、深层嵌套、超大区域、恶意载荷
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBook } from './helper.mjs';
import { tokenize } from '../../src/core/formula/lexer.js';
import { parseFormula } from '../../src/core/formula/parser.js';
import { FUNCS } from '../../src/core/formula/eval.js';
import { rewriteRefs, shiftFormula, structAdjust } from '../../src/core/refadjust.js';
import { applyOp } from '../../src/core/model.js';

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const within = (ms, fn) => { const t = performance.now(); fn(); const d = performance.now() - t; assert.ok(d < ms, `耗时 ${d.toFixed(0)}ms 超过 ${ms}ms`); };

test('随机字符流：词法/语法分析只会抛 FormulaSyntaxError', () => {
  const rnd = rng(1);
  const pieces = ['A1', 'B2:C3', '$A$1', 'Sheet1!', "'x y'!", '1', '2.5', '1e9', '"s"', '"', '+', '-', '*', '/', '^', '&', '=', '<>', '<', '>', '%', '(', ')', ',', ';', '{', '}', ' ', 'SUM', 'IF', 'TRUE', '#REF!', '#N/A', '#', '!', ':', '$', "'", '日本', '😀', '\n', '\u0000', 'A:A', '1:1', '.', '..', 'e', '@', '[', ']', '\\', '_x'];
  for (let i = 0; i < 20000; i++) {
    let s = '';
    const n = 1 + Math.floor(rnd() * 12);
    for (let k = 0; k < n; k++) s += pieces[Math.floor(rnd() * pieces.length)];
    try { parseFormula(s); } catch (err) { assert.equal(err.constructor.name, 'FormulaSyntaxError', `${JSON.stringify(s)} → ${err}`); }
    try { tokenize(s, true); } catch (err) { assert.equal(err.constructor.name, 'FormulaSyntaxError'); }
    assert.doesNotThrow(() => { rewriteRefs('=' + s, (t) => { t.r1 += 1; return true; }); shiftFormula('=' + s, 1, 1); structAdjust('=' + s, true, 'sheet1', 'row', 0, 1, true); });
  }
});

test('随机合法结构的公式：求值永不抛异常，结果总是合法值', () => {
  const b = makeBook();
  const rnd = rng(2);
  for (let r = 0; r < 8; r++) for (let c = 0; c < 4; c++) b.set(String.fromCharCode(65 + c) + (r + 1), [1, -2.5, 'txt', true, '', '=NA()', 0, '7'][(r * 4 + c) % 8]);
  const names = [...FUNCS.keys()];
  const atoms = ['A1', 'B2', 'C3', 'A1:B4', 'A:A', '1:2', '1', '0', '-1', '2.5', '"a"', '""', 'TRUE', 'FALSE', '#N/A', '{1,2;3,4}', '1E300', '"2024-01-01"', 'D8', 'Z99', '99999', '-0.5', '"*"', 'A1:D8'];
  const ops = ['+', '-', '*', '/', '^', '&', '=', '<>', '<', '>'];
  const gen = (d) => {
    const x = rnd();
    if (d <= 0 || x < 0.3) return atoms[Math.floor(rnd() * atoms.length)];
    if (x < 0.5) return `(${gen(d - 1)}${ops[Math.floor(rnd() * ops.length)]}${gen(d - 1)})`;
    if (x < 0.55) return `-${gen(d - 1)}`;
    if (x < 0.6) return `${gen(d - 1)}%`;
    const fn = names[Math.floor(rnd() * names.length)];
    const na = Math.floor(rnd() * 5);
    return `${fn}(${Array.from({ length: na }, () => (rnd() < 0.08 ? '' : gen(d - 1))).join(',')})`;
  };
  const ok = (v) => v === null || typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean';
  const t0 = performance.now();
  for (let i = 0; i < 6000; i++) {
    const f = '=' + gen(3);
    let v;
    assert.doesNotThrow(() => { v = b.calc(f); }, f);
    assert.ok(ok(v), `${f} → ${JSON.stringify(v)}`);
    assert.ok(typeof v !== 'number' || Number.isFinite(v), `${f} → ${v}`);
  }
  assert.ok(performance.now() - t0 < 120000);
});

test('每个函数面对各种参数个数与类型都不抛异常', () => {
  const b = makeBook();
  b.set('A1', 1); b.set('A2', 'x'); b.set('A3', '=1/0');
  const args = ['', '1', '"x"', 'A1:A3', 'A3', '{1,2}', 'TRUE', '-1', '1E9', 'A:B', '""', '0'];
  for (const name of FUNCS.keys()) {
    for (let n = 0; n <= 6; n++) for (let k = 0; k < args.length; k += 1) {
      const list = Array.from({ length: n }, (_, i) => args[(k + i * 5) % args.length]);
      const f = `=${name}(${list.join(',')})`;
      assert.doesNotThrow(() => b.calc(f), f);
      if (!n) break;
    }
  }
});

test('深层嵌套：解析器给出语法错误而不是栈溢出', () => {
  const b = makeBook();
  within(3000, () => {
    assert.equal(b.calc('=' + '('.repeat(5000) + '1' + ')'.repeat(5000)), '#ERROR!');
    assert.equal(b.calc('=' + '-'.repeat(8000) + '1'), '#ERROR!');
    assert.equal(b.calc('=' + 'SUM('.repeat(1000) + '1' + ')'.repeat(1000)), '#ERROR!');
    assert.equal(b.calc('=' + 'IF(1,'.repeat(150) + '7' + ')'.repeat(150)), 7);
    assert.equal(b.calc('=' + Array(4000).fill('1').join('+')), 4000);
    assert.equal(b.calc('=1' + '+1'.repeat(5000)), '#ERROR!'); // 超过 8192 字符
    assert.equal(b.calc('=' + '{'.repeat(100)), '#ERROR!');
    assert.equal(b.calc('="' + 'a'.repeat(8000) + '"'), 'a'.repeat(8000));
  });
});

test('超大区域与整表引用在稀疏数据下很快', () => {
  const b = makeBook();
  b.set('A1', 1); b.set('XFD1048576', 2);
  const s2 = b.wb.addSheet('Calc'); // 公式放在另一张表，避免落入被引用的整表区域造成循环
  b.eng.all = true;
  const calc = (f) => { b.set('A1', f.replace(/#/g, 'Sheet1!'), s2); return b.get('A1', s2); };
  within(8000, () => {
    assert.equal(calc('=SUM(#A1:XFD1048576)'), 3);
    assert.equal(calc('=COUNTA(#A:XFD)'), 2);
    assert.equal(calc('=COUNTBLANK(#A1:XFD1048576)'), 1048576 * 16384 - 2);
    assert.equal(calc('=COUNTIF(#A:A,"")'), 1048575);
    assert.equal(calc('=VLOOKUP(1,#A:XFD,16384,FALSE)'), 0);
    assert.equal(calc('=MATCH(2,#XFD:XFD,0)'), 1048576);
    assert.equal(calc('=SUMIF(#A:A,">0",#A:A)'), 1);
    assert.equal(calc('=ROWS(#1:1048576)*COLUMNS(#A:XFD)'), 1048576 * 16384);
    assert.equal(calc('=INDEX(#A:XFD,1048576,16384)'), 2);
    assert.equal(calc('=SUM(#A1:XFD1048576*2)'), '#NUM!'); // 稠密数组超过上限
  });
  assert.equal(b.calc('=SUM(A1:XFD1048576)'), '#CIRC!');
});

test('数组炸弹被限制', () => {
  const b = makeBook();
  within(20000, () => {
    assert.equal(b.calc('=SEQUENCE(1048576,16384)'), '#NUM!');
    assert.equal(b.calc('=SUM(SEQUENCE(100000,100))'), '#NUM!');
    assert.equal(b.calc('=REPT("x",1E9)'), '#VALUE!');
    assert.equal(b.calc('=LEN(REPT(REPT("x",30000),30000))'), '#VALUE!');
    assert.equal(b.calc('=SEQUENCE(1048576)*SEQUENCE(1,16384)'), '#NUM!');
    assert.ok(['#NUM!', '#VALUE!'].includes(b.calc('=FACT(1E9)')));
    assert.equal(b.calc('=NETWORKDAYS(1,1E12)'), '#NUM!');
    assert.equal(b.calc('=WORKDAY(1,1E15)'), '#NUM!');
    assert.equal(b.calc('=SUM(ROW(1:5))'), 15);
    assert.equal(b.calc('=SUM(ROW(1:1048576))'), '#CIRC!'); // 整表行引用包含公式自身
  });
});

test('递归 INDIRECT / OFFSET / 命名区域自引用不会死循环', () => {
  const b = makeBook();
  within(5000, () => {
    b.set('A1', '=INDIRECT(A2)'); b.set('A2', '=INDIRECT(A1)');
    assert.ok(String(b.get('A1')).startsWith('#'));
    b.set('B1', 'B1'); b.set('B2', '=INDIRECT(B1)'); assert.equal(b.get('B2'), 'B1');
    b.set('C1', '=OFFSET(C1,1,0)'); b.set('C2', '=OFFSET(C2,-1,0)'); assert.equal(b.get('C1'), '#CIRC!');
    applyOp(b.wb, { t: 'names', v: [['Loop', '=Loop+1'], ['P', '=Q'], ['Q', '=P']] }, false);
    assert.ok(String(b.calc('=Loop')).startsWith('#')); assert.ok(String(b.calc('=P')).startsWith('#'));
    let f = '"A1"';
    for (let i = 0; i < 9; i++) f = `"INDIRECT(" & ${f} & ")"`; // 多层 INDIRECT 套娃
    assert.doesNotThrow(() => b.calc('=INDIRECT(' + f + ')'));
    assert.equal(b.calc('=INDIRECT("INDIRECT(""A1"")")'), '#REF!');
    b.set('G1', '=SUM(OFFSET(G1,0,0,10,2))'); assert.equal(b.get('G1'), '#CIRC!');
    b.set('E1', '=SUM(OFFSET(E1,0,0,1048576,16384))'); assert.equal(b.get('E1'), '#CIRC!');
  });
});

test('危险载荷只是普通文本/错误值', () => {
  const b = makeBook();
  assert.ok(String(b.calc("=cmd|' /C calc'!A0")).startsWith('#'));
  assert.ok(String(b.calc('=DDE("cmd","/C calc","!")')).startsWith('#'));
  assert.equal(b.calc('=HYPERLINK("javascript:alert(1)","x")'), 'x');
  assert.equal(b.calc('=WEBSERVICE("http://evil")'), '#NAME?');
  assert.equal(b.calc('=IMPORTXML("http://evil","//a")'), '#NAME?');
  assert.equal(b.calc('="<script>alert(1)</script>"'), '<script>alert(1)</script>');
  assert.equal(b.calc('=__proto__'), '#NAME?'); assert.equal(b.calc('=constructor(1)'), '#NAME?'); assert.equal(b.calc('=toString()'), '#NAME?');
  assert.equal(b.calc('=hasOwnProperty'), '#NAME?');
  assert.equal(b.wb.sheetByName('__proto__'), null);
});

test('快速连续撤销/重做大量小事务保持一致', async () => {
  const { History } = await import('../../src/core/history.js');
  const C = await import('../../src/core/commands.js');
  const b = makeBook();
  const h = new History(b.wb);
  for (let i = 0; i < 500; i++) h.run('s', (tx) => C.setInput(tx, b.sh, i % 20, i % 7, '=' + i + '+A1', 'en'));
  const end = JSON.stringify(b.wb.toJSON());
  for (let round = 0; round < 5; round++) { for (let i = 0; i < 500; i++) h.undo(); for (let i = 0; i < 500; i++) h.redo(); }
  assert.equal(JSON.stringify(b.wb.toJSON()), end);
  for (let i = 0; i < 500; i++) h.undo();
  assert.equal(b.sh.extent().rows === 0 || JSON.stringify(b.sh.toJSON().rows), '[]');
});

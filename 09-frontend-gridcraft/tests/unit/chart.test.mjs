// 图表：数据提取、刻度、SVG 生成与转义
import test from 'node:test';
import assert from 'node:assert/strict';
import { chartData, buildChart, niceTicks, fmtNum, vnodeToString, CHART_TYPES } from '../../src/core/chart.js';

const grid = [['Month', 'North', 'South'], ['Jan', 10, 20], ['Feb', 30, null], ['Mar', -5, 40]];
const value = (r, c) => (grid[r] ? grid[r][c] ?? null : null);
const text = (r, c) => (value(r, c) === null ? '' : String(value(r, c)));
const range = { r1: 0, c1: 0, r2: 3, c2: 2 };
const count = (v, tag) => (v.tag === tag ? 1 : 0) + (v.kids || []).reduce((a, k) => a + count(k, tag), 0);
const texts = (v) => (v.text !== undefined && v.text !== null && v.tag === 'text' ? [v.text] : []).concat(...(v.kids || []).map(texts));

test('数据提取：表头行/列、按行组织、非数字视为空', () => {
  const d = chartData({ range, type: 'column' }, value, text);
  assert.deepEqual(d.cats, ['Jan', 'Feb', 'Mar']);
  assert.deepEqual(d.series, [{ name: 'North', vals: [10, 30, -5] }, { name: 'South', vals: [20, null, 40] }]);
  const noHdr = chartData({ range: { r1: 1, c1: 1, r2: 3, c2: 2 }, type: 'line', headerRow: false, headerCol: false }, value, text);
  assert.deepEqual(noHdr.cats, ['1', '2', '3']); assert.equal(noHdr.series.length, 2); assert.equal(noHdr.series[0].name, '#1');
  const byRow = chartData({ range, type: 'column', byRow: true }, value, text);
  assert.deepEqual(byRow.cats, ['North', 'South']); assert.deepEqual(byRow.series.map((s) => s.name), ['Jan', 'Feb', 'Mar']); assert.deepEqual(byRow.series[0].vals, [10, 20]);
  assert.deepEqual(chartData({ range: null }, value, text), { cats: [], series: [] });
  // 散点图：首列为数字时作为 X；否则退回序号
  assert.equal(chartData({ range, type: 'scatter' }, value, text).xs, null);
  assert.deepEqual(chartData({ range: { r1: 1, c1: 1, r2: 3, c2: 2 }, type: 'scatter', headerRow: false }, value, text).xs, [10, 30, -5]);
});

test('刻度与数字缩写', () => {
  assert.deepEqual(niceTicks(0, 100).ticks, [0, 20, 40, 60, 80, 100]);
  assert.deepEqual(niceTicks(-5, 40).ticks, [-10, 0, 10, 20, 30, 40]);
  assert.deepEqual(niceTicks(0, 0).ticks, [0, 0.2, 0.4, 0.6, 0.8, 1]);
  assert.deepEqual(niceTicks(3, 3).ticks, [0, 1, 2, 3]);
  assert.ok(niceTicks(0.001, 0.0042).ticks.every((v) => String(v).length < 8), '没有浮点尾巴');
  assert.doesNotThrow(() => niceTicks(NaN, Infinity)); assert.doesNotThrow(() => niceTicks(1e300, 1e308)); assert.doesNotThrow(() => niceTicks(-1e-300, 1e-300));
  assert.equal(fmtNum(1234), '1,234'); assert.equal(fmtNum(12500), '12.5K'); assert.equal(fmtNum(3400000), '3.4M'); assert.equal(fmtNum(2e9), '2B'); assert.equal(fmtNum(0.125), '0.125'); assert.equal(fmtNum(-1500.5), '-1,500.5');
});

test('每种图表类型都生成合法的 SVG 节点树', () => {
  const d = chartData({ range, type: 'column' }, value, text);
  const expect = { column: ['rect', 5 + 1 + 2], bar: ['rect', 5 + 1 + 2], line: ['polyline', 1], area: ['path', 2], pie: ['path', 2], donut: ['path', 2], scatter: ['circle', 5] };
  for (const type of CHART_TYPES) {
    for (const stacked of [false, true]) {
      const v = buildChart({ type, stacked, title: 'T', xTitle: 'x', yTitle: 'y' }, d, 480, 300, 'light');
      assert.equal(v.tag, 'svg'); assert.equal(v.attrs.viewBox, '0 0 480 300'); assert.equal(v.attrs.role, 'img');
      const [tag, min] = expect[type];
      assert.ok(count(v, tag) >= min, `${type} stacked=${stacked}: ${tag} × ${count(v, tag)}`);
      const s = vnodeToString(v);
      assert.ok(!/NaN|undefined|Infinity/.test(s), `${type}: 输出中出现非法数值`);
    }
  }
  // 堆积柱形：同一类别的两段首尾相接
  const st = buildChart({ type: 'column', stacked: true }, { cats: ['a'], series: [{ name: 's1', vals: [10] }, { name: 's2', vals: [30] }] }, 400, 300);
  const bars = []; (function walk(n) { if (n.tag === 'rect' && n.attrs.rx === 1) bars.push(n.attrs); (n.kids || []).forEach(walk); })(st);
  assert.equal(bars.length, 2); assert.ok(Math.abs(bars[1].y + bars[1].height - bars[0].y) < 0.01); assert.ok(Math.abs(bars[1].height / bars[0].height - 3) < 0.01);
});

test('空数据、单点、极端值、超多系列/类别都不抛异常', () => {
  for (const type of CHART_TYPES) {
    for (const d of [{ cats: [], series: [] }, { cats: ['a'], series: [{ name: 's', vals: [null] }] }, { cats: ['a'], series: [{ name: 's', vals: [5] }] }, { cats: ['a', 'b'], series: [{ name: 's', vals: [0, 0] }] }, { cats: ['a', 'b'], series: [{ name: 's', vals: [-1e300, 1e300] }] }, { cats: ['a', 'b'], series: [{ name: 's', vals: [-3, -9] }] },
      { cats: Array.from({ length: 3000 }, (_, i) => 'c' + i), series: Array.from({ length: 60 }, (_, k) => ({ name: 's' + k, vals: Array.from({ length: 3000 }, (_, i) => (i * k) % 17) })) }]) {
      let v;
      assert.doesNotThrow(() => { v = buildChart({ type, stacked: true }, d, 320, 200, 'dark'); }, type);
      assert.ok(!/NaN/.test(vnodeToString(v)), type);
    }
  }
  assert.deepEqual(texts(buildChart({ type: 'line' }, { cats: [], series: [] }, 300, 200, 'light', { noData: '没有数据' })), ['没有数据']);
});

test('标题/类别/系列名中的 HTML 被转义，导出的 SVG 字符串不含可执行内容', () => {
  const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>"\'&';
  const v = buildChart({ type: 'column', title: evil, xTitle: evil, yTitle: evil }, { cats: [evil, 'b'], series: [{ name: evil, vals: [1, 2] }, { name: 'ok', vals: [2, 1] }] }, 480, 300);
  const s = vnodeToString(v);
  assert.ok(!/<script|<img|onerror=alert\(2\)>/i.test(s), s.slice(0, 200));
  assert.match(s, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal((s.match(/</g) || []).length, (s.match(/>/g) || []).length, '尖括号成对：没有被注入的标签');
  assert.ok(texts(v).some((t) => t.includes('<script>')), '节点树里保留原始文本，由 textContent / 转义负责安全');
});

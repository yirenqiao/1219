// 图表：从工作表区域提取数据，并生成 SVG 虚拟节点树（纯函数，可在 Node 中测试，也可直接序列化为独立 SVG 文件）
import { generalText } from './numfmt.js';
import { escapeXml } from './xml.js';

export const CHART_TYPES = ['column', 'bar', 'line', 'area', 'pie', 'donut', 'scatter'];
// 色盲友好的分类配色（Paul Tol “bright”）
export const PALETTE = ['#4477aa', '#ee6677', '#228833', '#ccbb44', '#66ccee', '#aa3377', '#888888', '#225555'];
export const THEMES = {
  light: { bg: '#ffffff', fg: '#1f2937', sub: '#6b7280', grid: '#e5e7eb', axis: '#9ca3af' },
  dark: { bg: '#1f2430', fg: '#e5e7eb', sub: '#9ca3af', grid: '#374151', axis: '#6b7280' },
};

/** 从区域读取图表数据。text(r,c) 返回显示文本，value(r,c) 返回数值或其它 */
export function chartData(spec, value, text) {
  const g = spec.range;
  if (!g) return { cats: [], series: [] };
  const maxR = Math.min(g.r2, g.r1 + 5000), maxC = Math.min(g.c2, g.c1 + 200);
  let R = maxR - g.r1 + 1, Cn = maxC - g.c1 + 1;
  const at = (i, j) => (spec.byRow ? [g.r1 + j, g.c1 + i] : [g.r1 + i, g.c1 + j]); // i=类别方向, j=系列方向
  if (spec.byRow) [R, Cn] = [Cn, R];
  const hr = spec.headerRow !== false && R > 1 ? 1 : 0, hc = spec.headerCol !== false && Cn > 1 ? 1 : 0;
  const cats = [], series = [];
  for (let i = hr; i < R; i++) cats.push(hc ? text(...at(i, 0)) : String(i - hr + 1));
  for (let j = hc; j < Cn; j++) {
    const vals = [];
    for (let i = hr; i < R; i++) { const v = value(...at(i, j)); vals.push(typeof v === 'number' && Number.isFinite(v) ? v : null); }
    series.push({ name: hr ? text(...at(0, j)) || `#${j - hc + 1}` : `#${j - hc + 1}`, vals });
  }
  let xs = null;
  if (spec.type === 'scatter' && hc) { xs = []; for (let i = hr; i < R; i++) { const v = value(...at(i, 0)); xs.push(typeof v === 'number' ? v : null); } }
  if (xs && xs.every((v) => v === null)) xs = null; // 首列不是数字：退回用序号作横坐标
  return { cats, series, xs };
}

/** 生成“好看”的刻度 */
export function niceTicks(min, max, count = 5) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) { min = 0; max = 1; }
  if (min === max) { if (min === 0) max = 1; else if (min > 0) min = 0; else max = 0; }
  const span = max - min;
  const raw = span / count, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  const step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step * 1e-9; v += step) ticks.push(Number(v.toPrecision(12)));
  return { lo, hi: ticks[ticks.length - 1], ticks };
}

export function fmtNum(v) {
  const a = Math.abs(v);
  if (a >= 1e9) return generalText(Number((v / 1e9).toPrecision(4))) + 'B';
  if (a >= 1e6) return generalText(Number((v / 1e6).toPrecision(4))) + 'M';
  if (a >= 1e4) return generalText(Number((v / 1e3).toPrecision(4))) + 'K';
  const [ip, dp] = generalText(Number(v.toPrecision(6))).split('.');
  return ip.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (dp ? '.' + dp : ''); // 只给整数部分加千分位
}

const el = (tag, attrs, kids, text) => ({ tag, attrs, kids: kids || [], text });
const clip = (s, n) => (Array.from(s).length > n ? Array.from(s).slice(0, n - 1).join('') + '…' : s);
const tw = (s, px = 11) => { let w = 0; for (const ch of String(s)) w += ch.charCodeAt(0) > 0x2e80 ? px : px * 0.58; return w; };

/** 构造图表 SVG 虚拟节点。spec: {type,title,stacked,legend,xTitle,yTitle}; data 来自 chartData */
export function buildChart(spec, data, W, H, themeName = 'light', labels = {}) {
  const T = THEMES[themeName] || THEMES.light;
  const font = 'system-ui, -apple-system, "Segoe UI", "Hiragino Sans", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif';
  const kids = [el('rect', { x: 0, y: 0, width: W, height: H, fill: T.bg, rx: 4 })];
  const svg = el('svg', { xmlns: 'http://www.w3.org/2000/svg', viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'font-family': font, 'font-size': 11, 'aria-label': spec.title || labels.chart || 'chart' }, kids);
  let top = 10;
  if (spec.title) { kids.push(el('text', { x: W / 2, y: 22, 'text-anchor': 'middle', 'font-size': 14, 'font-weight': 600, fill: T.fg }, null, clip(spec.title, Math.floor(W / 9)))); top = 34; }
  const { cats, xs } = data;
  const isPie = spec.type === 'pie' || spec.type === 'donut';
  const series = (isPie ? data.series.slice(0, 1) : data.series).slice(0, 24);
  if (!series.length || !cats.length || series.every((s) => s.vals.every((v) => v === null))) {
    kids.push(el('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', fill: T.sub }, null, labels.noData || 'No data'));
    return svg;
  }
  // 图例
  let bottom = H - 8;
  const legendItems = isPie ? cats.map((c) => c) : series.map((s) => s.name);
  if (spec.legend !== false && (isPie || series.length > 1)) {
    const items = legendItems.slice(0, 16).map((s) => clip(String(s), 18));
    const rows = [[]]; let x = 0;
    for (const s of items) { const w = tw(s) + 24; if (x + w > W - 20 && rows[rows.length - 1].length) { rows.push([]); x = 0; } rows[rows.length - 1].push([s, x]); x += w; }
    const lh = 16; bottom -= rows.length * lh;
    let idx = 0;
    rows.forEach((row, ri) => {
      const rowW = row.length ? row[row.length - 1][1] + tw(row[row.length - 1][0]) + 16 : 0;
      const ox = Math.max(8, (W - rowW) / 2);
      for (const [s, lx] of row) {
        const col = PALETTE[idx++ % PALETTE.length], y = bottom + ri * lh + 8;
        kids.push(el('rect', { x: ox + lx, y: y - 5, width: 10, height: 10, rx: 2, fill: col }), el('text', { x: ox + lx + 14, y: y + 4, fill: T.fg }, null, s));
      }
    });
    bottom -= 6;
  }
  if (isPie) { pie(kids, spec, cats, series[0], W, top, bottom, T); return svg; }

  const horizontal = spec.type === 'bar';
  const stacked = !!spec.stacked && (spec.type === 'column' || spec.type === 'bar' || spec.type === 'area');
  const n = cats.length;
  // 数值范围
  let min = Infinity, max = -Infinity;
  if (stacked) {
    for (let i = 0; i < n; i++) { let p = 0, q = 0; for (const s of series) { const v = s.vals[i] || 0; if (v >= 0) p += v; else q += v; } max = Math.max(max, p); min = Math.min(min, q); }
  } else for (const s of series) for (const v of s.vals) if (v !== null) { if (v > max) max = v; if (v < min) min = v; }
  if (spec.type !== 'line' && spec.type !== 'scatter') { min = Math.min(0, min); max = Math.max(0, max); }
  const vt = niceTicks(min, max);
  let xt = null;
  if (spec.type === 'scatter') {
    const xv = (xs || cats.map((_, i) => i + 1)).filter((v) => v !== null);
    xt = niceTicks(Math.min(...xv), Math.max(...xv));
  }
  const tickLabels = vt.ticks.map(fmtNum);
  const catLabels = cats.map((c) => clip(String(c), 14));
  const leftPad = horizontal ? Math.min(120, Math.max(...catLabels.map((s) => tw(s))) + 12) : Math.max(...tickLabels.map((s) => tw(s))) + 12;
  const L = leftPad + (spec.yTitle ? 16 : 0), R = W - 14, Tp = top + 6, B = bottom - 20 - (spec.xTitle ? 16 : 0);
  const pw = Math.max(10, R - L), ph = Math.max(10, B - Tp);
  if (spec.xTitle) kids.push(el('text', { x: L + pw / 2, y: bottom - 2, 'text-anchor': 'middle', fill: T.sub }, null, clip(spec.xTitle, 60)));
  if (spec.yTitle) kids.push(el('text', { x: 12, y: Tp + ph / 2, 'text-anchor': 'middle', fill: T.sub, transform: `rotate(-90 12 ${Tp + ph / 2})` }, null, clip(spec.yTitle, 40)));
  const vpos = (v) => (horizontal ? L + (v - vt.lo) / (vt.hi - vt.lo) * pw : B - (v - vt.lo) / (vt.hi - vt.lo) * ph);
  // 网格线与数值轴标签
  vt.ticks.forEach((tv, i) => {
    const p = vpos(tv);
    if (horizontal) kids.push(el('line', { x1: p, y1: Tp, x2: p, y2: B, stroke: T.grid, 'stroke-width': 1 }), el('text', { x: p, y: B + 14, 'text-anchor': 'middle', fill: T.sub }, null, tickLabels[i]));
    else kids.push(el('line', { x1: L, y1: p, x2: R, y2: p, stroke: T.grid, 'stroke-width': 1 }), el('text', { x: L - 6, y: p + 4, 'text-anchor': 'end', fill: T.sub }, null, tickLabels[i]));
  });
  const band = (horizontal ? ph : pw) / n;
  const cpos = (i) => (horizontal ? Tp + band * (i + 0.5) : L + band * (i + 0.5));
  // 类别轴标签（过密时抽稀）
  if (spec.type !== 'scatter') {
    const maxLab = Math.max(...catLabels.map((s) => tw(s))) + 8;
    const every = horizontal ? Math.max(1, Math.ceil(14 / band)) : Math.max(1, Math.ceil(maxLab / band));
    catLabels.forEach((s, i) => {
      if (i % every) return;
      if (horizontal) kids.push(el('text', { x: L - 6, y: cpos(i) + 4, 'text-anchor': 'end', fill: T.sub }, null, s));
      else kids.push(el('text', { x: cpos(i), y: B + 14, 'text-anchor': 'middle', fill: T.sub }, null, s));
    });
  } else xt.ticks.forEach((tv) => kids.push(el('text', { x: L + (tv - xt.lo) / (xt.hi - xt.lo) * pw, y: B + 14, 'text-anchor': 'middle', fill: T.sub }, null, fmtNum(tv))));
  const zero = vpos(Math.max(vt.lo, Math.min(vt.hi, 0)));
  kids.push(horizontal ? el('line', { x1: zero, y1: Tp, x2: zero, y2: B, stroke: T.axis }) : el('line', { x1: L, y1: zero, x2: R, y2: zero, stroke: T.axis }));
  const tip = (s, i, v) => [el('title', null, null, `${s.name} · ${cats[i]}: ${generalText(v)}`)];

  if (spec.type === 'column' || spec.type === 'bar') {
    const groupW = band * 0.72, bw = stacked ? groupW : groupW / series.length;
    const posAcc = new Array(n).fill(0), negAcc = new Array(n).fill(0);
    series.forEach((s, si) => {
      const col = PALETTE[si % PALETTE.length];
      s.vals.forEach((v, i) => {
        if (v === null) return;
        let a, b;
        if (stacked) { if (v >= 0) { a = posAcc[i]; posAcc[i] += v; b = posAcc[i]; } else { a = negAcc[i]; negAcc[i] += v; b = negAcc[i]; } } else { a = 0; b = v; }
        const p1 = vpos(a), p2 = vpos(b);
        const off = cpos(i) - groupW / 2 + (stacked ? 0 : si * bw);
        const thick = Math.max(1, bw - (stacked ? 0 : 1));
        if (horizontal) kids.push(el('rect', { x: Math.min(p1, p2), y: off, width: Math.max(0.5, Math.abs(p2 - p1)), height: thick, fill: col, rx: 1 }, tip(s, i, v)));
        else kids.push(el('rect', { x: off, y: Math.min(p1, p2), width: thick, height: Math.max(0.5, Math.abs(p2 - p1)), fill: col, rx: 1 }, tip(s, i, v)));
      });
    });
  } else if (spec.type === 'line' || spec.type === 'area') {
    const acc = new Array(n).fill(0);
    series.forEach((s, si) => {
      const col = PALETTE[si % PALETTE.length];
      const pts = [], base = [];
      s.vals.forEach((v, i) => {
        if (v === null) { if (!stacked) pts.push(null); return; }
        const b0 = stacked ? acc[i] : 0;
        if (stacked) acc[i] += v;
        pts.push([cpos(i), vpos(stacked ? acc[i] : v), i, v]); base.push([cpos(i), vpos(b0)]);
      });
      // 按空值切段
      const segs = [[]];
      for (const p of pts) { if (p === null) { if (segs[segs.length - 1].length) segs.push([]); } else segs[segs.length - 1].push(p); }
      if (spec.type === 'area') {
        let k = 0;
        for (const seg of segs) {
          if (!seg.length) continue;
          const bl = base.slice(k, k + seg.length); k += seg.length;
          const d = 'M' + seg.map((p) => `${r1(p[0])},${r1(p[1])}`).join('L') + 'L' + bl.reverse().map((p) => `${r1(p[0])},${r1(p[1])}`).join('L') + 'Z';
          kids.push(el('path', { d, fill: col, 'fill-opacity': 0.35, stroke: 'none' }));
        }
      }
      for (const seg of segs) {
        if (seg.length > 1) kids.push(el('polyline', { points: seg.map((p) => `${r1(p[0])},${r1(p[1])}`).join(' '), fill: 'none', stroke: col, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
        if (n <= 60 || seg.length === 1) for (const p of seg) kids.push(el('circle', { cx: r1(p[0]), cy: r1(p[1]), r: 3, fill: col, stroke: T.bg, 'stroke-width': 1 }, tip(s, p[2], p[3])));
      }
    });
  } else if (spec.type === 'scatter') {
    series.forEach((s, si) => {
      const col = PALETTE[si % PALETTE.length];
      s.vals.forEach((v, i) => {
        const x = xs ? xs[i] : i + 1;
        if (v === null || x === null) return;
        kids.push(el('circle', { cx: r1(L + (x - xt.lo) / (xt.hi - xt.lo) * pw), cy: r1(vpos(v)), r: 4, fill: col, 'fill-opacity': 0.8, stroke: T.bg, 'stroke-width': 1 }, [el('title', null, null, `${s.name}: (${generalText(x)}, ${generalText(v)})`)]));
      });
    });
  }
  return svg;
}
const r1 = (v) => Math.round(v * 10) / 10;

function pie(kids, spec, cats, s, W, top, bottom, T) {
  const vals = s.vals.map((v) => (v !== null && v > 0 ? v : 0));
  const total = vals.reduce((a, b) => a + b, 0);
  const cx = W / 2, cy = (top + bottom) / 2, R = Math.max(10, Math.min(W / 2 - 16, (bottom - top) / 2 - 6)), r0 = spec.type === 'donut' ? R * 0.55 : 0;
  if (!total) { kids.push(el('circle', { cx, cy, r: R, fill: 'none', stroke: T.grid })); return; }
  let a = -Math.PI / 2;
  vals.forEach((v, i) => {
    if (!v) return;
    const da = v / total * Math.PI * 2, b = a + da;
    const col = PALETTE[i % PALETTE.length];
    const tipk = [el('title', null, null, `${cats[i]}: ${generalText(v)} (${(v / total * 100).toFixed(1)}%)`)];
    if (da >= Math.PI * 2 - 1e-9) {
      kids.push(el('circle', { cx, cy, r: R, fill: col }, tipk));
      if (r0) kids.push(el('circle', { cx, cy, r: r0, fill: T.bg }));
    } else {
      const large = da > Math.PI ? 1 : 0;
      const p = (rad, ang) => `${r1(cx + rad * Math.cos(ang))},${r1(cy + rad * Math.sin(ang))}`;
      const d = r0
        ? `M${p(R, a)}A${R},${R} 0 ${large} 1 ${p(R, b)}L${p(r0, b)}A${r0},${r0} 0 ${large} 0 ${p(r0, a)}Z`
        : `M${r1(cx)},${r1(cy)}L${p(R, a)}A${R},${R} 0 ${large} 1 ${p(R, b)}Z`;
      kids.push(el('path', { d, fill: col, stroke: T.bg, 'stroke-width': 1.5 }, tipk));
    }
    if (da > 0.25) { const m = a + da / 2, rr = (R + r0) / 2 + (r0 ? 0 : R * 0.12); kids.push(el('text', { x: r1(cx + rr * Math.cos(m)), y: r1(cy + rr * Math.sin(m) + 4), 'text-anchor': 'middle', fill: '#ffffff', 'font-weight': 600 }, null, `${Math.round(v / total * 100)}%`)); }
    a = b;
  });
}

/** 虚拟节点 → SVG 字符串（导出用；所有文本与属性都经过转义） */
export function vnodeToString(v) {
  let s = '<' + v.tag;
  for (const [k, val] of Object.entries(v.attrs || {})) if (val !== undefined && val !== null) s += ` ${k}="${escapeXml(String(val))}"`;
  s += '>';
  if (v.text !== undefined && v.text !== null) s += escapeXml(String(v.text));
  for (const k of v.kids || []) s += vnodeToString(k);
  return s + `</${v.tag}>`;
}

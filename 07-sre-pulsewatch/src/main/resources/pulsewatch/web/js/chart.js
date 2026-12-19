// 自绘 SVG 图表：响应时间折线图（平均值 + p95）和 90 天可用率色条。不依赖任何图表库。
import { h, s, fmtMs, fmtPct, fmtDay } from './dom.js';
import { t, locale } from './i18n.js';

function niceMax(v) {
  if (v <= 0) return 10;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}

// Y 轴刻度：小于 10 毫秒且不是整数时保留一位小数（否则 2.5 和 7.5 会被四舍五入成 3 和 8，刻度就不均匀了）
function tickLabel(v) {
  if (v < 10 && v !== Math.round(v)) return v.toFixed(1) + ' ms';
  return fmtMs(v);
}

function timeLabel(ms, span) {
  const o = span <= 2 * 86400e3 ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' };
  return new Intl.DateTimeFormat(locale(), o).format(new Date(ms));
}

/**
 * 响应时间图。data 为 /series 接口的返回值：points 的列是 [t, avg, min, max, p95, uptime]。
 * 交互：鼠标 / 触摸移动显示十字线和数值提示；聚焦后可用左右方向键逐点移动。
 */
export function latencyChart(data) {
  const W = 800, H = 260, L = 56, R = 16, T = 14, B = 34;
  const pts = data.points;
  const wrap = h('div', { class: 'chart' });
  const legend = h('div', { class: 'chart-legend' },
    h('span', { class: 'lg' }, h('span', { class: 'sw sw-avg', 'aria-hidden': 'true' }), t('chart.avg')),
    h('span', { class: 'lg' }, h('span', { class: 'sw sw-p95', 'aria-hidden': 'true' }), t('chart.p95')),
    h('span', { class: 'lg' }, h('span', { class: 'sw sw-down', 'aria-hidden': 'true' }), t('chart.downtime')));
  wrap.appendChild(legend);
  if (!pts.length) {
    wrap.appendChild(h('div', { class: 'chart-empty' }, t('chart.empty')));
    return wrap;
  }
  let vmax = 0;
  for (const p of pts) { if (p[4] !== null) vmax = Math.max(vmax, p[4]); if (p[1] !== null) vmax = Math.max(vmax, p[1]); }
  const ymax = niceMax(vmax * 1.05);
  const x0 = data.from, x1 = data.to, span = Math.max(1, x1 - x0);
  const X = (ms) => L + (ms - x0) / span * (W - L - R);
  const Y = (v) => T + (1 - v / ymax) * (H - T - B);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart-svg', role: 'img', tabindex: '0',
    'aria-label': t('chart.aria', { n: pts.length }) });
  // 网格与 Y 轴刻度
  for (let i = 0; i <= 4; i++) {
    const v = ymax * i / 4, y = Y(v);
    svg.appendChild(s('line', { x1: L, x2: W - R, y1: y, y2: y, class: i === 0 ? 'axis' : 'grid' }));
    svg.appendChild(s('text', { x: L - 8, y: y + 4, class: 'tick', 'text-anchor': 'end' }, tickLabel(v)));
  }
  // X 轴刻度
  const nt = 6;
  for (let i = 0; i <= nt; i++) {
    const ms = x0 + span * i / nt;
    svg.appendChild(s('text', { x: X(ms), y: H - 10, class: 'tick', 'text-anchor': i === 0 ? 'start' : i === nt ? 'end' : 'middle' },
      timeLabel(ms, span)));
  }
  // 折线：遇到空值（全是失败的桶）或相邻点间隔过大就断开，不把缺口连成直线
  const gap = Math.max(data.bucketMs * 3, span / 40);
  const path = (col) => {
    let d = '', pen = false, last = 0;
    for (const p of pts) {
      if (p[col] === null) { pen = false; continue; }
      if (pen && p[0] - last > gap) pen = false;
      d += (pen ? 'L' : 'M') + X(p[0]).toFixed(1) + ' ' + Y(Math.min(p[col], ymax)).toFixed(1);
      pen = true; last = p[0];
    }
    return d;
  };
  svg.appendChild(s('path', { d: path(4), class: 'line line-p95' }));
  svg.appendChild(s('path', { d: path(1), class: 'line line-avg' }));
  // 孤立的单点画不出线段，补一个小圆点
  const isolated = (col, cls) => {
    for (let i = 0; i < pts.length; i++) {
      if (pts[i][col] === null) continue;
      const prev = i > 0 && pts[i - 1][col] !== null && pts[i][0] - pts[i - 1][0] <= gap;
      const next = i < pts.length - 1 && pts[i + 1][col] !== null && pts[i + 1][0] - pts[i][0] <= gap;
      if (!prev && !next) svg.appendChild(s('circle', { cx: X(pts[i][0]), cy: Y(Math.min(pts[i][col], ymax)), r: 2.5, class: cls }));
    }
  };
  isolated(4, 'pt-p95');
  isolated(1, 'pt-avg');
  // 基线上的故障标记
  const bw = Math.max(3, (W - L - R) / Math.max(pts.length, 60));
  for (const p of pts) {
    if (p[5] !== null && p[5] < 1) {
      svg.appendChild(s('rect', { x: X(p[0]) - bw / 2, y: H - B - 5, width: bw, height: 5, rx: 1.5, class: 'downmark' }));
    }
  }
  const cross = s('line', { y1: T, y2: H - B, class: 'cross', visibility: 'hidden' });
  const dotA = s('circle', { r: 4, class: 'hover-dot pt-avg', visibility: 'hidden' });
  const dotP = s('circle', { r: 4, class: 'hover-dot pt-p95', visibility: 'hidden' });
  svg.append(cross, dotP, dotA);
  const tip = h('div', { class: 'chart-tip', hidden: true });
  let idx = -1;
  const show = (i) => {
    idx = Math.max(0, Math.min(pts.length - 1, i));
    const p = pts[idx], x = X(p[0]);
    cross.setAttribute('x1', x); cross.setAttribute('x2', x); cross.setAttribute('visibility', 'visible');
    for (const [dot, col] of [[dotA, 1], [dotP, 4]]) {
      if (p[col] === null) dot.setAttribute('visibility', 'hidden');
      else { dot.setAttribute('cx', x); dot.setAttribute('cy', Y(Math.min(p[col], ymax))); dot.setAttribute('visibility', 'visible'); }
    }
    tip.replaceChildren(
      h('div', { class: 'tip-time' }, new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(p[0]))),
      h('div', null, h('span', { class: 'sw sw-avg', 'aria-hidden': 'true' }), t('chart.avg') + ': ' + fmtMs(p[1])),
      h('div', null, h('span', { class: 'sw sw-p95', 'aria-hidden': 'true' }), t('chart.p95') + ': ' + fmtMs(p[4])),
      h('div', null, t('chart.minmax') + ': ' + fmtMs(p[2]) + ' – ' + fmtMs(p[3])),
      h('div', null, t('chart.uptime') + ': ' + fmtPct(p[5])));
    tip.hidden = false;
    const frac = (x / W);
    tip.style.left = (frac * 100) + '%';
    tip.classList.toggle('flip', frac > 0.6);
  };
  const hide = () => {
    idx = -1; tip.hidden = true;
    for (const e of [cross, dotA, dotP]) e.setAttribute('visibility', 'hidden');
  };
  const nearest = (clientX) => {
    const r = svg.getBoundingClientRect();
    const ms = x0 + ((clientX - r.left) / r.width * W - L) / (W - L - R) * span;
    let best = 0, bd = Infinity;
    for (let i = 0; i < pts.length; i++) { const d = Math.abs(pts[i][0] - ms); if (d < bd) { bd = d; best = i; } }
    return best;
  };
  svg.addEventListener('pointermove', (e) => show(nearest(e.clientX)));
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') { show(idx < 0 ? pts.length - 1 : idx + 1); e.preventDefault(); }
    else if (e.key === 'ArrowLeft') { show(idx < 0 ? pts.length - 1 : idx - 1); e.preventDefault(); }
    else if (e.key === 'Escape') hide();
  });
  wrap.appendChild(h('div', { class: 'chart-plot' }, svg, tip));
  return wrap;
}

function dayClass(u) {
  if (u === null || u === undefined) return 'nodata';
  if (u >= 0.999) return 'ok';
  if (u >= 0.99) return 'minor';
  if (u >= 0.95) return 'warn';
  return 'bad';
}

/** 90 天可用率色条：每天一格，悬停 / 聚焦显示日期和可用率；附带文字图例。 */
export function uptimeBar(days, compact) {
  const bar = h('div', { class: 'upbar' + (compact ? ' compact' : ''), role: 'img',
    'aria-label': t('upbar.aria', { n: days.length }) });
  for (const d of days) {
    const label = fmtDay(d.day) + ' · ' + (d.uptime === null ? t('upbar.nodata') : fmtPct(d.uptime));
    bar.appendChild(h('span', { class: 'upday ' + dayClass(d.uptime), title: label }));
  }
  return bar;
}

export function uptimeLegend() {
  return h('div', { class: 'upbar-legend' },
    h('span', null, t('upbar.days_ago', { n: 90 })),
    h('span', { class: 'lg' }, h('span', { class: 'upday ok', 'aria-hidden': 'true' }), '≥ 99.9%'),
    h('span', { class: 'lg' }, h('span', { class: 'upday minor', 'aria-hidden': 'true' }), '≥ 99%'),
    h('span', { class: 'lg' }, h('span', { class: 'upday warn', 'aria-hidden': 'true' }), '≥ 95%'),
    h('span', { class: 'lg' }, h('span', { class: 'upday bad', 'aria-hidden': 'true' }), '< 95%'),
    h('span', { class: 'lg' }, h('span', { class: 'upday nodata', 'aria-hidden': 'true' }), t('upbar.nodata')),
    h('span', null, t('upbar.today')));
}

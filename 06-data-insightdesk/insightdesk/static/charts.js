'use strict';
/* 图表渲染：把服务端给出的“场景”（矩形 / 线 / 路径 / 圆 / 文字）画成 SVG。
   只用 createElementNS + setAttribute，属性来自固定白名单，文字用 textContent —— 数据里的任何内容都不会被当成标记解析。 */

const Charts = (() => {
  const NS = 'http://www.w3.org/2000/svg';
  const FONT = "system-ui, -apple-system, 'Segoe UI', 'Hiragino Sans', 'Noto Sans CJK SC', 'Microsoft YaHei', sans-serif";
  const COLOR = /^#[0-9a-fA-F]{3,8}$|^none$/;
  const PATH = /^[MLHVQAZmlhvqaz0-9eE .,+-]*$/;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v * 100) / 100) : '0');
  const color = (v) => (typeof v === 'string' && COLOR.test(v) ? v : '#666666');

  function el(name, attrs) {
    const e = document.createElementNS(NS, name);
    for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
    return e;
  }

  function build(scene, title) {
    const w = Math.max(1, Number(scene.w) || 1);
    const hgt = Math.max(1, Number(scene.h) || 1);
    const svg = el('svg', { xmlns: NS, viewBox: `0 0 ${num(w)} ${num(hgt)}`, width: num(w), height: num(hgt), role: 'img', 'font-family': FONT });
    svg.setAttribute('aria-label', [title, scene.desc].filter(Boolean).join(' — '));
    put(svg, el('rect', { x: '0', y: '0', width: num(w), height: num(hgt), fill: '#ffffff' }));
    for (const e of scene.els || []) {
      let node = null;
      const op = typeof e.op === 'number' ? num(e.op) : null;
      if (e.k === 'rect') {
        node = el('rect', { x: num(e.x), y: num(e.y), width: num(e.w), height: num(e.h), fill: color(e.fill), rx: e.rx != null ? num(e.rx) : null, opacity: op });
      } else if (e.k === 'line') {
        node = el('line', { x1: num(e.x1), y1: num(e.y1), x2: num(e.x2), y2: num(e.y2), stroke: color(e.stroke), 'stroke-width': num(e.sw) });
      } else if (e.k === 'path') {
        if (typeof e.d !== 'string' || !PATH.test(e.d)) continue;
        node = el('path', { d: e.d, fill: color(e.fill), opacity: op });
        if (e.stroke) { node.setAttribute('stroke', color(e.stroke)); node.setAttribute('stroke-width', num(e.sw)); node.setAttribute('stroke-linejoin', 'round'); node.setAttribute('stroke-linecap', 'round'); }
      } else if (e.k === 'circle') {
        node = el('circle', { cx: num(e.cx), cy: num(e.cy), r: num(e.r), fill: color(e.fill), opacity: op });
        if (e.stroke) { node.setAttribute('stroke', color(e.stroke)); node.setAttribute('stroke-width', num(e.sw)); }
      } else if (e.k === 'text') {
        node = el('text', { x: num(e.x), y: num(e.y), 'font-size': num(e.size), fill: color(e.fill), 'text-anchor': ['start', 'middle', 'end'].includes(e.anchor) ? e.anchor : 'start' });
        if (e.weight) node.setAttribute('font-weight', String(Number(e.weight) || 600));
        if (typeof e.rot === 'number') node.setAttribute('transform', `rotate(${num(e.rot)} ${num(e.x)} ${num(e.y)})`);
        node.textContent = String(e.s);
      }
      if (!node) continue;
      if (e.tip) { node.dataset.tip = String(e.tip); node.classList.add('mark'); }
      put(svg, node);
    }
    return svg;
  }

  // ---- 悬停提示 ----
  function tipBox() { return document.getElementById('tooltip'); }
  function showTip(text, x, y) {
    const box = tipBox();
    if (!box) return;
    clear(box);
    text.split('\n').forEach((line, i) => put(box, h('div', { class: i === 0 ? 'tip-head' : '' }, line)));
    box.classList.remove('hidden');
    const pad = 12;
    const r = box.getBoundingClientRect();
    let left = x + pad; let top = y + pad;
    if (left + r.width > window.innerWidth - 4) left = Math.max(4, x - r.width - pad);
    if (top + r.height > window.innerHeight - 4) top = Math.max(4, y - r.height - pad);
    box.style.left = left + 'px';
    box.style.top = top + 'px';
  }
  function hideTip() { const box = tipBox(); if (box) box.classList.add('hidden'); }
  function attachTips(svg) {
    svg.addEventListener('pointermove', (e) => {
      const tip = e.target && e.target.dataset ? e.target.dataset.tip : null;
      if (tip) showTip(tip, e.clientX, e.clientY); else hideTip();
    });
    svg.addEventListener('pointerleave', hideTip);
  }

  /** 把场景画进容器。返回 svg 元素。 */
  function render(container, scene, title) {
    clear(container);
    const svg = build(scene, title || '');
    attachTips(svg);
    put(container, svg);
    return svg;
  }

  // ---- 下载 ----
  function serialize(svg) {
    const copy = svg.cloneNode(true);
    // 导出的文件里用 <title> 承载提示文字（独立的 SVG 没有脚本）
    copy.querySelectorAll('[data-tip]').forEach((n) => {
      const tt = document.createElementNS(NS, 'title');
      tt.textContent = n.dataset.tip;
      put(n, tt);
      n.removeAttribute('data-tip');
      n.removeAttribute('class');
    });
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(copy);
  }
  function safeName(name) { return (String(name || 'chart').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim() || 'chart').slice(0, 80); }
  function downloadSVG(svg, name) {
    saveBlob(new Blob([serialize(svg)], { type: 'image/svg+xml;charset=utf-8' }), safeName(name) + '.svg');
  }
  function downloadPNG(svg, name) {
    return new Promise((resolve, reject) => {
      const w = Number(svg.getAttribute('width')) || 640;
      const hgt = Number(svg.getAttribute('height')) || 340;
      const url = URL.createObjectURL(new Blob([serialize(svg)], { type: 'image/svg+xml;charset=utf-8' }));
      const img = new Image();
      img.onload = () => {
        const scale = 2; // 2 倍像素密度，放进文档里不发虚
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(hgt * scale);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        canvas.toBlob((blob) => {
          if (!blob) { reject(new Error(t('chart.png_failed'))); return; }
          saveBlob(blob, safeName(name) + '.png');
          resolve();
        }, 'image/png');
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(t('chart.png_failed'))); };
      img.src = url;
    });
  }

  /** 一个完整的结果面板：图（或表）+ 备注 + 下载按钮。result 是 /api/explore 或磁贴接口的返回。 */
  function panel(result, opts) {
    opts = opts || {};
    const wrap = h('div', { class: 'chart-panel' });
    const title = opts.title || result.title || '';
    let svg = null;
    if (result.scene) {
      const box = h('div', { class: 'chart-box' });
      svg = render(box, result.scene, title);
      put(wrap, box);
    }
    (result.notes || []).forEach((n) => put(wrap, h('p', { class: 'note' }, n)));
    const tableBox = h('div', { class: result.scene ? 'chart-table hidden' : 'chart-table' });
    const fill = () => {
      if (tableBox.dataset.filled) return;
      tableBox.dataset.filled = '1';
      const tb = result.table || { columns: [], rows: [] };
      put(tableBox, dataTable(tb.columns, tb.rows.slice(0, opts.maxRows || 500)));
      if (tb.rows.length > (opts.maxRows || 500) || tb.clipped) put(tableBox, h('p', { class: 'note' }, t('common.rows_clipped', { n: opts.maxRows || 500 })));
    };
    if (!result.scene) fill();
    if (!opts.bare) {
      const bar = h('div', { class: 'chart-tools' });
      if (svg) {
        put(bar, 
          h('button', { type: 'button', class: 'btn btn-small', 'aria-pressed': 'false', onclick: (e) => { fill(); const on = tableBox.classList.toggle('hidden'); e.currentTarget.setAttribute('aria-pressed', String(!on)); } }, t('chart.show_table')),
          h('button', { type: 'button', class: 'btn btn-small', onclick: () => downloadSVG(svg, title) }, 'SVG'),
          h('button', { type: 'button', class: 'btn btn-small', onclick: (e) => busy(e.currentTarget, () => downloadPNG(svg, title)) }, 'PNG'));
      }
      (opts.tools || []).forEach((b) => put(bar, b));
      if (bar.childNodes.length) put(wrap, bar);
    }
    put(wrap, tableBox);
    return wrap;
  }

  return { render, panel, downloadSVG, downloadPNG, build, hideTip };
})();

// 图表层：把工作表上的图表渲染为悬浮 SVG，支持拖动、缩放、键盘操作、配置对话框、导出 PNG/SVG；数据变化时自动重绘
import { chartData, buildChart, vnodeToString, CHART_TYPES } from '../core/chart.js';
import { displayText } from '../core/datatools.js';
import { rangeName, parseRangeA1 } from '../core/refs.js';
import * as C from '../core/commands.js';
import { h, $, clear, svgFromVnode, download, safeFileName, clamp } from './dom.js';
import { t } from '../i18n/index.js';
import { dialog, regionAround } from './dialogs.js';

export class ChartLayer {
  constructor(app) {
    this.app = app; this.box = $('#grid-overlay'); this.nodes = new Map(); this.selected = null; this.timer = 0;
    this.box.addEventListener('wheel', (e) => { const sc = $('#grid-scroll'); sc.scrollTop += e.deltaY; sc.scrollLeft += e.deltaX; }, { passive: true });
  }
  specs() { return this.app.sheet ? this.app.sheet.charts : []; }
  vnode(spec, w, hgt, theme) {
    const app = this.app, sh = app.sheet;
    const data = chartData(spec, (r, c) => sh.valueAt(r, c), (r, c) => displayText(app.wb, sh, r, c, app.loc));
    return buildChart(spec, data, Math.round(w), Math.round(hgt), theme || app.theme, { noData: t('chart.noData'), chart: t('chart.chart') });
  }
  rebuild() {
    const ids = new Set(this.specs().map((s) => s.id));
    for (const [id, n] of this.nodes) if (!ids.has(id)) { n.remove(); this.nodes.delete(id); }
    for (const spec of this.specs()) {
      let n = this.nodes.get(spec.id);
      if (!n) { n = this.make(spec.id); this.nodes.set(spec.id, n); this.box.append(n); }
      this.render(n, spec);
    }
    if (this.selected && !ids.has(this.selected)) this.selected = null;
    this.position();
  }
  refresh() { if (!this.nodes.size) return; clearTimeout(this.timer); this.timer = setTimeout(() => { for (const spec of this.specs()) { const n = this.nodes.get(spec.id); if (n) this.render(n, spec); } }, 60); }
  render(n, spec) {
    const svg = svgFromVnode(this.vnode(spec, spec.w, spec.h));
    svg.setAttribute('width', '100%'); svg.setAttribute('height', '100%'); svg.setAttribute('preserveAspectRatio', 'none');
    n.querySelector('.chart-body').replaceChildren(svg);
    n.setAttribute('aria-label', (spec.title || t('chart.chart')) + ' — ' + t('chart.' + spec.type));
    n.classList.toggle('sel', this.selected === spec.id);
  }
  position() {
    const g = this.app.grid, z = g.z;
    const st = this.box.style;
    st.left = g.hw + 'px'; st.top = g.hh + 'px';
    for (const spec of this.specs()) {
      const n = this.nodes.get(spec.id);
      if (!n) continue;
      const s = n.style;
      s.left = (spec.x - g.sx) * z + 'px'; s.top = (spec.y - g.sy) * z + 'px'; s.width = spec.w * z + 'px'; s.height = spec.h * z + 'px';
    }
  }
  get(id) { return this.specs().find((s) => s.id === id); }
  update(id, patch, label = 'act.editChart') {
    const sh = this.app.sheet;
    return this.app.run(t(label), (tx) => C.setMeta(tx, sh, 'charts', sh.charts.map((s) => (s.id === id ? { ...s, ...patch } : s))));
  }
  select(id) { this.selected = id; for (const [k, n] of this.nodes) n.classList.toggle('sel', k === id); }
  removeSelected() { const id = this.selected; if (!id) return; const sh = this.app.sheet; this.selected = null; this.app.run(t('act.deleteChart'), (tx) => C.setMeta(tx, sh, 'charts', sh.charts.filter((s) => s.id !== id))); this.app.focusGrid(); }

  make(id) {
    const app = this.app;
    const handle = h('div', { class: 'chart-handle', 'aria-hidden': 'true' });
    const n = h('div', { class: 'chart', tabindex: '0', role: 'img', dataset: { chart: id } }, h('div', { class: 'chart-body' }), handle);
    let drag = null;
    const start = (e, mode) => {
      if (e.button === 2) return;
      const spec = this.get(id);
      if (!spec) return;
      this.select(id);
      if (app.readOnly) return;
      drag = { mode, x: e.clientX, y: e.clientY, spec: { ...spec }, moved: false };
      try { n.setPointerCapture(e.pointerId); } catch { /* 合成事件没有活动指针 */ }
      e.preventDefault(); e.stopPropagation();
      n.focus();
    };
    n.addEventListener('pointerdown', (e) => start(e, e.target === handle ? 'resize' : 'move'));
    n.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const z = app.grid.z, dx = (e.clientX - drag.x) / z, dy = (e.clientY - drag.y) / z;
      if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
      const s = n.style, sp = drag.spec;
      if (drag.mode === 'move') { drag.nx = Math.max(0, sp.x + dx); drag.ny = Math.max(0, sp.y + dy); s.left = (drag.nx - app.grid.sx) * z + 'px'; s.top = (drag.ny - app.grid.sy) * z + 'px'; }
      else { drag.nw = clamp(sp.w + dx, 160, 3000); drag.nh = clamp(sp.h + dy, 100, 3000); s.width = drag.nw * z + 'px'; s.height = drag.nh * z + 'px'; }
    });
    const end = (e) => {
      if (!drag) return;
      const d = drag; drag = null;
      try { n.releasePointerCapture(e.pointerId); } catch { /* 已释放 */ }
      if (!d.moved) return;
      if (d.mode === 'move') this.update(id, { x: Math.round(d.nx), y: Math.round(d.ny) }, 'act.moveChart'); else this.update(id, { w: Math.round(d.nw), h: Math.round(d.nh) }, 'act.resizeChart');
    };
    n.addEventListener('pointerup', end); n.addEventListener('pointercancel', end);
    n.addEventListener('dblclick', () => this.config(id));
    n.addEventListener('contextmenu', (e) => { e.preventDefault(); this.select(id); this.menu(id, e.clientX, e.clientY); });
    n.addEventListener('focus', () => this.select(id));
    n.addEventListener('keydown', (e) => {
      const spec = this.get(id);
      if (!spec) return;
      const step = e.shiftKey ? 1 : 10;
      const mv = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (mv) { if (e.altKey) this.update(id, { w: clamp(spec.w + mv[0], 160, 3000), h: clamp(spec.h + mv[1], 100, 3000) }, 'act.resizeChart'); else this.update(id, { x: Math.max(0, spec.x + mv[0]), y: Math.max(0, spec.y + mv[1]) }, 'act.moveChart'); }
      else if (e.key === 'Delete' || e.key === 'Backspace') this.removeSelected();
      else if (e.key === 'Enter') this.config(id);
      else if (e.key === 'Escape') { this.select(null); app.focusGrid(); }
      else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { const r = n.getBoundingClientRect(); this.menu(id, r.left + 20, r.top + 20); }
      else return;
      e.preventDefault(); e.stopPropagation();
    });
    return n;
  }
  menu(id, x, y) {
    const app = this.app;
    const items = [['act.editChart', () => this.config(id)], ['chart.exportPng', () => this.exportPng(id)], ['chart.exportSvg', () => this.exportSvg(id)], ['act.deleteChart', () => { this.select(id); this.removeSelected(); }]];
    const menu = h('div', { class: 'popup menu', role: 'menu' });
    const els = items.map(([label, fn]) => { const b = h('button', { class: 'menu-item', role: 'menuitem', tabindex: '-1' }, h('span', { class: 'mi-label', text: t(label) })); b.addEventListener('click', () => { app.menus.closePopups(); fn(); }); menu.append(b); return b; });
    menu.addEventListener('keydown', (e) => { const i = els.indexOf(document.activeElement); if (e.key === 'ArrowDown') els[(i + 1) % els.length].focus(); else if (e.key === 'ArrowUp') els[(i - 1 + els.length) % els.length].focus(); else if (e.key === 'Escape') { app.menus.closePopups(); app.focusGrid(); } else return; e.preventDefault(); e.stopPropagation(); });
    app.menus.closePopups(); app.menus.place(menu, x, y); els[0].focus();
  }

  /** 以当前选区新建图表并打开配置 */
  create() {
    const app = this.app, sh = app.sheet;
    if (app.readOnly) { app.toast(t('msg.readOnly')); return; }
    let g = app.curRange();
    if (g.r1 === g.r2 && g.c1 === g.c2) g = regionAround(sh, g.r1, g.c1);
    const ext = sh.extent();
    g = { r1: g.r1, c1: g.c1, r2: Math.min(g.r2, Math.max(g.r1, ext.rows - 1)), c2: Math.min(g.c2, Math.max(g.c1, ext.cols - 1)) };
    const id = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    const grid = app.grid;
    const spec = { id, type: 'column', range: g, x: Math.round(grid.colAx.pos(g.c2 + 1) + 24), y: Math.round(Math.max(grid.sy + 20, grid.rowAx.pos(g.r1))), w: 480, h: 300, title: '', stacked: false, headerRow: true, headerCol: true, byRow: false, legend: true, xTitle: '', yTitle: '' };
    if (app.run(t('act.insertChart'), (tx) => C.setMeta(tx, sh, 'charts', [...sh.charts, spec]))) { this.select(id); this.config(id); }
  }

  config(id) {
    const app = this.app, spec = this.get(id);
    if (!spec) return;
    const sel = (opts, v) => { const s = h('select', null, opts.map(([val, label]) => h('option', { value: val, text: label }))); s.value = v; return s; };
    const chk = (label, on) => { const i = h('input', { type: 'checkbox', checked: on }); return [h('label', { class: 'check' }, i, h('span', { text: label })), i]; };
    const type = sel(CHART_TYPES.map((x) => [x, t('chart.' + x)]), spec.type);
    const range = h('input', { type: 'text', value: spec.range ? rangeName(spec.range) : '', spellcheck: false });
    const title = h('input', { type: 'text', value: spec.title || '', maxLength: 200 }), xT = h('input', { type: 'text', value: spec.xTitle || '', maxLength: 100 }), yT = h('input', { type: 'text', value: spec.yTitle || '', maxLength: 100 });
    const [stE, st] = chk(t('chart.stacked'), spec.stacked), [hrE, hr] = chk(t('chart.headerRow'), spec.headerRow !== false), [hcE, hc] = chk(t('chart.headerCol'), spec.headerCol !== false), [brE, br] = chk(t('chart.byRow'), spec.byRow), [lgE, lg] = chk(t('chart.legend'), spec.legend !== false);
    const preview = h('div', { class: 'chart-preview' });
    const read = () => { const g = parseRangeA1(range.value); return { type: type.value, range: g ? { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 } : null, title: title.value, xTitle: xT.value, yTitle: yT.value, stacked: st.checked, headerRow: hr.checked, headerCol: hc.checked, byRow: br.checked, legend: lg.checked }; };
    const upd = () => { preview.replaceChildren(svgFromVnode(this.vnode({ ...spec, ...read() }, 420, 240))); };
    const f = (label, el) => h('label', { class: 'field' }, h('span', { class: 'field-label', text: label }), el);
    const body = h('div', { class: 'two-col' }, h('div', null, f(t('chart.type'), type), f(t('chart.range'), range), f(t('chart.title'), title), f(t('chart.xTitle'), xT), f(t('chart.yTitle'), yT), stE, hrE, hcE, brE, lgE), h('div', null, preview));
    body.addEventListener('input', upd); body.addEventListener('change', upd); upd();
    dialog(app, { title: t('act.editChart'), wide: true, body, buttons: [
      { label: t('act.deleteChart'), danger: true, onClick: () => { this.select(id); this.removeSelected(); } },
      { label: t('chart.exportPng'), onClick: () => { this.exportPng(id, read()); return false; } }, { label: t('chart.exportSvg'), onClick: () => { this.exportSvg(id, read()); return false; } },
      { label: t('dlg.cancel') }, { label: t('dlg.ok'), primary: true, onClick: () => { const p = read(); if (!p.range) { app.toast(t('msg.badReference'), 'error'); return false; } if (!app.readOnly) this.update(id, p); return true; } }] });
  }
  svgString(id, patch) {
    const spec = { ...this.get(id), ...patch };
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + vnodeToString(this.vnode(spec, spec.w, spec.h, 'light'));
  }
  fileName(id, ext) { const spec = this.get(id); return safeFileName((spec.title || (this.app.doc ? this.app.doc.name : 'chart') + '-chart')) + ext; }
  exportSvg(id, patch) { download(this.svgString(id, patch), this.fileName(id, '.svg'), 'image/svg+xml'); }
  exportPng(id, patch) {
    const spec = this.get(id);
    const url = URL.createObjectURL(new Blob([this.svgString(id, patch)], { type: 'image/svg+xml' }));
    const img = new Image();
    img.onload = () => {
      const scale = 2, cv = h('canvas', { width: spec.w * scale, height: spec.h * scale });
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      cv.toBlob((blob) => { if (blob) { download(blob, this.fileName(id, '.png'), 'image/png'); this.app.lastPng = blob.size; } else this.app.toast(t('msg.exportFailed'), 'error'); }, 'image/png');
    };
    img.onerror = () => { URL.revokeObjectURL(url); this.app.toast(t('msg.exportFailed'), 'error'); };
    img.src = url;
  }
}
void clear;

// 菜单栏、工具栏、右键菜单、弹出面板（调色板/边框）、工作表标签栏
import { h, $, clear, clamp } from './dom.js';
import { t, LANGS } from '../i18n/index.js';
import { shortcutFor } from './actions.js';
import { resolveFormat } from '../core/numfmt.js';
import { CURRENCY_FORMATS } from '../core/locale.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
// 图标：24×24 网格上的路径数据（全部自绘，无外部资源）
const ICONS = {
  undo: 'M9 7 4 12l5 5M4 12h10a5 5 0 0 1 0 10h-3', redo: 'm15 7 5 5-5 5M20 12H10a5 5 0 0 0 0 10h3',
  painter: 'M5 4h12v5H5zM17 6h2v6h-8v3M9 15h4v6H9z', textColor: 'M7 17 12 4l5 13M9 12h6', fillColor: 'm6 12 6-7 6 7-6 6zM4 21h16',
  borders: 'M4 4h16v16H4zM12 4v16M4 12h16', alignLeft: 'M4 6h16M4 10h10M4 14h16M4 18h10', alignCenter: 'M4 6h16M7 10h10M4 14h16M7 18h10', alignRight: 'M4 6h16M10 10h10M4 14h16M10 18h10',
  wrap: 'M4 6h16M4 12h13a3 3 0 0 1 0 6h-4m2-2-2 2 2 2M4 18h6', merge: 'M4 5h16v14H4zM8 12h8m-6-2-2 2 2 2m4-4 2 2-2 2',
  decInc: 'M4 17h2M9 8v9M13 12a2 2 0 0 1 4 0v3a2 2 0 0 1-4 0zM19 8l2 2-2 2', decDec: 'M4 17h2M9 8v9M13 12a2 2 0 0 1 4 0v3a2 2 0 0 1-4 0zM21 8l-2 2 2 2',
  autosum: 'M17 5H7l6 7-6 7h10', sortAsc: 'M6 5v14m-3-3 3 3 3-3M13 7h4M13 12h6M13 17h8', sortDesc: 'M6 5v14m-3-3 3 3 3-3M13 7h8M13 12h6M13 17h4',
  filter: 'M4 5h16l-6 8v6l-4-2v-4z', chart: 'M4 20V4M4 20h16M8 17v-5M12 17V8M16 17v-7', comment: 'M4 5h16v11H10l-4 4v-4H4z',
  plus: 'M12 5v14M5 12h14', menu: 'M4 6h16M4 12h16M4 18h16', sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2', moon: 'M20 14A8 8 0 1 1 10 4a6 6 0 0 0 10 10z',
  find: 'M10 4a6 6 0 1 0 0 12 6 6 0 0 0 0-12zm5 11 5 5', close: 'M6 6l12 12M18 6 6 18', check: 'm5 12 5 5 9-10', grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
  percent: 'M6 18 18 6M7 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM17 14a2 2 0 1 0 0 4 2 2 0 0 0 0-4z', currency: 'M8 4l4 7 4-7M12 11v9M8 13h8M8 16h8', freeze: 'M4 4h16v16H4zM4 9h16M9 4v16',
};
export function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'icon'); svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', ICONS[name] || ''); p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '1.8'); p.setAttribute('stroke-linecap', 'round'); p.setAttribute('stroke-linejoin', 'round');
  svg.append(p);
  return svg;
}

const MENUS = [
  ['file', 'F', ['newDoc', 'openDocs', 'importFile', '-', 'exportXlsx', 'exportCsv', 'exportTsv', 'exportJson', '-', 'saveVersion', 'versionHistory', '-', 'print']],
  ['edit', 'E', ['undo', 'redo', '-', 'cut', 'copy', 'paste', 'pasteSpecial', '-', 'find', 'replace', '-', 'clearContents', 'clearFormats', 'clearAll']],
  ['view', 'V', ['#menu.freeze', 'freezeNone', 'freezeRow1', 'freezeCol1', 'freezeAtSelection', '-', 'showFormulas', 'toggleGrid', '-', 'zoomIn', 'zoomOut', 'zoomReset', '-', 'toggleTheme']],
  ['insert', 'I', ['insertRowAbove', 'insertRowBelow', 'insertColLeft', 'insertColRight', '-', 'insertSheet', 'insertChart', 'editComment', '-', 'insertDate', 'insertTime', 'autosum']],
  ['format', 'O', ['numberFormat', 'fmtGeneral', 'fmtNumber', 'fmtCNY', 'fmtJPY', 'fmtUSD', 'fmtPercent', 'fmtDate', 'fmtTime', '-', 'bold', 'italic', 'underline', 'strike', '-', 'alignLeft', 'alignCenter', 'alignRight', 'valignTop', 'valignMiddle', 'valignBottom', 'wrap', 'mergeToggle', '-', 'condFormat', 'formatPainter', '-', 'rowHeight', 'colWidth', 'autoFitRows', 'autoFitCols', 'hideRows', 'unhideRows', 'hideCols', 'unhideCols']],
  ['data', 'D', ['sortAsc', 'sortDesc', 'sortDialog', '-', 'filterToggle', 'validation', 'names', '-', 'recalc']],
  ['help', 'H', ['shortcuts', 'functionList', 'about']],
];
const CONTEXT = {
  cell: ['cut', 'copy', 'paste', 'pasteSpecial', '-', 'insertRowAbove', 'insertRowBelow', 'insertColLeft', 'insertColRight', 'deleteRows', 'deleteCols', '-', 'clearContents', 'clearFormats', '-', 'editComment', 'deleteComment', '-', 'sortAsc', 'sortDesc', 'filterToggle', '-', 'numberFormat', 'condFormat', 'validation', 'insertChart'],
  colhdr: ['cut', 'copy', 'paste', '-', 'insertColLeft', 'insertColRight', 'deleteCols', 'clearContents', '-', 'colWidth', 'autoFitCols', 'hideCols', 'unhideCols', '-', 'sortAsc', 'sortDesc', 'freezeAtSelection'],
  rowhdr: ['cut', 'copy', 'paste', '-', 'insertRowAbove', 'insertRowBelow', 'deleteRows', 'clearContents', '-', 'rowHeight', 'autoFitRows', 'hideRows', 'unhideRows', '-', 'freezeAtSelection'],
  corner: ['copy', 'clearContents', 'clearFormats', 'clearAll'],
  tab: ['renameSheet', 'duplicateSheet', 'deleteSheet', '-', 'sheetLeft', 'sheetRight', '-', 'sheetColorPick', 'insertSheet'],
};
export const PALETTE = ['#000000', '#434343', '#666666', '#999999', '#cccccc', '#efefef', '#ffffff', '#980000', '#ff0000', '#ff9900', '#ffff00', '#00ff00', '#00ffff', '#4a86e8', '#0000ff', '#9900ff', '#ff00ff',
  '#e6b8af', '#f4cccc', '#fce5cd', '#fff2cc', '#d9ead3', '#d0e0e3', '#c9daf8', '#cfe2f3', '#d9d2e9', '#ead1dc', '#cc4125', '#e06666', '#f6b26b', '#ffd966', '#93c47d', '#76a5af', '#6d9eeb', '#6fa8dc', '#8e7cc3', '#c27ba0',
  '#85200c', '#990000', '#b45f06', '#bf9000', '#38761d', '#134f5c', '#1155cc', '#0b5394', '#351c75', '#741b47'];
const FONT_SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48];
const NUM_FORMATS = [['fmtGeneral', null], ['fmtNumber', '#,##0.00'], ['fmtCNY', CURRENCY_FORMATS.CNY], ['fmtJPY', CURRENCY_FORMATS.JPY], ['fmtUSD', CURRENCY_FORMATS.USD], ['fmtPercent', '0%'], ['fmtScientific', '0.00E+00'], ['fmtDate', '@date'], ['fmtLongDate', '@longdate'], ['fmtTime', '@time'], ['fmtDateTime', '@datetime'], ['fmtText', '@']];

export class Menus {
  constructor(app) {
    this.app = app; this.pop = null; this.openMenu = -1; this.toggles = [];
    document.addEventListener('pointerdown', (e) => { if (this.pop && !this.pop.contains(e.target) && !e.target.closest('.menubar')) this.closePopups(); }, true);
    const langSel = $('#lang-select');
    for (const [id, name] of LANGS) langSel.append(h('option', { value: id, text: name }));
  }

  build() { this.buildMenubar(); this.buildToolbar(); this.renderTabs(); this.updateState(); $('#btn-theme').replaceChildren(icon(this.app.theme === 'dark' ? 'sun' : 'moon')); }

  // ---------------------------------------------------------------- 菜单栏
  buildMenubar() {
    const bar = clear($('#menubar'));
    this.menuButtons = MENUS.map(([id, key, items], i) => {
      const b = h('button', { class: 'menu-btn', role: 'menuitem', 'aria-haspopup': 'true', 'aria-expanded': 'false', dataset: { menu: id, key }, text: t('menu.' + id) });
      b.addEventListener('click', () => (this.openMenu === i ? this.closePopups() : this.showMenu(i)));
      b.addEventListener('pointerenter', () => { if (this.openMenu >= 0 && this.openMenu !== i) this.showMenu(i); });
      b.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight') { this.menuButtons[(i + 1) % MENUS.length].focus(); e.preventDefault(); }
        else if (e.key === 'ArrowLeft') { this.menuButtons[(i - 1 + MENUS.length) % MENUS.length].focus(); e.preventDefault(); }
        else if (e.key === 'ArrowDown') { this.showMenu(i, true); e.preventDefault(); }
        else if (e.key === 'Escape') { this.app.focusGrid(); }
      });
      void items;
      bar.append(b);
      return b;
    });
  }
  showMenu(i, focusFirst = true) {
    const b = this.menuButtons[i], r = b.getBoundingClientRect();
    this.popup(MENUS[i][2], r.left, r.bottom, { menubar: i, focusFirst });
    this.openMenu = i;
    this.menuButtons.forEach((x, k) => x.setAttribute('aria-expanded', k === i ? 'true' : 'false'));
  }
  openByAccessKey(k) {
    const i = MENUS.findIndex((m) => m[1].toLowerCase() === k.toLowerCase());
    if (i < 0) return false;
    this.showMenu(i);
    return true;
  }
  context(kind, x, y) { this.popup(CONTEXT[kind] || CONTEXT.cell, x, y, { focusFirst: true }); }

  /** 弹出菜单：items 为动作 id、'-' 分隔线或 '#i18n键' 小标题 */
  popup(items, x, y, opts = {}) {
    this.closePopups();
    const app = this.app;
    const menu = h('div', { class: 'popup menu', role: 'menu' });
    const els = [];
    for (const it of items) {
      if (it === '-') { menu.append(h('div', { class: 'sep', role: 'separator' })); continue; }
      if (it[0] === '#') { menu.append(h('div', { class: 'menu-head', text: t(it.slice(1)) })); continue; }
      if (it === 'sheetColorPick') {
        const row = h('button', { class: 'menu-item', role: 'menuitem', tabindex: '-1' }, h('span', { class: 'mi-check' }), h('span', { class: 'mi-label', text: t('act.sheetColor') }));
        row.addEventListener('click', () => { const r = row.getBoundingClientRect(); this.colorPopup(r.right, r.top, app.sheet.color, (c) => app.actions.sheetColor.run(c)); });
        menu.append(row); els.push(row);
        continue;
      }
      const a = app.actions[it];
      if (!a) continue;
      const enabled = (!a.enabled || a.enabled()) && !(app.readOnly && !READ_OK.has(it));
      const checked = a.checked ? a.checked() : null;
      const row = h('button', { class: 'menu-item', role: checked === null ? 'menuitem' : 'menuitemcheckbox', tabindex: '-1', disabled: !enabled, dataset: { action: it } },
        h('span', { class: 'mi-check' }, checked ? icon('check') : null), h('span', { class: 'mi-label', text: t('act.' + it) }), h('span', { class: 'mi-key', text: shortcutFor(it) }));
      if (checked !== null) row.setAttribute('aria-checked', checked ? 'true' : 'false');
      row.addEventListener('click', () => { this.closePopups(); app.focusGrid(); a.run(); });
      menu.append(row); els.push(row);
    }
    menu.addEventListener('keydown', (e) => {
      const cur = els.indexOf(document.activeElement);
      const go = (d) => { let k = cur; for (let n = 0; n < els.length; n++) { k = (k + d + els.length) % els.length; if (!els[k].disabled) { els[k].focus(); break; } } };
      if (e.key === 'ArrowDown') { go(1); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { go(-1); e.preventDefault(); }
      else if (e.key === 'Home') { els.find((x) => !x.disabled)?.focus(); e.preventDefault(); }
      else if (e.key === 'End') { [...els].reverse().find((x) => !x.disabled)?.focus(); e.preventDefault(); }
      else if (e.key === 'Escape') { const mb = opts.menubar; this.closePopups(); if (mb !== undefined) this.menuButtons[mb].focus(); else app.focusGrid(); e.preventDefault(); }
      else if (e.key === 'Tab') { this.closePopups(); app.focusGrid(); e.preventDefault(); }
      else if (opts.menubar !== undefined && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) { this.showMenu((opts.menubar + (e.key === 'ArrowRight' ? 1 : -1) + MENUS.length) % MENUS.length); e.preventDefault(); }
      e.stopPropagation();
    });
    this.place(menu, x, y);
    if (opts.focusFirst) { const first = els.find((x) => !x.disabled); if (first) first.focus(); }
    return menu;
  }
  place(el, x, y) {
    $('#layer').append(el);
    this.pop = el;
    const w = el.offsetWidth, hgt = el.offsetHeight;
    el.style.left = clamp(x, 4, Math.max(4, window.innerWidth - w - 4)) + 'px';
    el.style.top = (y + hgt > window.innerHeight - 4 ? Math.max(4, window.innerHeight - hgt - 4) : y) + 'px';
  }
  closePopups(onlyFloating) {
    if (onlyFloating && this.pop && this.pop.classList.contains('menu')) return;
    if (this.pop) { this.pop.remove(); this.pop = null; }
    if (this.openMenu >= 0) { this.openMenu = -1; if (this.menuButtons) this.menuButtons.forEach((x) => x.setAttribute('aria-expanded', 'false')); }
  }

  /** 调色板弹窗 */
  colorPopup(x, y, current, onPick) {
    this.closePopups();
    const box = h('div', { class: 'popup palette', role: 'dialog', 'aria-label': t('dlg.colors') });
    const none = h('button', { class: 'btn small wide', text: t('dlg.noColor'), onclick: () => { this.closePopups(); onPick(null); this.app.focusGrid(); } });
    const grid = h('div', { class: 'swatches' });
    for (const c of PALETTE) {
      const s = h('button', { class: 'swatch' + (c === current ? ' on' : ''), title: c, 'aria-label': c });
      s.style.background = c;
      s.addEventListener('click', () => { this.closePopups(); onPick(c); this.app.focusGrid(); });
      grid.append(s);
    }
    const custom = h('input', { type: 'color', value: current || '#1a7f5a', 'aria-label': t('dlg.customColor') });
    custom.addEventListener('change', () => { this.closePopups(); onPick(custom.value.toLowerCase()); this.app.focusGrid(); });
    box.append(none, grid, h('label', { class: 'row' }, h('span', { text: t('dlg.customColor') }), custom));
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape') { this.closePopups(); this.app.focusGrid(); } e.stopPropagation(); });
    this.place(box, x, y);
    none.focus();
  }
  borderPopup(x, y) {
    this.closePopups();
    const app = this.app;
    const box = h('div', { class: 'popup borders', role: 'dialog', 'aria-label': t('act.borders') });
    const styleSel = h('select', { 'aria-label': t('dlg.lineStyle') }, ['thin', 'medium', 'thick', 'dashed', 'dotted'].map((s) => h('option', { value: s, text: t('border.' + s) })));
    const color = h('input', { type: 'color', value: '#000000', 'aria-label': t('dlg.lineColor') });
    const cur = (app.borderLine || 'thin #000000').split(' ');
    styleSel.value = cur[0]; color.value = cur[1];
    const kinds = h('div', { class: 'border-kinds' });
    for (const k of ['all', 'outer', 'inner', 'top', 'bottom', 'left', 'right', 'none']) {
      kinds.append(h('button', { class: 'btn small', text: t('border.' + k), onclick: () => { app.borderLine = styleSel.value + ' ' + color.value.toLowerCase(); this.closePopups(); app.actions['border' + k[0].toUpperCase() + k.slice(1)].run(app.borderLine); app.focusGrid(); } }));
    }
    box.append(kinds, h('div', { class: 'row' }, styleSel, color));
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape') { this.closePopups(); app.focusGrid(); } e.stopPropagation(); });
    this.place(box, x, y);
    kinds.firstChild.focus();
  }

  // ---------------------------------------------------------------- 工具栏
  buildToolbar() {
    const app = this.app, bar = clear($('#toolbar'));
    this.toggles = [];
    const btn = (id, ic, extra = {}) => {
      const b = h('button', { class: 'tb-btn', title: t('act.' + id) + (shortcutFor(id) ? ` (${shortcutFor(id)})` : ''), 'aria-label': t('act.' + id), dataset: { action: id } }, typeof ic === 'string' && ICONS[ic] ? icon(ic) : h('span', { class: 'tb-glyph ' + (extra.cls || ''), text: ic }));
      b.addEventListener('mousedown', (e) => e.preventDefault()); // 不抢走网格焦点
      b.addEventListener('click', (e) => { if (extra.onclick) extra.onclick(b, e); else app.actions[id].run(); if (!extra.keepFocus) app.focusGrid(); });
      if (app.actions[id] && (app.actions[id].checked || app.actions[id].enabled)) this.toggles.push([b, app.actions[id]]);
      return b;
    };
    const sep = () => h('span', { class: 'tb-sep', role: 'separator' });
    const colorBtn = (id, ic, key) => btn(id, ic, { keepFocus: true, onclick: (b) => { const r = b.getBoundingClientRect(); const a = app.sel.active; this.colorPopup(r.left, r.bottom + 2, (app.wb.styles[app.sheet.styleAt(a.r, a.c)] || {})[key], (c) => app.actions[id].run(c)); } });
    this.fontSel = h('select', { class: 'tb-select', 'aria-label': t('act.fontSize'), title: t('act.fontSize') }, FONT_SIZES.map((s) => h('option', { value: s, text: s })));
    this.fontSel.addEventListener('change', () => { app.actions.fontSize.run(this.fontSel.value); app.focusGrid(); });
    this.fmtSel = h('select', { class: 'tb-select wide', 'aria-label': t('act.numberFormat'), title: t('act.numberFormat') }, [...NUM_FORMATS.map(([id]) => h('option', { value: id, text: t('act.' + id) })), h('option', { value: 'custom', text: t('fmt.custom') })]);
    this.fmtSel.addEventListener('change', () => { const v = this.fmtSel.value; if (v === 'custom') app.actions.numberFormat.run(); else { app.actions[v].run(); app.focusGrid(); } });
    this.zoomSel = h('select', { class: 'tb-select', 'aria-label': t('act.zoom'), title: t('act.zoom') }, [50, 75, 90, 100, 125, 150, 200, 300].map((z) => h('option', { value: z, text: z + '%' })));
    this.zoomSel.addEventListener('change', () => { app.setZoom(Number(this.zoomSel.value) / 100); app.focusGrid(); });
    bar.append(
      btn('undo', 'undo'), btn('redo', 'redo'), btn('formatPainter', 'painter'), sep(),
      this.fontSel, btn('bold', 'B', { cls: 'g-b' }), btn('italic', 'I', { cls: 'g-i' }), btn('underline', 'U', { cls: 'g-u' }), btn('strike', 'S', { cls: 'g-s' }),
      colorBtn('textColor', 'textColor', 'fc'), colorBtn('fillColor', 'fillColor', 'bg'),
      btn('borders', 'borders', { keepFocus: true, onclick: (b) => { const r = b.getBoundingClientRect(); this.borderPopup(r.left, r.bottom + 2); } }), sep(),
      btn('alignLeft', 'alignLeft'), btn('alignCenter', 'alignCenter'), btn('alignRight', 'alignRight'), btn('wrap', 'wrap'), btn('mergeToggle', 'merge'), sep(),
      this.fmtSel, btn('fmtCurrency', 'currency'), btn('fmtPercent', 'percent'), btn('decDec', 'decDec'), btn('decInc', 'decInc'), sep(),
      btn('autosum', 'autosum'), btn('sortAsc', 'sortAsc'), btn('sortDesc', 'sortDesc'), btn('filterToggle', 'filter'), btn('insertChart', 'chart'), btn('editComment', 'comment'), btn('find', 'find'), sep(),
      this.zoomSel,
    );
    // 工具栏内方向键移动焦点（roving tabindex）
    const items = [...bar.querySelectorAll('button, select')];
    items.forEach((el, i) => { el.tabIndex = i === 0 ? 0 : -1; });
    bar.onkeydown = (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') { if (e.key === 'Escape') app.focusGrid(); return; }
      if (e.target.tagName === 'SELECT') return;
      const i = items.indexOf(document.activeElement);
      const n = items[(i + (e.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length];
      items.forEach((el) => { el.tabIndex = -1; }); n.tabIndex = 0; n.focus(); e.preventDefault();
    };
  }

  updateState() {
    const app = this.app;
    if (!app.wb || !this.fontSel) return;
    for (const [b, a] of this.toggles) {
      if (a.checked) { const on = !!a.checked(); b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }
      if (a.enabled) b.disabled = !a.enabled();
    }
    const a = app.sel.active, st = app.wb.styles[app.sheet.styleAt(a.r, a.c)] || {};
    const fs = String(st.fs || 11);
    if (![...this.fontSel.options].some((o) => o.value === fs)) this.fontSel.append(h('option', { value: fs, text: fs }));
    this.fontSel.value = fs;
    const nf = st.nf || null;
    const hit = NUM_FORMATS.find(([, f]) => f === nf);
    this.fmtSel.value = hit ? hit[0] : 'custom';
    this.fmtSel.title = t('act.numberFormat') + ': ' + resolveFormat(nf, app.loc);
    const z = String(Math.round(app.zoom * 100));
    if (![...this.zoomSel.options].some((o) => o.value === z)) this.zoomSel.append(h('option', { value: z, text: z + '%' }));
    this.zoomSel.value = z;
    $('#btn-theme').replaceChildren(icon(app.theme === 'dark' ? 'sun' : 'moon'));
    $('#btn-theme').setAttribute('aria-label', t('act.toggleTheme')); $('#btn-theme').title = t('act.toggleTheme');
  }

  // ---------------------------------------------------------------- 工作表标签
  renderTabs() {
    const app = this.app, box = clear($('#sheet-tabs'));
    if (!app.wb) return;
    const add = h('button', { class: 'tab-add', title: t('act.insertSheet'), 'aria-label': t('act.insertSheet') }, icon('plus'));
    add.addEventListener('click', () => app.actions.insertSheet.run());
    box.append(add);
    const list = h('div', { class: 'tab-list', role: 'tablist', 'aria-label': t('a11y.sheets') });
    app.wb.sheets.forEach((sh, i) => {
      const on = sh === app.sheet;
      const tab = h('button', { class: 'tab' + (on ? ' on' : ''), role: 'tab', 'aria-selected': on ? 'true' : 'false', tabindex: on ? '0' : '-1', dataset: { sheet: sh.id }, title: sh.name }, h('span', { class: 'tab-name', text: sh.name }));
      if (sh.color) { tab.style.boxShadow = `inset 0 -3px 0 ${sh.color}`; }
      tab.addEventListener('click', () => { app.switchSheet(sh.id); app.focusGrid(); });
      tab.addEventListener('dblclick', () => app.actions.renameSheet.run());
      tab.addEventListener('contextmenu', (e) => { e.preventDefault(); app.switchSheet(sh.id); this.context('tab', e.clientX, e.clientY - 4); });
      tab.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { const n = app.wb.sheets[(i + (e.key === 'ArrowRight' ? 1 : -1) + app.wb.sheets.length) % app.wb.sheets.length]; app.switchSheet(n.id); $(`.tab[data-sheet="${n.id}"]`)?.focus(); e.preventDefault(); }
        else if (e.key === 'F2') app.actions.renameSheet.run();
        else if (e.key === 'Delete') app.actions.deleteSheet.run();
        else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { const r = tab.getBoundingClientRect(); this.context('tab', r.left, r.top - 4); e.preventDefault(); }
        else if (e.key === 'Escape') app.focusGrid();
      });
      // 拖动排序
      tab.draggable = true;
      tab.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/x-gridcraft-sheet', String(sh.id)); e.dataTransfer.effectAllowed = 'move'; });
      tab.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('text/x-gridcraft-sheet')) { e.preventDefault(); tab.classList.add('drop'); } });
      tab.addEventListener('dragleave', () => tab.classList.remove('drop'));
      tab.addEventListener('drop', (e) => {
        e.preventDefault(); tab.classList.remove('drop');
        const id = Number(e.dataTransfer.getData('text/x-gridcraft-sheet'));
        if (id && id !== sh.id) app.run(t('act.moveSheet'), (tx) => tx.do({ t: 'moveSheet', id, to: i }));
      });
      list.append(tab);
    });
    box.append(list);
    const on = list.querySelector('.tab.on');
    if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

// 只读模式下仍可用的动作
const READ_OK = new Set(['copy', 'find', 'selectAll', 'openDocs', 'newDoc', 'exportXlsx', 'exportCsv', 'exportTsv', 'exportJson', 'print', 'shortcuts', 'functionList', 'about', 'showFormulas', 'toggleGrid', 'zoomIn', 'zoomOut', 'zoomReset', 'toggleTheme', 'versionHistory', 'importFile', 'nextSheet', 'prevSheet']);

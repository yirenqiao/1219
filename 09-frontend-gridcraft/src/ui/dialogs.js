// 对话框与面板：通用模态框、查找替换、排序、筛选、数据验证、条件格式、数字格式、命名区域、打印、版本历史、快捷键、函数列表等
import { h, $, clear, clamp } from './dom.js';
import { t } from '../i18n/index.js';
import * as C from '../core/commands.js';
import { rangeName, parseRangeA1, cellName, colName, rangesIntersect, parseA1, MAX_ROWS, MAX_COLS } from '../core/refs.js';
import { formatValue, resolveFormat } from '../core/numfmt.js';
import { CURRENCY_FORMATS } from '../core/locale.js';
import { slotFormula, slotVal } from '../core/model.js';
import { displayText, distinctValues, validationAt, validationList as listOf } from '../core/datatools.js';
import { FUNCS } from '../core/formula/eval.js';
import { parseFormula } from '../core/formula/parser.js';
import { parseDoc } from '../core/docformat.js';
import { editText } from './editor.js';
import { SHORTCUT_LIST, comboLabel } from './actions.js';
import { absRef } from './app.js';
import * as store from './storage.js';

// ---------------------------------------------------------------- 基础设施
/** 模态对话框（焦点圈定、Esc 关闭、关闭后把焦点还给网格） */
export function dialog(app, { title, body, buttons = [], wide, onClose }) {
  app.menus.closePopups();
  const titleId = 'dlg-' + Math.random().toString(36).slice(2, 8);
  const box = h('div', { class: 'dialog' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId });
  const back = h('div', { class: 'dialog-backdrop' }, box);
  let closed = false;
  const close = (result) => { if (closed) return; closed = true; back.remove(); if (onClose) onClose(result); if (!$('.dialog-backdrop') && $('#welcome').hidden) app.focusGrid(); };
  const foot = h('div', { class: 'dialog-foot' });
  for (const b of buttons) {
    const el = h('button', { class: 'btn' + (b.primary ? ' primary' : '') + (b.danger ? ' danger' : ''), text: b.label, type: 'button' });
    el.addEventListener('click', async () => { const r = b.onClick ? await b.onClick() : undefined; if (r !== false) close(r); });
    if (b.primary) box.dataset.hasPrimary = '1';
    foot.append(el);
    b.el = el;
  }
  box.append(h('div', { class: 'dialog-head' }, h('h2', { id: titleId, text: title }), h('button', { class: 'icon-btn', 'aria-label': t('dlg.close'), text: '×', onclick: () => close(null) })), h('div', { class: 'dialog-body' }, body), foot);
  back.addEventListener('mousedown', (e) => { if (e.target === back) close(null); });
  box.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(null); return; }
    if (e.key === 'Enter' && !e.isComposing && e.target.tagName !== 'TEXTAREA' && e.target.tagName !== 'BUTTON' && e.target.tagName !== 'SELECT') { const p = buttons.find((b) => b.primary); if (p) { e.preventDefault(); p.el.click(); } return; }
    if (e.key === 'Tab') {
      const f = [...box.querySelectorAll('button, input, select, textarea, [tabindex="0"]')].filter((x) => !x.disabled && x.offsetParent !== null);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { last.focus(); e.preventDefault(); } else if (!e.shiftKey && document.activeElement === last) { first.focus(); e.preventDefault(); }
    }
  });
  $('#layer').append(back);
  const first = box.querySelector('.dialog-body input, .dialog-body select, .dialog-body textarea, .dialog-body button') || foot.querySelector('button');
  if (first) { first.focus(); if (first.select && first.type !== 'checkbox' && first.type !== 'file' && first.type !== 'color') first.select(); }
  return { el: box, close };
}
const field = (label, control, hint) => h('label', { class: 'field' }, h('span', { class: 'field-label', text: label }), control, hint ? h('span', { class: 'field-hint', text: hint }) : null);
const check = (label, checked) => { const i = h('input', { type: 'checkbox', checked }); return { el: h('label', { class: 'check' }, i, h('span', { text: label })), input: i }; };
const select = (opts, value) => { const s = h('select', null, opts.map(([v, label]) => h('option', { value: v, text: label }))); if (value !== undefined) s.value = value; return s; };

export function prompt(app, title, label, value = '', type = 'text') {
  return new Promise((resolve) => {
    const input = type === 'textarea' ? h('textarea', { rows: 5, value }) : h('input', { type, value });
    dialog(app, { title, body: field(label, input), buttons: [{ label: t('dlg.cancel'), onClick: () => null }, { label: t('dlg.ok'), primary: true, onClick: () => input.value }], onClose: (r) => resolve(r === undefined ? null : r) });
  });
}
export function confirm(app, title, message, danger = true) {
  return new Promise((resolve) => {
    dialog(app, { title, body: h('p', { text: message }), buttons: [{ label: t('dlg.cancel'), onClick: () => false }, { label: t('dlg.ok'), primary: true, danger, onClick: () => true }], onClose: (r) => resolve(r === true) });
  });
}
export function progress(app, text) {
  const bar = h('progress', { max: 100, value: 0 });
  const info = h('div', { class: 'field-hint', text: '' });
  const back = h('div', { class: 'dialog-backdrop' }, h('div', { class: 'dialog', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': text }, h('div', { class: 'dialog-body' }, h('p', { text }), bar, info)));
  $('#layer').append(back);
  return { set(pct, rows) { bar.value = pct; if (rows) info.textContent = t('msg.rowsRead', { n: rows }); }, close() { back.remove(); } };
}

/** a 减去 b 得到的矩形列表 */
export function subtractRange(a, b) {
  if (!rangesIntersect(a, b)) return [a];
  const out = [];
  if (a.r1 < b.r1) out.push({ r1: a.r1, r2: b.r1 - 1, c1: a.c1, c2: a.c2 });
  if (a.r2 > b.r2) out.push({ r1: b.r2 + 1, r2: a.r2, c1: a.c1, c2: a.c2 });
  const r1 = Math.max(a.r1, b.r1), r2 = Math.min(a.r2, b.r2);
  if (a.c1 < b.c1) out.push({ r1, r2, c1: a.c1, c2: b.c1 - 1 });
  if (a.c2 > b.c2) out.push({ r1, r2, c1: b.c2 + 1, c2: a.c2 });
  return out;
}
const cutOut = (list, sel) => list.map((x) => ({ ...x, ranges: x.ranges.flatMap((g) => sel.reduce((acc, s) => acc.flatMap((p) => subtractRange(p, s)), [g])) })).filter((x) => x.ranges.length);

/** 单元格所在的连续数据区域 */
export function regionAround(sh, r, c) {
  const ext = sh.extent();
  const g = { r1: r, c1: c, r2: r, c2: c };
  const rowHas = (rr, a, b) => { for (let cc = a; cc <= b; cc++) if (sh.valueAt(rr, cc) !== null) return true; return false; };
  const colHas = (cc, a, b) => { for (let rr = a; rr <= b; rr++) if (sh.valueAt(rr, cc) !== null) return true; return false; };
  let grew = true, guard = 0;
  while (grew && guard++ < 100000) {
    grew = false;
    if (g.r1 > 0 && rowHas(g.r1 - 1, Math.max(0, g.c1 - 1), Math.min(ext.cols, g.c2 + 1))) { g.r1--; grew = true; }
    if (g.r2 < ext.rows - 1 && rowHas(g.r2 + 1, Math.max(0, g.c1 - 1), Math.min(ext.cols, g.c2 + 1))) { g.r2++; grew = true; }
    if (g.c1 > 0 && colHas(g.c1 - 1, g.r1, g.r2)) { g.c1--; grew = true; }
    if (g.c2 < ext.cols - 1 && colHas(g.c2 + 1, g.r1, g.r2)) { g.c2++; grew = true; }
  }
  return g;
}
/** 首行全为文本而下一行含数字 → 视为表头 */
export function looksLikeHeader(sh, g) {
  if (g.r2 <= g.r1) return false;
  let text = 0, num2 = 0;
  for (let c = g.c1; c <= g.c2; c++) { const v = sh.valueAt(g.r1, c); if (typeof v === 'number') return false; if (typeof v === 'string') text++; if (typeof sh.valueAt(g.r1 + 1, c) === 'number') num2++; }
  return text > 0 && (num2 > 0 || text === g.c2 - g.c1 + 1);
}

// ---------------------------------------------------------------- 查找与替换
export function findReplace(app, withReplace) {
  let panel = $('#find-panel');
  if (panel) { panel.querySelector('.rep-row').hidden = !withReplace; panel.querySelector('input').focus(); panel.querySelector('input').select(); return; }
  const st = app.findState = app.findState || { q: '', rep: '' };
  const q = h('input', { type: 'text', value: st.q, 'aria-label': t('find.find'), placeholder: t('find.find') });
  const rep = h('input', { type: 'text', value: st.rep, 'aria-label': t('find.replaceWith'), placeholder: t('find.replaceWith') });
  const cCase = check(t('find.matchCase'), false), cWhole = check(t('find.wholeCell'), false), cRegex = check(t('find.regex'), false), cAll = check(t('find.allSheets'), false), cForm = check(t('find.inFormulas'), false);
  const status = h('span', { class: 'find-status', role: 'status' });
  const matcher = () => {
    if (!q.value) return null;
    try {
      let src = cRegex.input.checked ? q.value : q.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (cWhole.input.checked) src = '^(?:' + src + ')$';
      return new RegExp(src, cCase.input.checked ? 'u' : 'iu');
    } catch { status.textContent = t('find.badRegex'); return null; }
  };
  const textOf = (sh, r, c) => { const s = sh.get(r, c); const f = slotFormula(s); return cForm.input.checked && f !== undefined ? f : displayText(app.wb, sh, r, c, app.loc); };
  /** 从 (sheet, r, c) 之后按行优先顺序找下一个匹配 */
  const search = (dir) => {
    const re = matcher();
    if (!re) return undefined; // 正则无效或查找内容为空：保留 matcher 给出的提示
    const sheets = cAll.input.checked ? app.wb.sheets : [app.sheet];
    const si0 = sheets.indexOf(app.sheet);
    const a = app.sel.active;
    for (let k = 0; k <= sheets.length; k++) {
      const sh = sheets[(si0 + k * dir + sheets.length * 2) % sheets.length];
      const rows = sh.rows, n = rows.length;
      const cells = [];
      for (let r = 0; r < n; r++) { const row = rows[r]; if (!row) continue; for (let c = 0; c < row.length; c++) if (row[c] !== undefined && row[c] !== null) cells.push(r, c); }
      const cmp = (r, c) => (r - a.r) || (c - a.c);
      const m = cells.length / 2;
      for (let i = 0; i < m; i++) {
        const j = dir > 0 ? i : m - 1 - i;
        const r = cells[j * 2], c = cells[j * 2 + 1];
        if (k === 0 && (dir > 0 ? cmp(r, c) <= 0 : cmp(r, c) >= 0)) continue;
        if (k === sheets.length && sh === app.sheet && (dir > 0 ? cmp(r, c) > 0 : cmp(r, c) < 0)) break;
        if (re.test(textOf(sh, r, c))) return { sh, r, c };
      }
    }
    return null;
  };
  const go = (dir) => {
    st.q = q.value; st.rep = rep.value;
    const hit = search(dir);
    if (hit === undefined) { if (!q.value) status.textContent = ''; app.findHit = null; app.grid.invalidate(); return null; }
    if (!hit) { status.textContent = t('find.none'); app.findHit = null; app.grid.invalidate(); return null; }
    if (hit.sh !== app.sheet) app.switchSheet(hit.sh.id);
    app.selectCell(hit.r, hit.c);
    app.findHit = { sheetId: hit.sh.id, r: hit.r, c: hit.c };
    status.textContent = `${hit.sh.name}!${cellName(hit.r, hit.c)}`;
    app.grid.invalidate();
    return hit;
  };
  const replaced = (sh, r, c, re) => {
    const s = sh.get(r, c), f = slotFormula(s);
    const src = cForm.input.checked && f !== undefined ? f : (f !== undefined ? null : editText(s, app.wb.styles[sh.styleAt(r, c)], app.loc));
    if (src === null) return null; // 不在公式中查找时，不改动公式单元格
    const g = new RegExp(re.source, re.flags + 'g');
    const out = src.replace(g, cRegex.input.checked ? rep.value : () => rep.value);
    return out === src ? null : out;
  };
  const doReplace = (all) => {
    const re = matcher();
    if (!re) return;
    st.q = q.value; st.rep = rep.value;
    if (!all) {
      const a = app.sel.active;
      if (re.test(textOf(app.sheet, a.r, a.c))) { const out = replaced(app.sheet, a.r, a.c, re); if (out !== null) app.run(t('act.replace'), (tx) => C.setInput(tx, app.sheet, a.r, a.c, out, app.loc)); }
      go(1);
      return;
    }
    let n = 0;
    app.run(t('act.replace'), (tx) => {
      for (const sh of (cAll.input.checked ? app.wb.sheets : [app.sheet])) {
        const todo = [];
        for (let r = 0; r < sh.rows.length; r++) { const row = sh.rows[r]; if (!row) continue; for (let c = 0; c < row.length; c++) { if (row[c] === undefined || row[c] === null) continue; if (re.test(textOf(sh, r, c))) { const out = replaced(sh, r, c, re); if (out !== null) todo.push([r, c, out]); } } }
        for (const [r, c, out] of todo) { C.setInput(tx, sh, r, c, out, app.loc); n++; }
      }
    });
    status.textContent = t('find.replacedN', { n });
  };
  const btn = (label, fn, cls = '') => h('button', { class: 'btn small ' + cls, text: label, type: 'button', onclick: fn });
  const closeBtn = h('button', { class: 'icon-btn', 'aria-label': t('dlg.close'), text: '×' });
  panel = h('div', { id: 'find-panel', class: 'find-panel', role: 'dialog', 'aria-label': t('act.find') },
    h('div', { class: 'row' }, q, btn('↑', () => go(-1)), btn('↓', () => go(1)), closeBtn),
    h('div', { class: 'row rep-row', hidden: !withReplace }, rep, btn(t('find.replace'), () => doReplace(false)), btn(t('find.replaceAll'), () => doReplace(true))),
    h('div', { class: 'row opts' }, cCase.el, cWhole.el, cRegex.el, cAll.el, cForm.el), status);
  const close = () => { panel.remove(); app.findHit = null; app.grid.invalidate(); app.focusGrid(); };
  closeBtn.addEventListener('click', close);
  panel.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Enter' && !e.isComposing && e.target === q) { e.preventDefault(); go(e.shiftKey ? -1 : 1); }
    else if (e.key === 'Enter' && !e.isComposing && e.target === rep) { e.preventDefault(); doReplace(false); }
  });
  $('#grid').append(panel);
  q.focus(); q.select();
}

// ---------------------------------------------------------------- 排序 / 筛选
export function sortDialog(app, g) {
  const sh = app.sheet;
  const hdr = check(t('sort.hasHeader'), looksLikeHeader(sh, g));
  const levels = h('div', { class: 'levels' });
  const colOpts = () => { const o = []; for (let c = g.c1; c <= Math.min(g.c2, g.c1 + 300); c++) { const v = hdr.input.checked ? displayText(app.wb, sh, g.r1, c, app.loc) : ''; o.push([c, v ? `${colName(c)} — ${v}` : t('sort.column', { col: colName(c) })]); } return o; };
  const addLevel = (col) => {
    if (levels.children.length >= 5) return;
    const sc = select(colOpts(), col ?? app.sel.active.c), so = select([['asc', t('sort.asc')], ['desc', t('sort.desc')]], 'asc');
    const row = h('div', { class: 'row level' }, sc, so, h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('dlg.remove'), text: '×', onclick: () => { if (levels.children.length > 1) row.remove(); } }));
    levels.append(row);
  };
  addLevel(clamp(app.sel.active.c, g.c1, g.c2));
  hdr.input.addEventListener('change', () => { for (const row of levels.children) { const s = row.querySelector('select'); const v = s.value; clear(s); for (const [val, label] of colOpts()) s.append(h('option', { value: val, text: label })); s.value = v; } });
  dialog(app, { title: t('act.sortDialog'), body: h('div', null, h('p', { class: 'field-hint', text: t('sort.range', { range: rangeName(g) }) }), hdr.el, levels, h('button', { class: 'btn small', type: 'button', text: t('sort.addLevel'), onclick: () => addLevel() })),
    buttons: [{ label: t('dlg.cancel') }, { label: t('dlg.ok'), primary: true, onClick: () => { const keys = [...levels.children].map((row) => { const [sc, so] = row.querySelectorAll('select'); return { col: Number(sc.value), desc: so.value === 'desc' }; }); app.run(t('act.sortDialog'), (tx) => C.sortRange(tx, sh, g, keys, hdr.input.checked)); } }] });
}

const COND_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'contains', 'ncontains', 'begins', 'ends', 'empty', 'nempty'];
const condNumber = (v) => { const n = Number(v); return v !== '' && Number.isFinite(n) ? n : v; };

export function filterMenu(app, c, rc) {
  const sh = app.sheet, f = sh.filter;
  if (!f) return;
  const cur = (f.cols && f.cols[c]) || {};
  const values = distinctValues(app.wb, sh, f.range, c, app.loc);
  const allowed = cur.values ? new Set(cur.values) : null;
  const opSel = select([['', t('filter.noCondition')], ...COND_OPS.map((o) => [o, t('cond.' + o)])], cur.cond ? cur.cond.op : '');
  const a = h('input', { type: 'text', value: cur.cond && cur.cond.a !== null && cur.cond.a !== undefined ? String(cur.cond.a) : '', 'aria-label': t('filter.value') }), b = h('input', { type: 'text', value: cur.cond && cur.cond.b !== null && cur.cond.b !== undefined ? String(cur.cond.b) : '', 'aria-label': t('filter.value2') });
  const syncOp = () => { a.hidden = !opSel.value || opSel.value === 'empty' || opSel.value === 'nempty'; b.hidden = opSel.value !== 'between'; };
  opSel.addEventListener('change', syncOp); syncOp();
  const search = h('input', { type: 'search', placeholder: t('filter.search'), 'aria-label': t('filter.search') });
  const list = h('div', { class: 'value-list', role: 'group', 'aria-label': t('filter.values') });
  const boxes = values.map((v) => { const ck = check(v === '' ? t('filter.blanks') : v, !allowed || allowed.has(v)); ck.value = v; list.append(ck.el); return ck; });
  search.addEventListener('input', () => { const s = search.value.toLowerCase(); for (const ck of boxes) ck.el.hidden = !!s && !ck.value.toLowerCase().includes(s); });
  const setAll = (on) => { for (const ck of boxes) if (!ck.el.hidden) ck.input.checked = on; };
  const apply = (clearIt) => {
    const cols = { ...(f.cols || {}) };
    const entry = {};
    if (!clearIt) {
      const picked = boxes.filter((ck) => ck.input.checked).map((ck) => ck.value);
      if (picked.length !== boxes.length) entry.values = picked;
      if (opSel.value) entry.cond = { op: opSel.value, a: condNumber(a.value), b: condNumber(b.value) };
    }
    if (entry.values || entry.cond) cols[c] = entry; else delete cols[c];
    app.run(t('act.filterToggle'), (tx) => { C.setMeta(tx, sh, 'filter', { range: f.range, cols }); app.applyFilter(tx); });
    close();
  };
  const sortBy = (desc) => { close(); app.run(t(desc ? 'act.sortDesc' : 'act.sortAsc'), (tx) => { C.sortRange(tx, sh, f.range, [{ col: c, desc }], true); app.applyFilter(tx); }); };
  const box = h('div', { class: 'popup filter-menu', role: 'dialog', 'aria-label': t('filter.title', { col: colName(c) }) },
    h('div', { class: 'row' }, h('button', { class: 'btn small', text: t('act.sortAsc'), onclick: () => sortBy(false) }), h('button', { class: 'btn small', text: t('act.sortDesc'), onclick: () => sortBy(true) })),
    h('div', { class: 'row' }, opSel, a, b), search,
    h('div', { class: 'row' }, h('button', { class: 'btn small', text: t('filter.selectAll'), onclick: () => setAll(true) }), h('button', { class: 'btn small', text: t('filter.clearAll'), onclick: () => setAll(false) })),
    list,
    h('div', { class: 'row end' }, h('button', { class: 'btn small', text: t('filter.clear'), onclick: () => apply(true) }), h('button', { class: 'btn small', text: t('dlg.cancel'), onclick: () => close() }), h('button', { class: 'btn small primary', id: 'filter-ok', text: t('dlg.ok'), onclick: () => apply(false) })));
  const close = () => { app.menus.closePopups(); app.focusGrid(); };
  box.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); close(); } else if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') { e.preventDefault(); apply(false); } });
  const g = $('#grid').getBoundingClientRect();
  app.menus.closePopups();
  app.menus.place(box, g.left + rc.x, g.top + rc.y + rc.h);
  opSel.focus();
}

export function validationList(app, rc) {
  const a = app.sel.active, sh = app.sheet;
  const v = validationAt(sh, a.r, a.c);
  if (!v) return;
  const items = listOf(app.wb, sh, v.rule, app.loc);
  const box = h('div', { class: 'popup menu', role: 'listbox', 'aria-label': t('act.validation') });
  const els = items.map((s) => { const b = h('button', { class: 'menu-item', role: 'option', tabindex: '-1' }, h('span', { class: 'mi-label', text: s })); b.addEventListener('click', () => { app.menus.closePopups(); app.commitCell(sh, a.r, a.c, s); app.focusGrid(); }); box.append(b); return b; });
  if (!els.length) box.append(h('div', { class: 'menu-head', text: t('msg.emptyList') }));
  box.addEventListener('keydown', (e) => {
    const i = els.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { els[(i + 1) % els.length]?.focus(); e.preventDefault(); } else if (e.key === 'ArrowUp') { els[(i - 1 + els.length) % els.length]?.focus(); e.preventDefault(); } else if (e.key === 'Escape' || e.key === 'Tab') { app.menus.closePopups(); app.focusGrid(); e.preventDefault(); }
    e.stopPropagation();
  });
  const g = $('#grid').getBoundingClientRect();
  app.menus.closePopups();
  app.menus.place(box, g.left + rc.x, g.top + rc.y + rc.h);
  if (els[0]) els[0].focus();
}

// ---------------------------------------------------------------- 数据验证 / 条件格式
export function validationDialog(app) {
  const sh = app.sheet, a = app.sel.active;
  const cur = validationAt(sh, a.r, a.c);
  const r = cur ? cur.rule : { type: 'list' };
  const type = select([['none', t('val.none')], ['list', t('val.list')], ['number', t('val.number')], ['length', t('val.length')], ['custom', t('val.custom')]], cur ? r.type : 'list');
  const source = h('input', { type: 'text', value: r.source || '', placeholder: 'A, B, C  /  =A1:A10' });
  const op = select(['between', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte'].map((o) => [o, t('cond.' + o)]), r.op || 'between');
  const va = h('input', { type: 'number', step: 'any', value: r.a ?? '' }), vb = h('input', { type: 'number', step: 'any', value: r.b ?? '' });
  const integer = check(t('val.integer'), !!r.integer), blank = check(t('val.allowBlank'), r.allowBlank !== false);
  const formula = h('input', { type: 'text', value: r.formula || '', placeholder: '=A1>0' });
  const fSource = field(t('val.source'), source, t('val.sourceHint')), fOp = field(t('val.condition'), h('div', { class: 'row' }, op, va, vb)), fFormula = field(t('val.formula'), formula, t('val.formulaHint'));
  const sync = () => { const v = type.value; fSource.hidden = v !== 'list'; fOp.hidden = v !== 'number' && v !== 'length'; integer.el.hidden = v !== 'number'; fFormula.hidden = v !== 'custom'; blank.el.hidden = v === 'none'; vb.hidden = op.value !== 'between'; };
  type.addEventListener('change', sync); op.addEventListener('change', sync); sync();
  dialog(app, { title: t('act.validation'), body: h('div', null, h('p', { class: 'field-hint', text: t('dlg.appliesTo', { range: app.sel.ranges.map((g) => rangeName(g)).join(', ') }) }), field(t('val.type'), type), fSource, fOp, integer.el, fFormula, blank.el),
    buttons: [{ label: t('dlg.cancel') }, { label: t('dlg.ok'), primary: true, onClick: () => {
      const v = type.value;
      let rule = null;
      if (v === 'list') { if (!source.value.trim()) { app.toast(t('msg.required'), 'error'); return false; } rule = { type: 'list', source: source.value.trim() }; }
      else if (v === 'number' || v === 'length') { if (va.value === '' || (op.value === 'between' && vb.value === '')) { app.toast(t('msg.required'), 'error'); return false; } rule = { type: v, op: op.value, a: Number(va.value), b: vb.value === '' ? null : Number(vb.value) }; if (v === 'number' && integer.input.checked) rule.integer = true; }
      else if (v === 'custom') { const f = formula.value.trim(); try { parseFormula(f); } catch { app.toast(t('msg.badFormula'), 'error'); return false; } rule = { type: 'custom', formula: f[0] === '=' ? f : '=' + f }; }
      if (rule) rule.allowBlank = blank.input.checked;
      const rest = cutOut(sh.validations, app.sel.ranges);
      app.run(t('act.validation'), (tx) => C.setMeta(tx, sh, 'validations', rule ? [...rest, { ranges: app.sel.ranges.map((g) => ({ ...g })), rule }] : rest));
      return true;
    } }] });
}

export function condFormatDialog(app) {
  const sh = app.sheet;
  const listEl = h('div', { class: 'rule-list' });
  const describe = (r) => { const base = t('cf.' + r.type); return r.type === 'cell' || r.type === 'text' ? `${base}: ${t('cond.' + r.op)} ${r.a ?? ''}${r.op === 'between' ? ' – ' + (r.b ?? '') : ''}` : r.type === 'top' ? `${base}: ${r.bottom ? t('cf.bottom') : t('cf.top')} ${r.n}` : base; };
  const render = () => {
    clear(listEl);
    if (!sh.cf.length) listEl.append(h('p', { class: 'field-hint', text: t('cf.noRules') }));
    sh.cf.forEach((r, i) => {
      const sw = h('span', { class: 'swatch static' });
      sw.style.background = r.type === 'scale' ? `linear-gradient(90deg, ${r.min}, ${r.max})` : r.type === 'bar' ? r.color : (r.style && r.style.bg) || 'transparent';
      listEl.append(h('div', { class: 'row rule' }, sw, h('span', { class: 'grow', text: describe(r) + ' · ' + r.ranges.map((g) => rangeName(g)).join(', ') }),
        h('button', { class: 'icon-btn', 'aria-label': t('dlg.remove'), text: '×', onclick: () => { app.run(t('act.condFormat'), (tx) => C.setMeta(tx, sh, 'cf', sh.cf.filter((_, k) => k !== i))); render(); } })));
    });
  };
  render();
  const type = select([['cell', t('cf.cell')], ['text', t('cf.text')], ['top', t('cf.top')], ['dup', t('cf.dup')], ['scale', t('cf.scale')], ['bar', t('cf.bar')]], 'cell');
  const op = select(['gt', 'gte', 'lt', 'lte', 'eq', 'neq', 'between'].map((o) => [o, t('cond.' + o)]), 'gt');
  const va = h('input', { type: 'text', 'aria-label': t('filter.value') }), vb = h('input', { type: 'text', 'aria-label': t('filter.value2') });
  const n = h('input', { type: 'number', value: 10, min: 1, max: 1000 }), bottom = check(t('cf.bottom'), false);
  const fc = h('input', { type: 'color', value: '#9c0006' }), bg = h('input', { type: 'color', value: '#ffc7ce' }), bold = check(t('act.bold'), false);
  const cMin = h('input', { type: 'color', value: '#f8696b' }), cMax = h('input', { type: 'color', value: '#63be7b' }), cBar = h('input', { type: 'color', value: '#5b9bd5' });
  const fCond = field(t('val.condition'), h('div', { class: 'row' }, op, va, vb)), fTop = field(t('cf.count'), h('div', { class: 'row' }, n, bottom.el));
  const fStyle = field(t('cf.style'), h('div', { class: 'row' }, h('span', { text: t('act.textColor') }), fc, h('span', { text: t('act.fillColor') }), bg, bold.el));
  const fScale = field(t('cf.colors'), h('div', { class: 'row' }, cMin, cMax)), fBar = field(t('cf.barColor'), cBar);
  const sync = () => { const v = type.value; fCond.hidden = v !== 'cell' && v !== 'text'; fTop.hidden = v !== 'top'; fStyle.hidden = v === 'scale' || v === 'bar'; fScale.hidden = v !== 'scale'; fBar.hidden = v !== 'bar'; vb.hidden = op.value !== 'between'; if (v === 'text') { clear(op); for (const o of ['contains', 'ncontains', 'begins', 'ends']) op.append(h('option', { value: o, text: t('cond.' + o) })); } else if (v === 'cell' && op.options[0].value !== 'gt') { clear(op); for (const o of ['gt', 'gte', 'lt', 'lte', 'eq', 'neq', 'between']) op.append(h('option', { value: o, text: t('cond.' + o) })); } };
  type.addEventListener('change', sync); op.addEventListener('change', () => { vb.hidden = op.value !== 'between'; }); sync();
  const add = () => {
    const v = type.value;
    const rule = { type: v, ranges: app.sel.ranges.map((g) => ({ ...g })) };
    const style = { fc: fc.value.toLowerCase(), bg: bg.value.toLowerCase() };
    if (bold.input.checked) style.b = true;
    if (v === 'cell' || v === 'text') { if (va.value === '') { app.toast(t('msg.required'), 'error'); return false; } Object.assign(rule, { op: op.value, a: v === 'cell' ? condNumber(va.value) : va.value, b: condNumber(vb.value), style }); }
    else if (v === 'top') Object.assign(rule, { n: clamp(Math.round(Number(n.value)) || 10, 1, 1000), bottom: bottom.input.checked, style });
    else if (v === 'dup') rule.style = style;
    else if (v === 'scale') Object.assign(rule, { min: cMin.value.toLowerCase(), max: cMax.value.toLowerCase() });
    else rule.color = cBar.value.toLowerCase();
    app.run(t('act.condFormat'), (tx) => C.setMeta(tx, sh, 'cf', [...sh.cf, rule]));
    render();
    return false;
  };
  dialog(app, { title: t('act.condFormat'), wide: true, body: h('div', null, h('h3', { text: t('cf.existing') }), listEl, h('h3', { text: t('cf.newRule') }), h('p', { class: 'field-hint', text: t('dlg.appliesTo', { range: app.sel.ranges.map((g) => rangeName(g)).join(', ') }) }), field(t('cf.type'), type), fCond, fTop, fStyle, fScale, fBar),
    buttons: [{ label: t('cf.clearSelection'), onClick: () => { app.run(t('act.condFormat'), (tx) => C.setMeta(tx, sh, 'cf', cutOut(sh.cf, app.sel.ranges))); render(); return false; } }, { label: t('dlg.close') }, { label: t('cf.add'), primary: true, onClick: add }] });
}

// ---------------------------------------------------------------- 数字格式 / 命名区域
export function numberFormat(app) {
  const a = app.sel.active, sh = app.sheet;
  const st = app.wb.styles[sh.styleAt(a.r, a.c)] || {};
  const v = sh.valueAt(a.r, a.c);
  const sample = typeof v === 'number' ? v : 1234.5678;
  const presets = [['General', 'General'], ['0', '0'], ['0.00', '0.00'], ['#,##0', '#,##0'], ['#,##0.00', '#,##0.00'], ['#,##0.00;[Red]-#,##0.00', '#,##0.00;[Red]-#,##0.00'], [CURRENCY_FORMATS.CNY, 'CNY'], [CURRENCY_FORMATS.JPY, 'JPY'], [CURRENCY_FORMATS.USD, 'USD'],
    ['0%', '0%'], ['0.00%', '0.00%'], ['0.00E+00', '0.00E+00'], ['# ?/?', '# ?/?'], ['@date', t('act.fmtDate')], ['@longdate', t('act.fmtLongDate')], ['yyyy-mm-dd', 'yyyy-mm-dd'], ['yyyy"年"m"月"d"日"', 'yyyy年m月d日'], ['m/d/yyyy', 'm/d/yyyy'], ['d-mmm-yy', 'd-mmm-yy'], ['dddd', 'dddd'], ['@time', t('act.fmtTime')], ['h:mm AM/PM', 'h:mm AM/PM'], ['[h]:mm:ss', '[h]:mm:ss'], ['@datetime', t('act.fmtDateTime')], ['@', t('act.fmtText')]];
  const code = h('input', { type: 'text', value: st.nf || 'General', spellcheck: false, 'aria-label': t('fmt.code') });
  const preview = h('output', { class: 'preview' });
  const list = h('select', { size: 9, 'aria-label': t('fmt.presets') }, presets.map(([c, label]) => h('option', { value: c, text: `${label}   →   ${formatValue(/date|time|y|d|h/.test(c) && typeof v !== 'number' ? 45356.6 : sample, c, app.loc).text}` })));
  const upd = () => { let s; try { s = formatValue(sample, code.value || 'General', app.loc).text; } catch { s = '?'; } preview.textContent = s; };
  list.addEventListener('change', () => { code.value = list.value; upd(); });
  code.addEventListener('input', upd); upd();
  list.value = st.nf || 'General';
  dialog(app, { title: t('act.numberFormat'), body: h('div', null, field(t('fmt.presets'), list), field(t('fmt.code'), code, t('fmt.codeHint')), field(t('fmt.preview'), preview)),
    buttons: [{ label: t('dlg.cancel') }, { label: t('dlg.ok'), primary: true, onClick: () => { const nf = code.value.trim().slice(0, 255); app.run(t('act.numberFormat'), (tx) => C.styleRanges(tx, sh, app.sel.ranges, { nf: !nf || nf === 'General' ? null : nf })); void resolveFormat; } }] });
}

export function namesDialog(app) {
  const listEl = h('div', { class: 'rule-list' });
  const names = () => [...app.wb.names.values()].map((n) => [n.name, n.ref]);
  const render = () => {
    clear(listEl);
    if (!app.wb.names.size) listEl.append(h('p', { class: 'field-hint', text: t('names.none') }));
    for (const [name, ref] of names()) {
      listEl.append(h('div', { class: 'row rule' }, h('b', { text: name }), h('span', { class: 'grow', text: ref }),
        h('button', { class: 'btn small', text: t('names.goto'), onclick: () => { d.close(); app.gotoName(name); } }),
        h('button', { class: 'icon-btn', 'aria-label': t('dlg.remove'), text: '×', onclick: () => { app.run(t('act.names'), (tx) => C.setNames(tx, names().filter((x) => x[0] !== name))); render(); } })));
    }
  };
  const nm = h('input', { type: 'text', placeholder: t('names.name') }), ref = h('input', { type: 'text', value: absRef(app.sheet.name, app.curRange()) });
  const d = dialog(app, { title: t('act.names'), wide: true, body: h('div', null, listEl, h('h3', { text: t('names.add') }), field(t('names.name'), nm, t('names.nameHint')), field(t('names.ref'), ref)),
    buttons: [{ label: t('dlg.close') }, { label: t('names.add'), primary: true, onClick: () => {
      const name = nm.value.trim(), r = ref.value.trim().replace(/^=/, '');
      if (!/^[\p{L}_\\][\p{L}\p{N}_.]{0,254}$/u.test(name) || parseA1(name) || /^(true|false)$/i.test(name) || FUNCS.has(name.toUpperCase())) { app.toast(t('msg.badName'), 'error'); return false; }
      if (!parseRangeA1(r)) { try { parseFormula(r); } catch { app.toast(t('msg.badReference'), 'error'); return false; } }
      app.run(t('act.names'), (tx) => C.setNames(tx, [...names().filter((x) => x[0].toLowerCase() !== name.toLowerCase()), [name, r]]));
      nm.value = ''; render();
      return false;
    } }] });
  render();
}

// ---------------------------------------------------------------- 文件相关
export function importDialog(app) {
  const file = h('input', { type: 'file', accept: '.csv,.tsv,.tab,.txt,.xlsx,.json,.gridcraft' });
  const formulas = check(t('import.formulas'), false);
  const delim = select([['', t('import.auto')], [',', t('import.comma')], ['\t', t('import.tab')], [';', t('import.semicolon')], ['|', '|']], '');
  const enc = select([['', t('import.auto')], ['utf-8', 'UTF-8'], ['shift_jis', 'Shift_JIS'], ['gbk', 'GBK / GB18030'], ['utf-16le', 'UTF-16 LE'], ['windows-1252', 'Windows-1252']], '');
  dialog(app, { title: t('act.importFile'), body: h('div', null, field(t('import.file'), file, t('import.fileHint')), h('h3', { text: t('import.csvOptions') }), field(t('import.delimiter'), delim), field(t('import.encoding'), enc), formulas.el, h('p', { class: 'field-hint', text: t('import.formulasHint') })),
    buttons: [{ label: t('dlg.cancel') }, { label: t('import.go'), primary: true, onClick: () => {
      const f = file.files[0];
      if (!f) { app.toast(t('msg.required'), 'error'); return false; }
      app.importFile(f, { formulas: formulas.input.checked, delimiter: delim.value || undefined, encoding: enc.value || undefined }).catch(() => {});
      return true;
    } }] });
}
export function csvOptions(app) {
  return new Promise((resolve) => {
    const guard = check(t('export.guard'), true);
    dialog(app, { title: t('export.csvTitle'), body: h('div', null, guard.el, h('p', { class: 'field-hint', text: t('export.guardHint') }), h('p', { class: 'field-hint', text: t('export.sheetOnly', { name: app.sheet.name }) })),
      buttons: [{ label: t('dlg.cancel'), onClick: () => null }, { label: t('export.go'), primary: true, onClick: () => ({ guard: guard.input.checked }) }], onClose: (r) => resolve(r || null) });
  });
}

export async function versionHistory(app) {
  if (!app.doc) { app.toast(t('ver.none')); return; }
  const listEl = h('div', { class: 'rule-list' });
  const fmtTime = (ts) => new Date(ts).toLocaleString(app.loc === 'zh' ? 'zh-CN' : app.loc === 'ja' ? 'ja-JP' : 'en-US');
  const render = async () => {
    clear(listEl);
    const vs = await store.listVersions(app.doc.id);
    if (!vs.length) listEl.append(h('p', { class: 'field-hint', text: t('ver.none') }));
    for (const v of vs) {
      listEl.append(h('div', { class: 'row rule' }, h('span', { class: 'grow', text: `${fmtTime(v.ts)} · ${v.label || (v.auto ? t('ver.auto') : t('ver.manual'))} · ${Math.max(1, Math.round(v.size / 1024))} KB` }),
        h('button', { class: 'btn small', text: t('ver.restore'), onclick: async () => {
          if (!(await confirm(app, t('ver.restore'), t('ver.restoreConfirm'), false))) return;
          try {
            await app.workerCall({ type: 'version', docId: app.doc.id, label: t('ver.beforeRestore'), auto: true });
            const wb = parseDoc(await store.getVersion(v.vid));
            const info = app.doc;
            app.openWorkbook(wb, info, app.seq + 1);
            app.touchAll(); await app.saveNow();
            d.close(); app.toast(t('ver.restored'));
          } catch (err) { console.error(err); app.toast(t('msg.internalError'), 'error'); }
        } }),
        h('button', { class: 'icon-btn', 'aria-label': t('dlg.remove'), text: '×', onclick: async () => { await store.deleteVersion(v.vid); render(); } })));
    }
  };
  const d = dialog(app, { title: t('act.versionHistory'), wide: true, body: h('div', null, h('p', { class: 'field-hint', text: t('ver.hint') }), listEl), buttons: [{ label: t('act.saveVersion'), onClick: async () => { await app.saveNow(); await app.workerCall({ type: 'version', docId: app.doc.id, label: '', auto: false }); render(); return false; } }, { label: t('dlg.close'), primary: true }] });
  render();
}

// ---------------------------------------------------------------- 打印
export function printDialog(app) {
  const sh = app.sheet, ext = sh.extent();
  const used = { r1: 0, c1: 0, r2: Math.max(0, ext.rows - 1), c2: Math.max(0, ext.cols - 1) };
  const p = sh.print || {};
  const what = select([['used', t('print.used')], ['selection', t('print.selection')], ['custom', t('print.custom')]], p.range ? 'custom' : 'used');
  const custom = h('input', { type: 'text', value: rangeName(p.range || app.curRange()) });
  const orient = select([['portrait', t('print.portrait')], ['landscape', t('print.landscape')]], p.landscape ? 'landscape' : 'portrait');
  const headers = check(t('print.headers'), !!p.headers), gridlines = check(t('print.gridlines'), p.gridlines !== false), title = check(t('print.title'), true), charts = check(t('print.charts'), true);
  const fCustom = field(t('print.range'), custom);
  const sync = () => { fCustom.hidden = what.value !== 'custom'; };
  what.addEventListener('change', sync); sync();
  dialog(app, { title: t('act.print'), body: h('div', null, field(t('print.what'), what), fCustom, field(t('print.orientation'), orient), headers.el, gridlines.el, title.el, charts.el, h('p', { class: 'field-hint', text: t('print.hint') })),
    buttons: [{ label: t('dlg.cancel') }, { label: t('print.go'), primary: true, onClick: () => {
      let g = what.value === 'used' ? used : what.value === 'selection' ? app.curRange() : parseRangeA1(custom.value);
      if (!g) { app.toast(t('msg.badReference'), 'error'); return false; }
      g = { r1: g.r1, c1: g.c1, r2: Math.min(g.r2, used.r2, g.r1 + 4999), c2: Math.min(g.c2, used.c2, g.c1 + 99) };
      if (!app.readOnly) app.run(t('act.print'), (tx) => C.setMeta(tx, sh, 'print', { landscape: orient.value === 'landscape', headers: headers.input.checked, gridlines: gridlines.input.checked, range: what.value === 'custom' ? g : null }));
      setTimeout(() => printRange(app, g, { landscape: orient.value === 'landscape', headers: headers.input.checked, gridlines: gridlines.input.checked, title: title.input.checked, charts: charts.input.checked }), 50);
      return true;
    } }] });
}
/** 把区域渲染成打印专用的 DOM 表格后调用浏览器打印（可另存为 PDF） */
export function printRange(app, g, o) {
  const sh = app.sheet, root = clear($('#print-root'));
  $('#print-landscape').media = o.landscape ? 'print' : 'not all';
  $('#print-portrait').media = o.landscape ? 'not all' : 'print';
  if (o.title) root.append(h('h1', { text: `${app.doc ? app.doc.name : t('doc.untitled')} — ${sh.name}` }));
  const table = h('table', { class: 'print-table' + (o.gridlines ? ' lines' : '') });
  const cg = h('colgroup');
  if (o.headers) cg.append(h('col'));
  const { colAx, rowAx } = app.grid.fullAxes();
  for (let c = g.c1; c <= g.c2; c++) { if (!colAx.size(c)) continue; const col = h('col'); col.style.width = colAx.size(c) + 'px'; cg.append(col); }
  table.append(cg);
  if (o.headers) { const tr = h('tr', null, h('th')); for (let c = g.c1; c <= g.c2; c++) if (colAx.size(c)) tr.append(h('th', { text: colName(c) })); table.append(h('thead', null, tr)); }
  const body = h('tbody');
  for (let r = g.r1; r <= g.r2; r++) {
    if (!rowAx.size(r)) continue;
    const tr = h('tr');
    tr.style.height = rowAx.size(r) + 'px';
    if (o.headers) tr.append(h('th', { text: r + 1 }));
    for (let c = g.c1; c <= g.c2; c++) {
      if (!colAx.size(c)) continue;
      const m = sh.mergeAt(r, c);
      if (m && (m.r1 !== r || m.c1 !== c)) continue;
      const v = sh.valueAt(r, c);
      const st = app.wb.styles[sh.styleAt(r, c)] || {};
      const fv = formatValue(v, st.nf, app.loc);
      const td = h('td', { text: fv.text });
      if (m) { td.colSpan = Math.min(m.c2, g.c2) - c + 1; td.rowSpan = Math.min(m.r2, g.r2) - r + 1; }
      const s = td.style;
      if (st.b) s.fontWeight = '700'; if (st.i) s.fontStyle = 'italic';
      if (st.u || st.st) s.textDecoration = `${st.u ? 'underline' : ''} ${st.st ? 'line-through' : ''}`;
      if (st.fs) s.fontSize = st.fs + 'pt';
      if (st.fc || fv.color) s.color = st.fc || fv.color; if (st.bg) s.backgroundColor = st.bg;
      s.textAlign = st.al || (typeof v === 'number' ? 'right' : typeof v === 'boolean' ? 'center' : 'left');
      if (st.va) s.verticalAlign = st.va; if (st.wr) s.whiteSpace = 'pre-wrap';
      if (st.bd) for (const [k, prop] of [['t', 'borderTop'], ['b', 'borderBottom'], ['l', 'borderLeft'], ['r', 'borderRight']]) if (st.bd[k]) { const [style, color] = st.bd[k].split(' '); s[prop] = `${style === 'medium' ? 2 : style === 'thick' ? 3 : 1}px ${style === 'dashed' || style === 'dotted' ? style : 'solid'} ${color}`; }
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(body);
  root.append(table);
  if (o.charts) for (const el of document.querySelectorAll('#grid-overlay .chart svg')) root.append(h('div', { class: 'print-chart' }, el.cloneNode(true)));
  window.print();
}

// ---------------------------------------------------------------- 帮助类
export function shortcutsDialog(app) {
  const rows = [];
  const seen = new Set();
  for (const [combo, id] of SHORTCUT_LIST) { if (seen.has(id)) continue; seen.add(id); rows.push([comboLabel(combo), t('act.' + id)]); }
  const nav = [['↑ ↓ ← →', 'keys.move'], ['Shift+↑↓←→', 'keys.extend'], [comboLabel('Mod+↑↓←→'), 'keys.jump'], ['Enter / Shift+Enter', 'keys.enter'], ['Tab / Shift+Tab', 'keys.tab'], ['F2', 'keys.edit'], ['Esc', 'keys.cancel'], ['Alt+Enter', 'keys.newline'], ['F4', 'keys.abs'], ['Delete', 'keys.delete'],
    ['Home / ' + comboLabel('Mod+Home'), 'keys.home'], [comboLabel('Mod+End'), 'keys.end'], ['PageUp / PageDown', 'keys.page'], ['Alt+↓', 'keys.dropdown'], ['Shift+F10', 'keys.context'], ['Alt+F / E / V / I / O / D / H', 'keys.menus'], [comboLabel('Mod+Enter'), 'keys.commitStay']];
  const table = (list) => h('table', { class: 'keys' }, h('tbody', null, list.map(([k, d]) => h('tr', null, h('td', null, h('kbd', { text: k })), h('td', { text: d })))));
  dialog(app, { title: t('act.shortcuts'), wide: true, body: h('div', { class: 'two-col' }, h('div', null, h('h3', { text: t('keys.navigation') }), table(nav.map(([k, d]) => [k, t(d)]))), h('div', null, h('h3', { text: t('keys.commands') }), table(rows))), buttons: [{ label: t('dlg.close'), primary: true }] });
}
export function functionList(app) {
  const search = h('input', { type: 'search', placeholder: t('fn.search'), 'aria-label': t('fn.search') });
  const listEl = h('div', { class: 'fn-list' });
  const cats = ['math', 'stat', 'text', 'logical', 'lookup', 'array', 'date', 'fin', 'info'];
  const render = () => {
    clear(listEl);
    const s = search.value.trim().toUpperCase();
    for (const cat of cats) {
      const fns = [...FUNCS.values()].filter((f) => f.cat === cat && (!s || f.name.includes(s) || t('fn.' + f.name).toUpperCase().includes(s))).sort((a, b) => (a.name < b.name ? -1 : 1));
      if (!fns.length) continue;
      listEl.append(h('h3', { text: `${t('fncat.' + cat)} (${fns.length})` }));
      for (const f of fns) {
        const row = h('button', { class: 'fn-row', type: 'button' }, h('code', { text: `${f.name}(${f.sig || ''})` }), h('span', { text: t('fn.' + f.name) }));
        row.addEventListener('click', () => { d.close(); app.editor.start('=' + f.name + '(', false); });
        listEl.append(row);
      }
    }
  };
  search.addEventListener('input', render);
  const d = dialog(app, { title: `${t('act.functionList')} (${FUNCS.size})`, wide: true, body: h('div', null, search, listEl), buttons: [{ label: t('dlg.close'), primary: true }] });
  render();
}
export async function aboutDialog(app) {
  const est = await store.storageEstimate();
  const mb = (n) => (n / 1048576).toFixed(1) + ' MB';
  dialog(app, { title: t('act.about'), body: h('div', null, h('p', { text: t('about.text') }), h('p', { class: 'field-hint', text: t('about.storage', { used: mb(est.usage), quota: mb(est.quota) }) }), h('p', { class: 'field-hint', text: t('about.privacy') }), h('p', { class: 'field-hint', text: `GridCraft 1.0 · ${FUNCS.size} ${t('about.functions')} · calc ${app.perf.lastCalcMs.toFixed(1)} ms` })),
    buttons: [{ label: t('act.freeSpace'), onClick: async () => { await app.actions.freeSpace.run(); return false; } }, { label: t('dlg.close'), primary: true }] });
}
void slotVal; void MAX_ROWS; void MAX_COLS;

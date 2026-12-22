// 剪贴板：应用内复制粘贴保留公式与样式；同时写入 TSV + HTML 表格，可与 Excel / Google Sheets 互通。
// 外部粘贴的 HTML 只做纯字符串扫描提取表格文本，既不用 DOMParser 也不插入页面。
import * as C from '../core/commands.js';
import { parseCsv } from '../core/csv.js';
import { parseHtmlTable } from '../core/htmltable.js';
import { parseInput } from '../core/parseinput.js';
import { displayText } from '../core/datatools.js';
import { escapeXml } from '../core/xml.js';
import { slotVal } from '../core/model.js';
import { t } from '../i18n/index.js';
import { h } from './dom.js';
import { dialog } from './dialogs.js';

const MAX_COPY = 2000000;
const tsvField = (s) => (/[\t\n\r"]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s);

/** 复制/剪切当前选区。e 为 ClipboardEvent（原生快捷键）或 null（菜单触发，使用异步剪贴板 API） */
export function copySelection(app, e, cut) {
  if (cut && app.readOnly) { app.toast(t('msg.readOnly')); return; }
  if (app.sel.ranges.length > 1) { app.toast(t('msg.multiRangeCopy'), 'error'); return; }
  const sh = app.sheet, ext = sh.extent();
  const g0 = app.curRange();
  const g = { r1: g0.r1, c1: g0.c1, r2: Math.max(g0.r1, Math.min(g0.r2, ext.rows - 1)), c2: Math.max(g0.c1, Math.min(g0.c2, ext.cols - 1)) };
  const hgt = g.r2 - g.r1 + 1, w = g.c2 - g.c1 + 1;
  if (hgt * w > MAX_COPY) { app.toast(t('err.rangeTooLarge'), 'error'); return; }
  const slots = new Array(hgt * w);
  const lines = [];
  const token = 'gc' + Math.random().toString(36).slice(2, 10);
  const withHtml = hgt * w <= 60000;
  let html = withHtml ? `<table data-gridcraft="${token}">` : '';
  let k = 0;
  for (let r = g.r1; r <= g.r2; r++) {
    const line = [];
    if (withHtml) html += '<tr>';
    for (let c = g.c1; c <= g.c2; c++, k++) {
      const s = sh.get(r, c);
      slots[k] = s === undefined ? (sh.spill.size && sh.spill.has(r * 16384 + c) ? sh.valueAt(r, c) : null) : s;
      const txt = displayText(app.wb, sh, r, c, app.loc);
      line.push(tsvField(txt));
      if (withHtml) {
        const st = app.wb.styles[sh.styleAt(r, c)] || {};
        let css = '';
        if (st.b) css += 'font-weight:bold;'; if (st.i) css += 'font-style:italic;'; if (st.fc) css += `color:${st.fc};`; if (st.bg) css += `background-color:${st.bg};`; if (st.al) css += `text-align:${st.al};`;
        html += `<td${css ? ` style="${css}"` : ''}>${escapeXml(txt).replace(/\n/g, '<br>')}</td>`;
      }
    }
    if (withHtml) html += '</tr>';
    lines.push(line.join('\t'));
  }
  if (withHtml) html += '</table>';
  const text = lines.join('\n');
  const merges = sh.merges.filter((m) => m.r1 >= g.r1 && m.r2 <= g.r2 && m.c1 >= g.c1 && m.c2 <= g.c2).map((m) => ({ r1: m.r1 - g.r1, c1: m.c1 - g.c1, r2: m.r2 - g.r1, c2: m.c2 - g.c1 }));
  app.clip = { wb: app.wb, sheetId: sh.id, range: g, h: hgt, w, slots, srcR: g.r1, srcC: g.c1, merges, cut, text, token };
  if (e && e.clipboardData) { e.clipboardData.setData('text/plain', text); if (withHtml) e.clipboardData.setData('text/html', html); }
  else if (navigator.clipboard) {
    const fallback = () => navigator.clipboard.writeText(text).catch(() => {});
    try {
      if (window.ClipboardItem && withHtml) navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })]).catch(fallback);
      else fallback();
    } catch { fallback(); }
  }
  app.grid.invalidate();
  app.announce(t(cut ? 'a11y.cut' : 'a11y.copied', { n: hgt * w }));
}

/** 把外部文本/HTML 解析为槽位矩阵 */
export function externalMatrix(app, text, html) {
  // HTML 表格用纯字符串扫描提取文本（见 core/htmltable.js），不可信的 HTML 不会进入任何 DOM
  let rows = html ? parseHtmlTable(html, C.CELL_LIMIT) : null;
  if (!rows) {
    if (text === '' || text === null || text === undefined) return null;
    const norm = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
    rows = norm.includes('\t') || norm.includes('\n') || norm.includes('"') ? parseCsv(norm, '\t') : [[norm]];
    if (!rows.length) rows = [[norm]];
  }
  const hgt = rows.length, w = Math.max(1, ...rows.map((r) => r.length));
  if (hgt * w > C.CELL_LIMIT) throw new C.UserError('err.rangeTooLarge');
  const slots = new Array(hgt * w).fill(null);
  const styleFor = new Map();
  for (let i = 0; i < hgt; i++) {
    const row = rows[i];
    for (let j = 0; j < row.length; j++) {
      const s = row[j];
      if (s === '') continue;
      const p = parseInput(s, app.loc);
      if (p.f !== undefined) slots[i * w + j] = { f: p.f };
      else if (p.nf) { let sid = styleFor.get(p.nf); if (sid === undefined) { sid = app.wb.styleId({ nf: p.nf }); styleFor.set(p.nf, sid); } slots[i * w + j] = { v: p.v, s: sid }; }
      else slots[i * w + j] = p.v;
    }
  }
  return { h: hgt, w, slots };
}

/** 执行粘贴。data = {text, html}；opts = {mode, transpose} */
export function doPaste(app, data, opts = {}) {
  if (app.readOnly) { app.toast(t('msg.readOnly')); return; }
  const clip = app.clip;
  const internal = clip && clip.wb === app.wb && ((data.html && data.html.includes(clip.token)) || (data.text !== undefined && data.text !== null && data.text.replace(/\r\n?/g, '\n') === clip.text) || data.internal);
  const target = app.curRange();
  let out = null;
  if (internal) {
    const src = app.wb.sheetById(clip.sheetId);
    if (clip.cut && src && !opts.mode && !opts.transpose) {
      app.run(t('act.paste'), (tx) => { out = C.moveRange(tx, src, clip.range, app.sheet, target.r1, target.c1); });
      app.clip = null;
    } else app.run(t('act.paste'), (tx) => { out = C.paste(tx, app.sheet, target, clip, opts); });
  } else {
    let m;
    try { m = externalMatrix(app, data.text, data.html); } catch (err) { app.toast(t(err.key || 'msg.internalError'), 'error'); return; }
    if (!m) return;
    app.run(t('act.paste'), (tx) => { out = C.paste(tx, app.sheet, target, m, { ...opts, mode: opts.mode === 'formats' ? 'formats' : opts.mode || 'all' }); });
  }
  if (out) { app.setSelection([out], { r: out.r1, c: out.c1 }); app.announce(t('a11y.pasted', { n: (out.r2 - out.r1 + 1) * (out.c2 - out.c1 + 1) })); }
}

export function pasteFromEvent(app, e) {
  const cd = e.clipboardData;
  if (!cd) return;
  doPaste(app, { text: cd.getData('text/plain'), html: cd.getData('text/html') });
}

/** 通过异步剪贴板 API 读取（菜单/选择性粘贴用）；失败时退回应用内剪贴板 */
export async function readClipboard(app) {
  try {
    if (navigator.clipboard && navigator.clipboard.read) {
      const items = await navigator.clipboard.read();
      const out = {};
      for (const it of items) {
        if (it.types.includes('text/html')) out.html = await (await it.getType('text/html')).text();
        if (it.types.includes('text/plain')) out.text = await (await it.getType('text/plain')).text();
      }
      if (out.text !== undefined || out.html) return out;
    }
    if (navigator.clipboard && navigator.clipboard.readText) return { text: await navigator.clipboard.readText() };
  } catch { /* 权限被拒绝：使用应用内剪贴板 */ }
  if (app.clip) return { internal: true };
  return null;
}
export async function pasteFromClipboardApi(app, opts) {
  const data = await readClipboard(app);
  if (!data) { app.toast(t('msg.clipboardBlocked'), 'error'); return; }
  doPaste(app, data, opts);
}

export function pasteSpecialDialog(app) {
  const modes = [['all', t('paste.all')], ['values', t('paste.values')], ['formulas', t('paste.formulas')], ['formats', t('paste.formats')]];
  const radios = modes.map(([v, label], i) => { const inp = h('input', { type: 'radio', name: 'paste-mode', value: v, checked: i === 1 }); return h('label', { class: 'check' }, inp, h('span', { text: label })); });
  const tr = h('input', { type: 'checkbox' });
  dialog(app, { title: t('act.pasteSpecial'), body: h('div', null, h('div', { role: 'radiogroup', 'aria-label': t('act.pasteSpecial') }, radios), h('label', { class: 'check' }, tr, h('span', { text: t('paste.transpose') })), h('p', { class: 'field-hint', text: t('paste.hint') })),
    buttons: [{ label: t('dlg.cancel') }, { label: t('dlg.ok'), primary: true, onClick: () => {
      const mode = radios.map((l) => l.querySelector('input')).find((x) => x.checked).value;
      setTimeout(() => pasteFromClipboardApi(app, { mode, transpose: tr.checked }), 0);
    } }] });
}
void slotVal;

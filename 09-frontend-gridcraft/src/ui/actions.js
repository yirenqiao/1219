// 动作注册表：菜单、工具栏、右键菜单、快捷键都引用这里的动作 id（标签的 i18n 键为 act.<id>）
import * as C from '../core/commands.js';
import { MAX_ROWS, MAX_COLS, rangeName, cellName } from '../core/refs.js';
import { CURRENCY_FORMATS } from '../core/locale.js';
import { changeDecimals } from '../core/numfmt.js';
import { jsDateToSerial } from '../core/dates.js';
import { slotFormula, DEFAULT_ROW_H } from '../core/model.js';
import { t } from '../i18n/index.js';
import * as dialogs from './dialogs.js';
import { download, safeFileName, isMac } from './dom.js';
import { copySelection, pasteSpecialDialog } from './clipboard.js';
import { showWelcome } from './welcome.js';
import * as store from './storage.js';

/** 键盘事件 → 规范化的组合键字符串（Mod = Ctrl 或 ⌘） */
export function keyCombo(e) {
  let k = e.key;
  const code = e.code || '';
  if (/^Key[A-Z]$/.test(code)) k = code.slice(3);
  else if (/^Digit\d$/.test(code)) k = code.slice(5);
  else if (CODE_KEYS[code]) k = CODE_KEYS[code];
  else if (k.length === 1) k = k.toUpperCase();
  return (e.ctrlKey || e.metaKey ? 'Mod+' : '') + (e.altKey ? 'Alt+' : '') + (e.shiftKey ? 'Shift+' : '') + k;
}
const CODE_KEYS = { Semicolon: ';', Equal: '=', Minus: '-', Backquote: '`', Slash: '/', Space: 'Space', Backslash: '\\', NumpadAdd: '=', NumpadSubtract: '-', Quote: "'", Comma: ',', Period: '.' };

/** [组合键, 动作 id]：同时用于按键分发与“快捷键”对话框 */
export const SHORTCUT_LIST = [
  ['Mod+Z', 'undo'], ['Mod+Y', 'redo'], ['Mod+Shift+Z', 'redo'], ['Mod+C', 'copy'], ['Mod+X', 'cut'], ['Mod+V', 'paste'], ['Mod+Shift+V', 'pasteSpecial'],
  ['Mod+A', 'selectAll'], ['Mod+F', 'find'], ['Mod+H', 'replace'], ['Mod+B', 'bold'], ['Mod+I', 'italic'], ['Mod+U', 'underline'], ['Mod+5', 'strike'],
  ['Mod+S', 'saveVersion'], ['Mod+P', 'print'], ['Mod+O', 'openDocs'], ['Mod+D', 'fillDown'], ['Mod+R', 'fillRight'], ['Mod+;', 'insertDate'], ['Mod+Shift+;', 'insertTime'],
  ['Mod+Space', 'selectCol'], ['Shift+Space', 'selectRow'], ['Mod+Shift+L', 'filterToggle'], ['Mod+/', 'shortcuts'], ['F1', 'shortcuts'], ['Mod+1', 'numberFormat'],
  ['Mod+Shift+`', 'fmtGeneral'], ['Mod+Shift+1', 'fmtNumber'], ['Mod+Shift+3', 'fmtDate'], ['Mod+Shift+4', 'fmtCurrency'], ['Mod+Shift+5', 'fmtPercent'], ['Mod+Shift+7', 'borderOuter'],
  ['Mod+`', 'showFormulas'], ['Mod+Shift+=', 'insertCells'], ['Mod+-', 'deleteCells'], ['Mod+9', 'hideRows'], ['Mod+0', 'hideCols'], ['Mod+Shift+9', 'unhideRows'], ['Mod+Shift+0', 'unhideCols'],
  ['Alt+=', 'autosum'], ['Shift+F2', 'editComment'], ['Shift+F11', 'insertSheet'], ['Mod+PageDown', 'nextSheet'], ['Mod+PageUp', 'prevSheet'], ['F9', 'recalc'],
  ['Mod+Shift+E', 'alignCenter'], ['Mod+Shift+K', 'alignLeft'], ['Mod+Shift+R', 'alignRight'], ['Mod+Alt+=', 'zoomIn'], ['Mod+Alt+-', 'zoomOut'], ['Mod+Alt+0', 'zoomReset'], ['Mod+Alt+M', 'mergeToggle'],
];
export const SHORTCUTS = new Map(SHORTCUT_LIST);
/** 组合键的显示文本 */
export const comboLabel = (c) => c.replace('Mod', isMac ? '⌘' : 'Ctrl').replace(/\+/g, isMac ? ' ' : '+').replace('Space', '␣');
export function shortcutFor(id) { const e = SHORTCUT_LIST.find((x) => x[1] === id); return e ? comboLabel(e[0]) : ''; }

export function buildActions(app) {
  const A = {};
  const def = (id, run, extra) => { A[id] = { id, run, ...extra }; };
  const sh = () => app.sheet;
  const ranges = () => app.sel.ranges;
  const cur = () => app.curRange();
  const activeStyle = () => { const a = app.sel.active; return app.wb.styles[sh().styleAt(a.r, a.c)] || {}; };
  const style = (label, patch) => app.run(t(label), (tx) => C.styleRanges(tx, sh(), ranges(), patch));
  const toggle = (id, key) => def(id, () => style('act.' + id, { [key]: activeStyle()[key] ? null : true }), { checked: () => !!activeStyle()[key] });
  const fmt = (id, nf) => def(id, () => style('act.' + id, { nf: typeof nf === 'function' ? nf() : nf }));
  const whenCommitted = (fn) => () => { if (app.editor.active && !app.editor.commit()) return undefined; return fn(); };

  def('undo', () => app.undo(), { enabled: () => app.history.canUndo });
  def('redo', () => app.redo(), { enabled: () => app.history.canRedo });
  def('copy', () => copySelection(app, null, false), { native: true });
  def('cut', () => copySelection(app, null, true), { native: true });
  def('paste', async () => {
    // 菜单触发的粘贴：需要异步剪贴板 API（浏览器可能要求授权）
    const { pasteFromClipboardApi } = await import('./clipboard.js');
    pasteFromClipboardApi(app);
  }, { native: true });
  def('pasteSpecial', () => pasteSpecialDialog(app));
  def('clearContents', () => app.run(t('act.clearContents'), (tx) => C.clearRanges(tx, sh(), ranges(), 'contents')));
  def('clearFormats', () => app.run(t('act.clearFormats'), (tx) => C.clearRanges(tx, sh(), ranges(), 'formats')));
  def('clearAll', () => app.run(t('act.clearAll'), (tx) => C.clearRanges(tx, sh(), ranges(), 'all')));
  def('selectAll', () => app.selectAll());
  def('selectRow', () => { const g = cur(); app.setSelection([{ r1: g.r1, r2: g.r2, c1: 0, c2: MAX_COLS - 1 }], app.sel.active, app.sel.active, { scroll: false }); });
  def('selectCol', () => { const g = cur(); app.setSelection([{ r1: 0, r2: MAX_ROWS - 1, c1: g.c1, c2: g.c2 }], app.sel.active, app.sel.active, { scroll: false }); });
  def('find', () => dialogs.findReplace(app, false));
  def('replace', () => dialogs.findReplace(app, true));
  def('editCell', () => app.editor.start(null, true));

  toggle('bold', 'b'); toggle('italic', 'i'); toggle('underline', 'u'); toggle('strike', 'st'); toggle('wrap', 'wr');
  for (const [id, v] of [['alignLeft', 'left'], ['alignCenter', 'center'], ['alignRight', 'right']]) def(id, () => style('act.' + id, { al: activeStyle().al === v ? null : v }), { checked: () => activeStyle().al === v });
  for (const [id, v] of [['valignTop', 'top'], ['valignMiddle', 'middle'], ['valignBottom', 'bottom']]) def(id, () => style('act.' + id, { va: activeStyle().va === v ? null : v }), { checked: () => activeStyle().va === v });
  def('fontSize', (size) => app.run(t('act.fontSize'), (tx) => {
    C.styleRanges(tx, sh(), ranges(), { fs: Number(size) === 11 ? null : Number(size) });
    // 字号变大时撑高行（与样式同一步撤销）；用户手动设过行高的行保持不变
    const grow = new Map();
    for (const g of ranges()) for (let r = g.r1; r <= Math.min(g.r2, g.r1 + 2000, sh().extent().rows - 1); r++) if (!sh().rowH.has(r)) { const h = app.grid.measureRow(r); if (h > DEFAULT_ROW_H) grow.set(h, (grow.get(h) || new Set()).add(r)); }
    for (const [h, set] of grow) C.resizeAxis(tx, sh(), 'row', [...set], h);
  }));
  def('textColor', (color) => style('act.textColor', { fc: color || null }));
  def('fillColor', (color) => style('act.fillColor', { bg: color || null }));
  for (const kind of ['all', 'outer', 'inner', 'top', 'bottom', 'left', 'right', 'none']) {
    def('border' + kind[0].toUpperCase() + kind.slice(1), (line) => app.run(t('act.borders'), (tx) => C.borderRanges(tx, sh(), ranges(), kind, line || app.borderLine || 'thin #000000')));
  }
  def('mergeToggle', () => {
    const g = cur();
    const m = sh().merges.find((x) => x.r1 === g.r1 && x.c1 === g.c1 && x.r2 === g.r2 && x.c2 === g.c2);
    app.run(t('act.mergeToggle'), (tx) => (m ? C.unmergeRange(tx, sh(), g) : C.mergeRange(tx, sh(), g)));
    app.selectCell(g.r1, g.c1);
  }, { checked: () => { const a = app.sel.active; return !!sh().mergeAt(a.r, a.c); } });
  def('formatPainter', () => { if (app.painter) { app.painter = null; document.body.classList.remove('painting'); app.updateUi(); } else app.startPainter(); }, { checked: () => !!app.painter });

  fmt('fmtGeneral', null); fmt('fmtNumber', '#,##0.00'); fmt('fmtPercent', '0%'); fmt('fmtDate', '@date'); fmt('fmtTime', '@time'); fmt('fmtDateTime', '@datetime'); fmt('fmtLongDate', '@longdate'); fmt('fmtText', '@'); fmt('fmtScientific', '0.00E+00');
  fmt('fmtCurrency', () => (app.loc === 'ja' ? CURRENCY_FORMATS.JPY : app.loc === 'zh' ? CURRENCY_FORMATS.CNY : CURRENCY_FORMATS.USD));
  fmt('fmtCNY', CURRENCY_FORMATS.CNY); fmt('fmtJPY', CURRENCY_FORMATS.JPY); fmt('fmtUSD', CURRENCY_FORMATS.USD);
  def('decInc', () => style('act.decInc', { nf: changeDecimals(activeStyle().nf, 1, app.loc) }));
  def('decDec', () => style('act.decDec', { nf: changeDecimals(activeStyle().nf, -1, app.loc) }));
  def('numberFormat', () => dialogs.numberFormat(app));

  // ---- 行列
  const rowsOf = () => { const g = cur(); return [g.r1, Math.min(g.r2 - g.r1 + 1, 10000)]; };
  const colsOf = () => { const g = cur(); return [g.c1, Math.min(g.c2 - g.c1 + 1, 1000)]; };
  def('insertRowAbove', () => { const [at, n] = rowsOf(); app.run(t('act.insertRowAbove'), (tx) => C.insertAxis(tx, sh(), 'row', at, n)); });
  def('insertRowBelow', () => { const g = cur(); const n = rowsOf()[1]; if (app.run(t('act.insertRowBelow'), (tx) => C.insertAxis(tx, sh(), 'row', g.r2 + 1, n))) app.selectCell(g.r2 + 1, app.sel.active.c); });
  def('insertColLeft', () => { const [at, n] = colsOf(); app.run(t('act.insertColLeft'), (tx) => C.insertAxis(tx, sh(), 'col', at, n)); });
  def('insertColRight', () => { const g = cur(); const n = colsOf()[1]; if (app.run(t('act.insertColRight'), (tx) => C.insertAxis(tx, sh(), 'col', g.c2 + 1, n))) app.selectCell(app.sel.active.r, g.c2 + 1); });
  def('deleteRows', () => { const g = cur(); if (g.r1 === 0 && g.r2 >= MAX_ROWS - 1) return; app.run(t('act.deleteRows'), (tx) => C.deleteAxis(tx, sh(), 'row', g.r1, g.r2 - g.r1 + 1)); app.selectCell(g.r1, app.sel.active.c); });
  def('deleteCols', () => { const g = cur(); if (g.c1 === 0 && g.c2 >= MAX_COLS - 1) return; app.run(t('act.deleteCols'), (tx) => C.deleteAxis(tx, sh(), 'col', g.c1, g.c2 - g.c1 + 1)); app.selectCell(app.sel.active.r, g.c1); });
  const wholeCols = () => { const g = cur(); return g.r1 === 0 && g.r2 >= MAX_ROWS - 1; };
  const wholeRows = () => { const g = cur(); return g.c1 === 0 && g.c2 >= MAX_COLS - 1; };
  def('insertCells', () => (wholeCols() ? A.insertColLeft.run() : A.insertRowAbove.run()));
  def('deleteCells', () => (wholeCols() ? A.deleteCols.run() : A.deleteRows.run()));
  def('hideRows', () => { const g = cur(); app.run(t('act.hideRows'), (tx) => C.hideAxis(tx, sh(), 'row', g.r1, Math.min(g.r2, g.r1 + 100000), true)); });
  def('hideCols', () => { const g = cur(); app.run(t('act.hideCols'), (tx) => C.hideAxis(tx, sh(), 'col', g.c1, g.c2, true)); });
  // 取消隐藏：包含选区相邻的隐藏行/列（否则隐藏了第 1 行就无法再选中它）
  const unhide = (k) => () => {
    const g = cur(), set = k === 'row' ? sh().hidR : sh().hidC;
    let a = k === 'row' ? g.r1 : g.c1, b = k === 'row' ? g.r2 : g.c2;
    while (a > 0 && set.has(a - 1)) a--;
    while (set.has(b + 1)) b++;
    const idx = [...set].filter((i) => i >= a && i <= b);
    if (idx.length) app.run(t(k === 'row' ? 'act.unhideRows' : 'act.unhideCols'), (tx) => tx.do({ t: 'rc', sh: sh().id, k: k === 'row' ? 'hidR' : 'hidC', idx, val: false }));
  };
  def('unhideRows', unhide('row')); def('unhideCols', unhide('col'));
  def('autoFitCols', () => { const g = cur(); app.run(t('act.autoFitCols'), (tx) => { for (let c = g.c1; c <= Math.min(g.c2, g.c1 + 300, sh().extent().cols); c++) C.resizeAxis(tx, sh(), 'col', [c], app.grid.measureCol(c)); }); });
  def('autoFitRows', () => { const g = cur(); app.run(t('act.autoFitRows'), (tx) => { for (let r = g.r1; r <= Math.min(g.r2, g.r1 + 2000, sh().extent().rows); r++) C.resizeAxis(tx, sh(), 'row', [r], app.grid.measureRow(r)); }); });
  const sizeDlg = (k) => async () => {
    const g = cur(), ax = k === 'col' ? app.grid.colAx : app.grid.rowAx;
    const v = await dialogs.prompt(app, t(k === 'col' ? 'act.colWidth' : 'act.rowHeight'), t('dlg.sizePx'), String(ax.size(k === 'col' ? g.c1 : g.r1)), 'number');
    if (v === null) return;
    const n = Math.round(Number(v));
    if (!(n >= 4 && n <= 2000)) { app.toast(t('msg.badNumber'), 'error'); return; }
    const idx = []; for (let i = (k === 'col' ? g.c1 : g.r1); i <= Math.min(k === 'col' ? g.c2 : g.r2, (k === 'col' ? g.c1 : g.r1) + 5000); i++) idx.push(i);
    app.run(t(k === 'col' ? 'act.colWidth' : 'act.rowHeight'), (tx) => C.resizeAxis(tx, sh(), k, idx, n));
  };
  def('colWidth', sizeDlg('col')); def('rowHeight', sizeDlg('row'));

  const freeze = (id, f) => def(id, () => { app.run(t('act.' + id), (tx) => C.setMeta(tx, sh(), 'freeze', f())); app.grid.setScroll(0, 0); }, { checked: () => { const x = f(), y = sh().freeze; return x.r === y.r && x.c === y.c; } });
  freeze('freezeNone', () => ({ r: 0, c: 0 })); freeze('freezeRow1', () => ({ r: 1, c: 0 })); freeze('freezeCol1', () => ({ r: 0, c: 1 }));
  def('freezeAtSelection', () => { const a = app.sel.active; app.run(t('act.freezeAtSelection'), (tx) => C.setMeta(tx, sh(), 'freeze', { r: Math.min(a.r, 100), c: Math.min(a.c, 50) })); app.grid.setScroll(0, 0); });

  // ---- 数据
  const dataRange = () => {
    // 单格选区时自动扩展到所在的连续数据区域
    const g = cur();
    if (g.r1 !== g.r2 || g.c1 !== g.c2) return { ...g, r2: Math.min(g.r2, Math.max(g.r1, sh().extent().rows - 1)), c2: Math.min(g.c2, Math.max(g.c1, sh().extent().cols - 1)) };
    return dialogs.regionAround(sh(), g.r1, g.c1);
  };
  A.dataRange = dataRange;
  const quickSort = (desc) => () => { const g = dataRange(); const header = dialogs.looksLikeHeader(sh(), g); app.run(t(desc ? 'act.sortDesc' : 'act.sortAsc'), (tx) => C.sortRange(tx, sh(), g, [{ col: app.sel.active.c, desc }], header)); };
  def('sortAsc', quickSort(false)); def('sortDesc', quickSort(true));
  def('sortDialog', () => dialogs.sortDialog(app, dataRange()));
  def('filterToggle', () => {
    app.run(t('act.filterToggle'), (tx) => {
      if (sh().filter) { C.setMeta(tx, sh(), 'filter', null); if (sh().filtR.size) tx.do({ t: 'rc', sh: sh().id, k: 'filtR', idx: [...sh().filtR], val: false }); }
      else C.setMeta(tx, sh(), 'filter', { range: dataRange(), cols: {} });
    });
  }, { checked: () => !!sh().filter });
  def('validation', () => dialogs.validationDialog(app));
  def('condFormat', () => dialogs.condFormatDialog(app));
  def('names', () => dialogs.namesDialog(app));
  def('recalc', () => { app.pendingCalc++; app.worker.postMessage({ type: 'recalc' }); app.seq++; app.worker.postMessage({ type: 'ops', ops: [], seq: app.seq }); });

  // ---- 插入
  def('insertChart', () => app.charts.create());
  def('editComment', async () => {
    const a = app.sel.active, slot = sh().get(a.r, a.c);
    const v = await dialogs.prompt(app, t('act.editComment'), cellName(a.r, a.c), slot && slot.n ? slot.n : '', 'textarea');
    if (v !== null) app.run(t('act.editComment'), (tx) => C.setNote(tx, sh(), a.r, a.c, v.slice(0, 8000)));
  });
  def('deleteComment', () => app.run(t('act.deleteComment'), (tx) => C.clearRanges(tx, sh(), ranges(), 'notes')));
  def('insertDate', () => { const a = app.sel.active; const d = new Date(); app.commitCell(sh(), a.r, a.c, `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`); });
  def('insertTime', () => { const a = app.sel.active; const d = new Date(); app.commitCell(sh(), a.r, a.c, `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`); });
  def('autosum', () => {
    const a = app.sel.active, s = sh();
    // 向上找连续数字；没有则向左
    let r = a.r - 1; while (r >= 0 && typeof s.valueAt(r, a.c) === 'number') r--;
    let text;
    if (r < a.r - 1) text = `=SUM(${rangeName({ r1: r + 1, c1: a.c, r2: a.r - 1, c2: a.c })})`;
    else { let c = a.c - 1; while (c >= 0 && typeof s.valueAt(a.r, c) === 'number') c--; text = c < a.c - 1 ? `=SUM(${rangeName({ r1: a.r, c1: c + 1, r2: a.r, c2: a.c - 1 })})` : '=SUM('; }
    app.editor.start(text, false);
  });
  const fillDir = (id, vertical) => def(id, () => {
    const g = cur();
    if (vertical ? g.r1 === g.r2 : g.c1 === g.c2) {
      // 单行/单列：从上方/左侧相邻单元格复制
      if ((vertical ? g.r1 : g.c1) === 0) return;
      const src = vertical ? { r1: g.r1 - 1, r2: g.r1 - 1, c1: g.c1, c2: g.c2 } : { r1: g.r1, r2: g.r2, c1: g.c1 - 1, c2: g.c1 - 1 };
      app.run(t('act.' + id), (tx) => C.fillRange(tx, sh(), src, vertical ? { ...src, r2: g.r1 } : { ...src, c2: g.c1 }));
    } else {
      const src = vertical ? { ...g, r2: g.r1 } : { ...g, c2: g.c1 };
      app.run(t('act.' + id), (tx) => copyFill(tx, sh(), src, g, vertical));
    }
  });
  fillDir('fillDown', true); fillDir('fillRight', false);

  // ---- 工作表
  def('insertSheet', whenCommitted(() => { let s; if (app.run(t('act.insertSheet'), (tx) => { s = C.addSheet(tx, t('sheet.defaultName', { n: app.wb.sheets.length + 1 }), app.wb.sheets.indexOf(sh()) + 1); })) app.switchSheet(s.id); }));
  def('deleteSheet', whenCommitted(async () => {
    if (app.wb.sheets.length < 2) { app.toast(t('err.lastSheet'), 'error'); return; }
    if (!(await dialogs.confirm(app, t('act.deleteSheet'), t('dlg.confirmDeleteSheet', { name: sh().name })))) return;
    const idx = app.wb.sheets.indexOf(sh());
    app.run(t('act.deleteSheet'), (tx) => C.deleteSheet(tx, sh()));
    app.sheet = app.wb.sheets[Math.min(idx, app.wb.sheets.length - 1)]; app.grid.resetView(); app.refreshAll();
  }));
  def('renameSheet', whenCommitted(async () => {
    const v = await dialogs.prompt(app, t('act.renameSheet'), t('dlg.sheetName'), sh().name);
    if (v !== null) app.run(t('act.renameSheet'), (tx) => C.renameSheet(tx, sh(), v.trim()));
  }));
  def('duplicateSheet', whenCommitted(() => { let s; if (app.run(t('act.duplicateSheet'), (tx) => { s = C.duplicateSheet(tx, sh(), t('sheet.copyOf', { name: sh().name }).slice(0, 31)); })) app.switchSheet(s.id); }));
  const moveSheet = (d) => () => { const i = app.wb.sheets.indexOf(sh()), to = i + d; if (to < 0 || to >= app.wb.sheets.length) return; app.run(t('act.moveSheet'), (tx) => tx.do({ t: 'moveSheet', id: sh().id, to })); };
  def('sheetLeft', moveSheet(-1)); def('sheetRight', moveSheet(1));
  def('sheetColor', (color) => app.run(t('act.sheetColor'), (tx) => C.setMeta(tx, sh(), 'color', color || null)));
  const cycle = (d) => () => { const n = app.wb.sheets.length, i = app.wb.sheets.indexOf(sh()); app.switchSheet(app.wb.sheets[(i + d + n) % n].id); };
  def('nextSheet', cycle(1)); def('prevSheet', cycle(-1));

  // ---- 视图
  def('showFormulas', () => { app.showFormulas = !app.showFormulas; app.grid.invalidate(); app.updateUi(); }, { checked: () => app.showFormulas });
  def('toggleGrid', () => { app.showGrid = !app.showGrid; app.grid.invalidate(); app.updateUi(); }, { checked: () => app.showGrid });
  def('zoomIn', () => app.setZoom(app.zoom + 0.1)); def('zoomOut', () => app.setZoom(app.zoom - 0.1)); def('zoomReset', () => app.setZoom(1));
  def('toggleTheme', () => app.setTheme(app.theme === 'dark' ? 'light' : 'dark'), { checked: () => app.theme === 'dark' });

  // ---- 文件
  def('newDoc', whenCommitted(async () => { await app.createDoc(t('doc.untitled'), app.blankWorkbook()); }));
  def('openDocs', whenCommitted(async () => { await app.flush(); showWelcome(app); }));
  def('importFile', whenCommitted(() => dialogs.importDialog(app)));
  const exp = (kind, ext, type, opts) => async () => {
    try {
      const o = opts ? await opts() : {};
      if (o === null) return;
      const buf = await app.exportVia(kind, o);
      download(buf, safeFileName((app.doc ? app.doc.name : 'gridcraft') + (kind === 'csv' || kind === 'tsv' ? '-' + sh().name : '')) + ext, type);
      app.toast(t('msg.exported'));
    } catch (err) { console.error(err); app.toast(t('msg.exportFailed'), 'error'); }
  };
  def('exportXlsx', whenCommitted(exp('xlsx', '.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')));
  def('exportCsv', whenCommitted(exp('csv', '.csv', 'text/csv;charset=utf-8', () => dialogs.csvOptions(app))));
  def('exportTsv', whenCommitted(exp('tsv', '.tsv', 'text/tab-separated-values;charset=utf-8', () => dialogs.csvOptions(app))));
  def('exportJson', whenCommitted(exp('json', '.gridcraft.json', 'application/json')));
  def('saveVersion', whenCommitted(async () => {
    if (!app.doc) await app.ensureDoc();
    const label = await dialogs.prompt(app, t('act.saveVersion'), t('dlg.versionLabel'), '');
    if (label === null) return;
    try { await app.saveNow(); await app.workerCall({ type: 'version', docId: app.doc.id, label: label.slice(0, 100), auto: false }); app.toast(t('msg.versionSaved')); } catch (err) { app.onStoreError(err); }
  }));
  def('versionHistory', whenCommitted(() => dialogs.versionHistory(app)));
  def('print', whenCommitted(() => dialogs.printDialog(app)));
  def('shortcuts', () => dialogs.shortcutsDialog(app));
  def('functionList', () => dialogs.functionList(app));
  def('about', () => dialogs.aboutDialog(app));
  def('freeSpace', async () => { const n = await store.purgeAutoVersions(); app.toast(t('msg.freed', { n })); });
  void slotFormula; void jsDateToSerial;
  return A;
}

/** Ctrl+D / Ctrl+R：把首行/首列原样复制（公式平移）到选区其余部分，不做序列推算 */
function copyFill(tx, sh, src, dst, vertical) {
  const slots = [];
  for (let r = src.r1; r <= src.r2; r++) for (let c = src.c1; c <= src.c2; c++) slots.push(sh.get(r, c) ?? null);
  const target = vertical ? { ...dst, r1: dst.r1 + 1 } : { ...dst, c1: dst.c1 + 1 };
  const h = src.r2 - src.r1 + 1, w = src.c2 - src.c1 + 1;
  // 逐行/逐列粘贴以保证相对引用按偏移平移
  if (vertical) for (let r = target.r1; r <= target.r2; r++) C.paste(tx, sh, { r1: r, c1: src.c1, r2: r, c2: src.c2 }, { h, w, slots, srcR: src.r1, srcC: src.c1 });
  else for (let c = target.c1; c <= target.c2; c++) C.paste(tx, sh, { r1: src.r1, c1: c, r2: src.r2, c2: c }, { h, w, slots, srcR: src.r1, srcC: src.c1 });
}

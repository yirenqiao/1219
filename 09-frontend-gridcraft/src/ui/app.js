// 应用控制器：文档生命周期、选区、键盘、与 Worker / 存储的同步、状态栏与无障碍播报
import { Workbook, slotFormula, slotVal } from '../core/model.js';
import { History, isStructural } from '../core/history.js';
import * as C from '../core/commands.js';
import { MAX_ROWS, MAX_COLS, cellName, colName, quoteSheet, rangeName, parseRangeA1, parseA1, normRange } from '../core/refs.js';
import { setParseLocale, parseInput } from '../core/parseinput.js';
import { formatValue, generalText } from '../core/numfmt.js';
import { isErr } from '../core/values.js';
import { validationAt, validateValue, filterHiddenRows, displayText } from '../core/datatools.js';
import { EvalContext, evalFormulaText } from '../core/formula/eval.js';
import { shiftFormula } from '../core/refadjust.js';
import { GridView } from './grid.js';
import { Editor } from './editor.js';
import { ChartLayer } from './chartlayer.js';
import * as store from './storage.js';
import { h, $, clear, clamp, isMac } from './dom.js';
import { t, setLang, getLang, detectLang, onLangChange } from '../i18n/index.js';
import { buildActions, keyCombo, SHORTCUTS } from './actions.js';
import { Menus } from './menus.js';
import * as dialogs from './dialogs.js';
import { copySelection, pasteFromEvent } from './clipboard.js';
import { showWelcome, hideWelcome } from './welcome.js';

const SAVE_DELAY = 1200;
const LOG_LIMIT = 4000; // 小于该规模的事务写操作日志，更大的直接触发快照保存

export class App {
  constructor() {
    this.wb = null; this.sheet = null; this.doc = null;
    this.sel = { ranges: [{ r1: 0, c1: 0, r2: 0, c2: 0 }], active: { r: 0, c: 0 }, anchor: { r: 0, c: 0 } };
    this.zoom = 1; this.showGrid = true; this.showFormulas = false; this.readOnly = false; this.touchMode = false;
    this.seq = 0; this.lastStructSeq = 0; this.valueVersion = 0; this.pendingCalc = 0;
    this.dirty = new Map(); this.saveTimer = 0; this.saving = null; this.lastAutoVersion = 0;
    this.clip = null; this.fillPreview = null; this.findHit = null; this.painter = null;
    this.loc = 'en'; this.theme = 'light';
    this.imports = new Map(); this.exports = new Map(); this.reqId = 0;
    this.perf = { lastCalcMs: 0, lastRoundTrip: 0 };
    this.gen = 0; this.genSeq = 0;
    this.saveDelay = SAVE_DELAY; this.logPending = 0; this.lastReplayed = 0;
  }

  async init() {
    const saved = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
    this.theme = saved('gc.theme') || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    document.documentElement.dataset.theme = this.theme;
    this.loc = saved('gc.lang') || detectLang();
    setParseLocale(this.loc);
    this.grid = new GridView(this, $('#grid'));
    this.editor = new Editor(this);
    this.charts = new ChartLayer(this);
    this.actions = buildActions(this);
    this.menus = new Menus(this);
    setLang(this.loc);
    this.menus.build();
    onLangChange(() => this.menus.build());
    this.startWorker();
    this.bindEvents();
    this.channel = 'BroadcastChannel' in window ? new BroadcastChannel('gridcraft') : null;
    if (this.channel) this.channel.onmessage = (e) => this.onChannel(e.data);
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
    // 打开上次的文档；没有则显示欢迎页
    const last = saved('gc.lastDoc');
    const params = new URLSearchParams(location.search);
    const want = params.get('doc') || last;
    let opened = false;
    if (want && !params.has('welcome')) { try { opened = await this.openDoc(want, true); } catch { opened = false; } }
    if (!opened) {
      this.openWorkbook(this.blankWorkbook(), null, 0);
      showWelcome(this);
    }
    setInterval(() => { if (this.clip && this.clip.range) this.grid.invalidate(); }, 120);
    window.gridcraft = this; // 便于调试与端到端测试
    performance.mark('gridcraft-ready');
    document.documentElement.dataset.ready = '1';
  }

  blankWorkbook() { const wb = new Workbook(); wb.addSheet(t('sheet.defaultName', { n: 1 })); return wb; }

  // ---------------------------------------------------------------- Worker
  startWorker() {
    this.worker = new Worker(new URL('../worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this.onWorker(e.data);
    this.worker.onerror = (e) => { console.error('worker error', e.message); };
  }
  onWorker(m) {
    switch (m.type) {
      case 'values': this.applyValues(m); break;
      case 'exported': { const p = this.exports.get(m.id); if (p) { this.exports.delete(m.id); if (m.error) p.reject(new Error(m.error)); else p.resolve(m.buffer); } break; }
      case 'importStart': case 'importRows': case 'importProgress': case 'importDone': case 'importError': case 'importInfo': { const im = this.imports.get(m.id); if (im) im(m); break; }
      case 'error': console.error('worker:', m.error); break;
      default: break;
    }
  }
  /** 把 Worker 算出的公式结果写回主线程模型 */
  applyValues(m) {
    if (m.gen !== this.gen || m.seq < this.lastStructSeq) return; // 结构变化之前的结果位置已失效，等待后续的全量结果
    this.perf.lastCalcMs = m.ms;
    if (m.seq >= this.seq) { this.pendingCalc = 0; this.perf.lastRoundTrip = performance.now() - (this.sentAt || 0); }
    for (const s of m.sheets) {
      const sh = this.wb.sheetById(s.id);
      if (!sh) continue;
      const cells = s.cells;
      for (let i = 0; i < cells.length; i += 3) {
        const row = sh.rows[cells[i]], slot = row && row[cells[i + 1]];
        if (typeof slot === 'object' && slot !== null && slot.f !== undefined) { slot.c = cells[i + 2]; this.touch(sh, cells[i], cells[i]); }
      }
      if (s.spill) {
        sh.spill = new Map(); sh.spR = 0; sh.spC = 0;
        for (let i = 0; i < s.spill.length; i += 3) {
          const r = s.spill[i], c = s.spill[i + 1];
          sh.spill.set(r * 16384 + c, { v: s.spill[i + 2] });
          if (r + 1 > sh.spR) sh.spR = r + 1; if (c + 1 > sh.spC) sh.spC = c + 1;
        }
      }
    }
    this.valueVersion++;
    this.grid.invalidate();
    this.charts.refresh();
    this.updateStatus();
    if (this.dirty.size) this.scheduleSave();
    document.documentElement.dataset.calc = String(m.seq);
  }
  /** 等待 Worker 处理完所有已发送的操作（测试与导出前使用） */
  whenCalculated() {
    return new Promise((res) => { const tick = () => (this.pendingCalc ? setTimeout(tick, 15) : res()); tick(); });
  }

  // ---------------------------------------------------------------- 文档
  touch(sh, r1, r2, metaOnly) {
    let d = this.dirty.get(sh.id);
    if (!d) this.dirty.set(sh.id, d = { all: false, chunks: new Set() });
    if (metaOnly) return;
    if (r1 < 0) d.all = true;
    else if (!d.all) { for (let i = r1 >> 9; i <= (r2 >> 9); i++) d.chunks.add(i); if (d.chunks.size > 4000) d.all = true; }
  }
  /** 装入一个工作簿成为当前文档 */
  openWorkbook(wb, info, seq, opts = {}) {
    this.editor && this.editor.active && this.editor.cancel();
    this.wb = wb; this.doc = info;
    this.seq = seq || 0; this.lastStructSeq = this.seq + 1;
    this.history = new History(wb, (ops, size) => this.onOps(ops, size));
    wb.onTouch = (sh, r1, r2, metaOnly) => this.touch(sh, r1, r2, metaOnly);
    this.dirty = new Map();
    this.sheet = wb.sheets[0];
    this.sel = { ranges: [{ r1: 0, c1: 0, r2: 0, c2: 0 }], active: { r: 0, c: 0 }, anchor: { r: 0, c: 0 } };
    this.clip = null; this.findHit = null;
    this.seq++; this.lastStructSeq = this.seq; this.pendingCalc = 1; this.sentAt = performance.now();
    this.gen = opts.gen ?? ++this.genSeq; // 文档代次：丢弃属于旧文档的计算结果
    if (!opts.workerHasIt) this.worker.postMessage({ type: 'load', doc: wb.toJSON(), seq: this.seq, gen: this.gen, locale: this.loc });
    else this.worker.postMessage({ type: 'dump', seq: this.seq }); // Worker 已持有该工作簿（刚导入）：索要一次全量结果，避免导入时的结果消息因代次不符被丢弃
    $('#doc-name').value = info ? info.name : t('doc.untitled');
    this.grid.resetView();
    this.setReadOnly(false);
    this.refreshAll();
    if (info) { try { localStorage.setItem('gc.lastDoc', info.id); } catch { /* 隐私模式 */ } }
  }
  refreshAll() { this.menus.renderTabs(); this.charts.rebuild(); this.grid.axKey = null; this.grid.invalidate(); this.updateUi(); }

  async openDoc(id, quiet) {
    await this.flush();
    const res = await this.loadVia(id);
    if (!res) { if (!quiet) this.toast(t('msg.docMissing'), 'error'); return false; }
    this.releaseLock();
    this.lastReplayed = res.replayed;
    this.openWorkbook(res.wb, res.info, res.seq, { workerHasIt: true, gen: res.gen });
    if (res.replayed) { this.touchAll(); this.scheduleSave(100); }
    await this.acquireLock(id);
    store.touchDoc(id, { opened: Date.now() }).catch(() => {});
    hideWelcome();
    this.focusGrid();
    return true;
  }
  touchAll() { for (const sh of this.wb.sheets) this.touch(sh, -1, -1); }
  /** 以给定工作簿新建文档并立即落盘 */
  async createDoc(name, wb, opts = {}) {
    await this.flush();
    this.releaseLock();
    const info = { id: store.newId(), name, created: Date.now() };
    this.openWorkbook(wb, info, 0, opts);
    this.touchAll();
    await this.saveNow();
    await this.acquireLock(info.id);
    hideWelcome();
    this.focusGrid();
    return info;
  }
  async ensureDoc() {
    if (this.doc) return;
    // 欢迎页背后的空白文档：第一次修改时才真正创建
    const info = { id: store.newId(), name: $('#doc-name').value || t('doc.untitled'), created: Date.now() };
    this.doc = info;
    try { localStorage.setItem('gc.lastDoc', info.id); } catch { /* 忽略 */ }
    this.touchAll();
    await this.acquireLock(info.id);
  }

  onOps(ops, size) {
    this.seq++;
    this.pendingCalc++;
    this.sentAt = performance.now();
    this.worker.postMessage({ type: 'ops', ops, seq: this.seq });
    if (isStructural(ops)) this.lastStructSeq = this.seq;
    this.valueVersion++;
    if (!this.doc) this.ensureDoc();
    if (this.doc) {
      if (size <= LOG_LIMIT) { this.logPending++; store.appendOps(this.doc.id, this.seq, ops).catch((err) => this.onStoreError(err)).finally(() => { this.logPending--; }); }
      this.scheduleSave(size > LOG_LIMIT ? 50 : this.saveDelay);
    }
    this.setSaveState('dirty');
  }
  scheduleSave(delay = this.saveDelay) { clearTimeout(this.saveTimer); this.saveTimer = setTimeout(() => this.saveNow(), delay); }
  async saveNow() {
    clearTimeout(this.saveTimer);
    if (!this.doc || this.readOnly) return;
    if (this.saving) { await this.saving; if (!this.dirty.size) return; }
    const dirty = this.dirty; this.dirty = new Map();
    const seq = this.seq;
    this.setSaveState('saving');
    const info = { id: this.doc.id, name: this.doc.name, created: this.doc.created };
    this.saving = this.workerCall({ type: 'save', info, seq, dirty: [...dirty].map(([k, v]) => [k, { all: v.all, chunks: [...v.chunks] }]) }).then(() => {
      this.setSaveState(this.dirty.size ? 'dirty' : 'saved');
      if (this.channel) this.channel.postMessage({ type: 'saved', doc: this.doc.id, from: this.tabId });
      this.maybeAutoVersion();
    }).catch((err) => {
      // 失败：把脏标记并回去，稍后重试
      for (const [k, v] of dirty) { const d = this.dirty.get(k); if (!d) this.dirty.set(k, v); else { d.all = d.all || v.all; for (const c of v.chunks) d.chunks.add(c); } }
      this.onStoreError(err);
    }).finally(() => { this.saving = null; });
    await this.saving;
  }
  async flush() { if (this.doc && (this.dirty.size || this.saveTimer)) await this.saveNow(); }
  maybeAutoVersion() {
    const now = Date.now();
    if (!this.doc || now - this.lastAutoVersion < 10 * 60 * 1000) return;
    if (!this.lastAutoVersion) { this.lastAutoVersion = now; return; }
    this.lastAutoVersion = now;
    this.workerCall({ type: 'version', docId: this.doc.id, label: '', auto: true }).catch((err) => this.onStoreError(err));
  }
  onStoreError(err) {
    console.warn('storage', err);
    this.setSaveState('error');
    if (store.isQuotaError(err)) this.banner(t('msg.quota'), [[t('act.freeSpace'), async () => { const n = await store.purgeAutoVersions(); this.toast(t('msg.freed', { n })); this.hideBanner(); this.touchAll(); this.scheduleSave(10); }], [t('act.exportJson'), () => this.actions.exportJson.run()]]);
    else if (!this.storeWarned) { this.storeWarned = true; this.toast(t('msg.saveFailed'), 'error'); }
  }
  setSaveState(s) {
    const el = $('#save-state');
    el.dataset.state = s;
    el.textContent = this.readOnly ? t('state.readOnly') : !this.doc ? '' : s === 'saved' ? t('state.saved') : s === 'saving' ? t('state.saving') : s === 'error' ? t('state.error') : t('state.unsaved');
  }
  async renameDoc(name) {
    name = String(name).trim().slice(0, 120) || t('doc.untitled');
    $('#doc-name').value = name;
    if (!this.doc) return;
    this.doc.name = name;
    await store.touchDoc(this.doc.id, { name }).catch(() => {});
    document.title = name + ' – GridCraft';
  }

  // ---------------------------------------------------------------- 多标签页互斥
  async acquireLock(id) {
    this.tabId = this.tabId || Math.random().toString(36).slice(2);
    this.releaseLock();
    if (!navigator.locks) return true;
    const got = await new Promise((resolve) => {
      navigator.locks.request('gridcraft-doc-' + id, { ifAvailable: true }, (lock) => {
        if (!lock) { resolve(false); return undefined; }
        resolve(true);
        return new Promise((rel) => { this.lockRelease = rel; });
      }).catch(() => resolve(true));
    });
    if (!got) {
      this.setReadOnly(true);
      this.banner(t('msg.lockedElsewhere'), [[t('act.takeOver'), () => this.takeOver()]]);
    } else this.hideBanner();
    return got;
  }
  releaseLock() { if (this.lockRelease) { this.lockRelease(); this.lockRelease = null; } }
  async takeOver() {
    if (!this.doc) return;
    const id = this.doc.id;
    this.channel && this.channel.postMessage({ type: 'takeover', doc: id, from: this.tabId });
    // 等对方保存并释放锁
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const ok = await new Promise((resolve) => navigator.locks.request('gridcraft-doc-' + id, { ifAvailable: true }, (lock) => { if (!lock) { resolve(false); return undefined; } resolve(true); return new Promise((rel) => { this.lockRelease = rel; }); }).catch(() => resolve(false)));
      if (ok) { const res = await this.loadVia(id); if (res) { this.openWorkbook(res.wb, res.info, res.seq, { workerHasIt: true, gen: res.gen }); } this.setReadOnly(false); this.hideBanner(); this.toast(t('msg.tookOver')); return; }
    }
    this.toast(t('msg.takeOverFailed'), 'error');
  }
  async onChannel(m) {
    if (!this.doc || m.doc !== this.doc.id || m.from === this.tabId) return;
    if (m.type === 'takeover' && !this.readOnly) {
      this.editor.cancel();
      await this.flush();
      this.releaseLock();
      this.setReadOnly(true);
      this.banner(t('msg.takenOver'), [[t('act.takeOver'), () => this.takeOver()]]);
    } else if (m.type === 'saved' && this.readOnly) {
      // 只读标签页跟随对方的保存自动刷新
      const res = await this.loadVia(this.doc.id);
      if (res && this.readOnly) { const keep = { sheet: this.sheet.id, sel: this.sel }; this.openWorkbook(res.wb, res.info, res.seq, { workerHasIt: true, gen: res.gen }); this.setReadOnly(true); const sh = this.wb.sheetById(keep.sheet); if (sh) { this.sheet = sh; this.sel = keep.sel; } this.refreshAll(); }
    } else if (m.type === 'deleted') { this.releaseLock(); this.doc = null; this.openWorkbook(this.blankWorkbook(), null, 0); showWelcome(this); }
  }
  setReadOnly(ro) { this.readOnly = ro; document.body.classList.toggle('readonly', ro); this.setSaveState(this.dirty.size ? 'dirty' : 'saved'); }

  // ---------------------------------------------------------------- 事务
  /** 执行可撤销事务；用户级错误以提示条显示。返回 true=有修改，false=无变化，null=失败 */
  run(label, fn) {
    if (this.readOnly) { this.toast(t('msg.readOnly')); return null; }
    try {
      const ok = this.history.run(label, fn, this.snapshotSel());
      this.afterChange();
      return ok;
    } catch (err) {
      if (err instanceof C.UserError) { this.toast(t(err.key, err.params), 'error'); return null; }
      console.error(err); this.toast(t('msg.internalError'), 'error'); return null;
    }
  }
  snapshotSel() { return { sheetId: this.sheet.id, ranges: this.sel.ranges.map((g) => ({ ...g })), active: { ...this.sel.active }, anchor: { ...this.sel.anchor } }; }
  afterChange() {
    if (!this.wb.sheets.includes(this.sheet)) this.sheet = this.wb.sheets[0];
    this.grid.invalidate(); this.charts.rebuild(); this.menus.renderTabs(); this.updateUi();
  }
  undo() { if (this.readOnly) return; if (this.editor.active) return; const e = this.history.undo(); if (e) { this.restoreSel(e.sel); this.afterChange(); this.announce(t('a11y.undone')); } }
  redo() { if (this.readOnly) return; const e = this.history.redo(); if (e) { this.restoreSel(e.sel); this.afterChange(); this.announce(t('a11y.redone')); } }
  restoreSel(s) {
    if (!s) return;
    const sh = this.wb.sheetById(s.sheetId);
    if (sh && sh !== this.sheet) { this.sheet = sh; this.grid.resetView(); }
    if (sh) { this.sel = { ranges: s.ranges.map((g) => ({ ...g })), active: { ...s.active }, anchor: { ...s.anchor } }; this.grid.scrollIntoView(s.active.r, s.active.c); }
  }

  /** 提交单元格输入（含数据验证）；返回是否成功 */
  commitCell(sh, r, c, text) {
    const rule = sh.validations.length ? validationAt(sh, r, c) : null;
    if (rule && text !== '' ) {
      const p = parseInput(text, this.loc);
      if (p.f === undefined) {
        const ctx = new EvalContext(this.wb, this.loc); ctx.sheet = sh; ctx.r = r; ctx.c = c;
        // 自定义公式验证：把待写入的值临时放进单元格后求值
        const old = sh.get(r, c);
        let ok;
        try { sh._set(r, c, p.v === null ? undefined : p.v); ok = validateValue(this.wb, sh, rule.rule, p.v, text, this.loc, (f) => evalFormulaText(f, ctx)); } finally { sh._set(r, c, old); }
        if (!ok) { this.toast(t('msg.validationFailed'), 'error'); return false; }
      }
    }
    return this.run(t('act.edit'), (tx) => C.setInput(tx, sh, r, c, text, this.loc)) !== null;
  }

  // ---------------------------------------------------------------- 选区
  setSelection(ranges, active, anchor = active, opts = {}) {
    this.sel = { ranges, active: { ...active }, anchor: { ...anchor } };
    if (opts.scroll !== false) this.grid.scrollIntoView(active.r, active.c);
    this.grid.invalidate();
    this.updateUi();
  }
  /** 把单元格扩展到所在的合并区域 */
  expandMerge(g) {
    const ms = this.sheet.merges;
    if (!ms.length) return g;
    let out = { ...g }, changed = true;
    while (changed) {
      changed = false;
      for (const m of ms) if (m.r1 <= out.r2 && m.r2 >= out.r1 && m.c1 <= out.c2 && m.c2 >= out.c1 && (m.r1 < out.r1 || m.r2 > out.r2 || m.c1 < out.c1 || m.c2 > out.c2)) {
        out = { r1: Math.min(out.r1, m.r1), c1: Math.min(out.c1, m.c1), r2: Math.max(out.r2, m.r2), c2: Math.max(out.c2, m.c2) }; changed = true;
      }
    }
    return out;
  }
  selectCell(r, c, opts = {}) {
    r = clamp(r, 0, MAX_ROWS - 1); c = clamp(c, 0, MAX_COLS - 1);
    if (this.painter) { const g = this.expandMerge({ r1: r, c1: c, r2: r, c2: c }); this.setSelection([g], { r, c }); return; }
    const g = this.expandMerge({ r1: r, c1: c, r2: r, c2: c });
    this.setSelection(opts.add ? [...this.sel.ranges, g] : [g], { r, c }, { r, c }, opts);
  }
  extendSelection(r, c, scroll = true) {
    const a = this.sel.anchor;
    const g = this.expandMerge(normRange({ r1: a.r, c1: a.c, r2: clamp(r, 0, MAX_ROWS - 1), c2: clamp(c, 0, MAX_COLS - 1) }));
    const ranges = this.sel.ranges.slice(0, -1).concat([g]);
    this.sel = { ranges, active: this.sel.active, anchor: a, focus: { r, c } };
    if (scroll) this.grid.scrollIntoView(r, c);
    this.grid.invalidate();
    this.updateUi(true);
  }
  selectAll() { this.setSelection([{ r1: 0, c1: 0, r2: MAX_ROWS - 1, c2: MAX_COLS - 1 }], this.sel.active, this.sel.active, { scroll: false }); }
  onSelectionSettled() { if (this.painter) this.applyPainter(); this.updateUi(); }
  curRange() { return this.sel.ranges[this.sel.ranges.length - 1]; }

  /** 键盘移动活动单元格（考虑隐藏行列与合并） */
  move(dr, dc, extend = false, jump = false) {
    const { rowAx, colAx } = this.grid.fullAxes();
    const from = extend ? (this.sel.focus || this.farCorner()) : this.sel.active;
    let r = from.r, c = from.c;
    const m = this.sheet.mergeAt(r, c);
    if (m) { if (dr > 0) r = m.r2; if (dr < 0) r = m.r1; if (dc > 0) c = m.c2; if (dc < 0) c = m.c1; }
    if (jump) [r, c] = this.jumpTarget(r, c, dr, dc);
    else { if (dr) r = rowAx.step(r, Math.sign(dr), Math.abs(dr)); if (dc) c = colAx.step(c, Math.sign(dc), Math.abs(dc)); }
    if (extend) this.extendSelection(r, c); else this.selectCell(r, c);
  }
  farCorner() { const g = this.curRange(), a = this.sel.anchor; return { r: a.r === g.r1 ? g.r2 : g.r1, c: a.c === g.c1 ? g.c2 : g.c1 }; }
  /** Ctrl+方向键：跳到数据区域边缘 */
  jumpTarget(r, c, dr, dc) {
    const sh = this.sheet, ext = sh.extent();
    const has = (rr, cc) => sh.valueAt(rr, cc) !== null;
    const lim = dr ? (dr > 0 ? ext.rows - 1 : 0) : (dc > 0 ? ext.cols - 1 : 0);
    let pr = r, pc = c;
    const step = () => { pr += dr; pc += dc; };
    const inb = () => (dr ? (dr > 0 ? pr <= lim : pr >= 0) : (dc > 0 ? pc <= lim : pc >= 0));
    const cur = has(r, c);
    step();
    if (!inb()) return [dr > 0 ? MAX_ROWS - 1 : dr < 0 ? 0 : r, dc > 0 ? MAX_COLS - 1 : dc < 0 ? 0 : c];
    if (cur && has(pr, pc)) { while (inb() && has(pr, pc)) step(); return [pr - dr, pc - dc]; }
    while (inb() && !has(pr, pc)) step();
    if (inb()) return [pr, pc];
    return [dr > 0 ? MAX_ROWS - 1 : dr < 0 ? 0 : r, dc > 0 ? MAX_COLS - 1 : dc < 0 ? 0 : c];
  }
  /** 提交后移动：选区多格时在选区内循环，否则直接移动 */
  moveAfterCommit(dir) {
    const d = { up: [-1, 0], down: [1, 0], left: [0, -1], right: [0, 1] }[dir];
    const g = this.curRange();
    if (this.sel.ranges.length === 1 && (g.r1 !== g.r2 || g.c1 !== g.c2) && g.r2 - g.r1 < 100000) {
      const m = this.sheet.mergeAt(g.r1, g.c1);
      if (!(m && m.r2 === g.r2 && m.c2 === g.c2)) {
        let { r, c } = this.sel.active;
        if (d[0]) { r += d[0]; if (r > g.r2) { r = g.r1; c = c >= g.c2 ? g.c1 : c + 1; } else if (r < g.r1) { r = g.r2; c = c <= g.c1 ? g.c2 : c - 1; } }
        else { c += d[1]; if (c > g.c2) { c = g.c1; r = r >= g.r2 ? g.r1 : r + 1; } else if (c < g.c1) { c = g.c2; r = r <= g.r1 ? g.r2 : r - 1; } }
        this.sel.active = { r, c }; this.grid.scrollIntoView(r, c); this.grid.invalidate(); this.updateUi();
        return;
      }
    }
    this.move(d[0], d[1]);
  }
  switchSheet(id) {
    const sh = this.wb.sheetById(id);
    if (!sh || sh === this.sheet) return;
    if (this.editor.active && !this.editor.isFormula()) { if (!this.editor.commit()) return; }
    this.sheetState = this.sheetState || new Map();
    this.sheetState.set(this.sheet.id, { sel: this.sel, sx: this.grid.sx, sy: this.grid.sy });
    this.sheet = sh;
    const st = this.sheetState.get(id);
    this.sel = st ? st.sel : { ranges: [{ r1: 0, c1: 0, r2: 0, c2: 0 }], active: { r: 0, c: 0 }, anchor: { r: 0, c: 0 } };
    this.grid.resetView();
    if (st) { this.grid.axes(); this.grid.setScroll(st.sx, st.sy); }
    this.refreshAll();
    this.announce(t('a11y.sheet', { name: sh.name }));
    if (this.editor.active) this.editor.refresh();
  }

  // ---------------------------------------------------------------- 网格回调
  focusGrid() { if (this.editor.active && this.editor.source === 'bar') this.editor.bar.focus({ preventScroll: true }); else this.editor.ta.focus({ preventScroll: true }); }
  onViewScroll() { this.charts.position(); this.menus.closePopups(true); }
  onAfterDraw() { if (this.editor.active) { if (this.sheet.id === this.editor.sheetId) this.editor.layout(); } else this.editor.park(); this.charts.position(); this.grid.positionHandles(); }
  onHover(hit) {
    const tip = $('#cell-tip');
    if (!hit || hit.area !== 'cell') { tip.hidden = true; return; }
    const m = this.sheet.mergeAt(hit.r, hit.c);
    const slot = this.sheet.get(m ? m.r1 : hit.r, m ? m.c1 : hit.c);
    const v = slotVal(slot);
    let text = slot && slot.n ? slot.n : '';
    if (isErr(v)) text = (text ? text + '\n' : '') + v.e + ' — ' + t('errhelp.' + v.e);
    if (!text) { tip.hidden = true; return; }
    const rc = this.grid.cellRect(hit.r, hit.c);
    tip.textContent = text; tip.hidden = false;
    tip.style.left = clamp(rc.x + rc.w + 4, 0, this.grid.vw - 220) + 'px'; tip.style.top = Math.max(0, rc.y) + 'px';
  }
  onContextMenu(hit, x, y) {
    if (this.editor.active && !this.editor.commit()) return;
    const inSel = this.sel.ranges.some((g) => hit.r >= g.r1 && hit.r <= g.r2 && hit.c >= g.c1 && hit.c <= g.c2);
    if (hit.area === 'cell' && !inSel) this.selectCell(hit.r, hit.c, { scroll: false });
    else if (hit.area === 'colhdr' && !this.sel.ranges.some((g) => g.r1 === 0 && g.r2 >= MAX_ROWS - 1 && hit.c >= g.c1 && hit.c <= g.c2)) this.setSelection([{ r1: 0, r2: MAX_ROWS - 1, c1: hit.c, c2: hit.c }], { r: 0, c: hit.c }, undefined, { scroll: false });
    else if (hit.area === 'rowhdr' && !this.sel.ranges.some((g) => g.c1 === 0 && g.c2 >= MAX_COLS - 1 && hit.r >= g.r1 && hit.r <= g.r2)) this.setSelection([{ r1: hit.r, r2: hit.r, c1: 0, c2: MAX_COLS - 1 }], { r: hit.r, c: 0 }, undefined, { scroll: false });
    this.menus.context(hit.area, x, y);
  }
  showResizeTip(k, i, size, x, y) { const tip = $('#cell-tip'); tip.hidden = false; tip.textContent = (k === 'col' ? t('tip.width') : t('tip.height')) + ': ' + size + 'px'; tip.style.left = clamp(x + 12, 0, this.grid.vw - 120) + 'px'; tip.style.top = clamp(y + 12, 0, this.grid.vh - 30) + 'px'; }
  hideResizeTip() { $('#cell-tip').hidden = true; }
  /** 调整行高/列宽：若拖动的行/列在整行/整列选区内，则对选中的全部行/列生效 */
  resizeAxis(k, i, size) {
    const idx = this.selectedAxis(k, i);
    this.run(t(k === 'col' ? 'act.colWidth' : 'act.rowHeight'), (tx) => {
      if (size <= 0) C.hideAxis(tx, this.sheet, k, Math.min(...idx), Math.max(...idx), true);
      else C.resizeAxis(tx, this.sheet, k, idx, Math.max(4, Math.min(2000, size)));
    });
  }
  selectedAxis(k, i) {
    const whole = this.sel.ranges.filter((g) => (k === 'col' ? g.r1 === 0 && g.r2 >= MAX_ROWS - 1 : g.c1 === 0 && g.c2 >= MAX_COLS - 1));
    const hit = whole.some((g) => (k === 'col' ? i >= g.c1 && i <= g.c2 : i >= g.r1 && i <= g.r2));
    if (!hit) return [i];
    const out = [];
    const lim = k === 'col' ? this.sheet.extent().cols + 50 : this.sheet.extent().rows + 200;
    for (const g of whole) for (let x = (k === 'col' ? g.c1 : g.r1); x <= Math.min(k === 'col' ? g.c2 : g.r2, lim); x++) out.push(x);
    return out;
  }
  autoFit(k, i) {
    const idx = this.selectedAxis(k, i);
    this.run(t('act.autoFit'), (tx) => {
      for (const x of idx.slice(0, 500)) C.resizeAxis(tx, this.sheet, k, [x], k === 'col' ? this.grid.measureCol(x) : this.grid.measureRow(x));
    });
  }
  doFill(src, dst) {
    if (this.run(t('act.fill'), (tx) => C.fillRange(tx, this.sheet, src, dst))) this.setSelection([dst], this.sel.active, this.sel.anchor, { scroll: false });
  }
  openFilterMenu(c, rc) { dialogs.filterMenu(this, c, rc); }
  openValidationList(rc) { dialogs.validationList(this, rc); }

  /** 重新计算筛选隐藏行并写入模型 */
  applyFilter(tx) {
    const sh = this.sheet;
    const want = filterHiddenRows(this.wb, sh, this.loc);
    const idx = [], val = [];
    for (const r of sh.filtR) if (!want.has(r)) { idx.push(r); val.push(false); }
    for (const r of want) if (!sh.filtR.has(r)) { idx.push(r); val.push(true); }
    if (idx.length) tx.do({ t: 'rc', sh: sh.id, k: 'filtR', idx, val });
  }

  // ---------------------------------------------------------------- 格式刷
  startPainter() {
    const a = this.sel.active, g = this.curRange();
    const styles = [];
    for (let r = g.r1; r <= Math.min(g.r2, g.r1 + 200); r++) { const row = []; for (let c = g.c1; c <= Math.min(g.c2, g.c1 + 50); c++) row.push(this.sheet.styleAt(r, c)); styles.push(row); }
    this.painter = { styles }; void a;
    document.body.classList.add('painting');
    this.toast(t('msg.painter'));
    this.updateUi();
  }
  applyPainter() {
    const p = this.painter; this.painter = null; document.body.classList.remove('painting');
    const g = this.curRange();
    const single = g.r1 === g.r2 && g.c1 === g.c2;
    const tgt = single ? { r1: g.r1, c1: g.c1, r2: g.r1 + p.styles.length - 1, c2: g.c1 + p.styles[0].length - 1 } : g;
    this.run(t('act.formatPainter'), (tx) => C.styleRanges(tx, this.sheet, [{ r1: tgt.r1, c1: tgt.c1, r2: Math.min(tgt.r2, tgt.r1 + 5000), c2: Math.min(tgt.c2, tgt.c1 + 500) }], (st, r, c) => ({ ...this.wb.styles[p.styles[(r - tgt.r1) % p.styles.length][(c - tgt.c1) % p.styles[0].length]] })));
    this.updateUi();
  }

  // ---------------------------------------------------------------- 键盘
  bindEvents() {
    const ta = this.editor.ta;
    ta.addEventListener('keydown', (e) => this.onKeyDown(e));
    ta.addEventListener('copy', (e) => { if (!this.editor.active) { e.preventDefault(); copySelection(this, e, false); } });
    ta.addEventListener('cut', (e) => { if (!this.editor.active) { e.preventDefault(); copySelection(this, e, true); } });
    ta.addEventListener('paste', (e) => { if (!this.editor.active) { e.preventDefault(); pasteFromEvent(this, e); } });
    document.addEventListener('keydown', (e) => {
      // 焦点不在输入控件上时，把键盘交还给网格
      const el = document.activeElement;
      if (el === document.body && !$('.dialog-backdrop') && !$('#welcome:not([hidden])')) { this.focusGrid(); this.onKeyDown(e); }
    });
    window.addEventListener('beforeunload', () => { if (this.doc && this.dirty.size && !this.readOnly) this.saveNow(); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') this.flush(); });
    window.addEventListener('pagehide', () => this.flush());
    $('#grid-scroll').addEventListener('wheel', (e) => { if (e.ctrlKey || e.metaKey) { e.preventDefault(); this.setZoom(this.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1)); } }, { passive: false });
    const nb = $('#name-box');
    nb.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this.gotoName(nb.value.trim()); } else if (e.key === 'Escape') { this.updateUi(); this.focusGrid(); } });
    nb.addEventListener('focus', () => nb.select());
    const dn = $('#doc-name');
    dn.addEventListener('change', () => this.renameDoc(dn.value));
    dn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); this.focusGrid(); } });
    $('#lang-select').addEventListener('change', (e) => this.setLanguage(e.target.value));
    $('#btn-theme').addEventListener('click', () => this.setTheme(this.theme === 'dark' ? 'light' : 'dark'));
    $('#btn-home').addEventListener('click', () => this.actions.openDocs.run());
    window.addEventListener('resize', () => this.menus.closePopups());
  }

  onKeyDown(e) {
    if (e.defaultPrevented) return;
    if (this.editor.active) { this.editor.onKey(e); return; }
    if (e.isComposing || e.keyCode === 229) return; // 输入法开始组合：交给编辑器的 compositionstart
    const combo = keyCombo(e);
    const act = SHORTCUTS.get(combo);
    if (act) {
      const a = this.actions[act];
      if (a && a.native) return; // 复制/剪切/粘贴走浏览器原生事件，才能访问系统剪贴板
      e.preventDefault();
      if (a) a.run();
      return;
    }
    const k = e.key, mod = e.ctrlKey || e.metaKey;
    const page = this.grid.pageRows();
    switch (k) {
      case 'ArrowUp': this.move(-1, 0, e.shiftKey, mod); break;
      case 'ArrowDown': if (e.altKey) { this.openDropdown(); break; } this.move(1, 0, e.shiftKey, mod); break;
      case 'ArrowLeft': this.move(0, -1, e.shiftKey, mod); break;
      case 'ArrowRight': this.move(0, 1, e.shiftKey, mod); break;
      case 'PageDown': if (e.altKey) this.move(0, 10, e.shiftKey); else this.move(page, 0, e.shiftKey); break;
      case 'PageUp': if (e.altKey) this.move(0, -10, e.shiftKey); else this.move(-page, 0, e.shiftKey); break;
      case 'Home': if (mod) { if (e.shiftKey) this.extendSelection(0, 0); else this.selectCell(this.sheet.freeze.r, this.sheet.freeze.c); } else if (e.shiftKey) this.extendSelection((this.sel.focus || this.sel.active).r, 0); else this.selectCell(this.sel.active.r, 0); break;
      case 'End': { const ext = this.sheet.extent(); const r = Math.max(0, ext.rows - 1), c = Math.max(0, ext.cols - 1); if (mod) { if (e.shiftKey) this.extendSelection(r, c); else this.selectCell(r, c); } else { const [rr, cc] = this.jumpTarget(this.sel.active.r, this.sel.active.c, 0, 1); if (e.shiftKey) this.extendSelection(rr, Math.min(cc, c)); else this.selectCell(rr, Math.min(cc, Math.max(c, 0))); } break; }
      case 'Enter': this.moveAfterCommit(e.shiftKey ? 'up' : 'down'); break;
      case 'Tab': this.moveAfterCommit(e.shiftKey ? 'left' : 'right'); break;
      case 'Escape': if (this.painter) { this.painter = null; document.body.classList.remove('painting'); } if (this.clip) { this.clip = null; this.grid.invalidate(); } this.charts.select(null); this.menus.closePopups(); return;
      case 'Backspace': case 'Delete': if (this.charts.selected) { this.charts.removeSelected(); break; } this.actions.clearContents.run(); break;
      case 'F2': this.editor.start(null, true); break;
      case 'ContextMenu': { const rc = this.grid.cellRect(this.sel.active.r, this.sel.active.c); const b = $('#grid').getBoundingClientRect(); this.menus.context('cell', b.left + rc.x + 10, b.top + rc.y + rc.h); break; }
      default:
        if (k === 'F10' && e.shiftKey) { const rc = this.grid.cellRect(this.sel.active.r, this.sel.active.c); const b = $('#grid').getBoundingClientRect(); this.menus.context('cell', b.left + rc.x + 10, b.top + rc.y + rc.h); break; }
        if (e.altKey && !mod && k.length === 1) { if (this.menus.openByAccessKey(k)) break; }
        // 可打印字符：不拦截，让它直接进入常驻输入框并触发编辑（对输入法同样有效）
        if (k.length === 1 && !mod && !e.altKey) { if (this.readOnly) { e.preventDefault(); this.toast(t('msg.readOnly')); } return; }
        return;
    }
    e.preventDefault();
  }
  openDropdown() {
    const a = this.sel.active, sh = this.sheet;
    const rc = this.grid.cellRect(a.r, a.c);
    const v = validationAt(sh, a.r, a.c);
    if (v && v.rule.type === 'list') { this.openValidationList(rc); return; }
    if (sh.filter && a.r === sh.filter.range.r1 && a.c >= sh.filter.range.c1 && a.c <= sh.filter.range.c2) this.openFilterMenu(a.c, rc);
  }
  gotoName(text) {
    if (!text) return;
    const nm = this.wb.names.get(text.toLowerCase());
    const g = parseRangeA1(nm ? nm.ref.replace(/^=/, '') : text);
    if (g) {
      const sh = g.sheet !== undefined ? this.wb.sheetByName(g.sheet) : this.sheet;
      if (sh) { if (sh !== this.sheet) this.switchSheet(sh.id); this.setSelection([{ r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 }], { r: g.r1, c: g.c1 }); this.focusGrid(); return; }
    }
    // 输入了一个合法的新名字 → 为当前选区定义名称
    if (/^[\p{L}_\\][\p{L}\p{N}_.]*$/u.test(text) && !parseA1(text) && !/^(true|false)$/i.test(text)) {
      const list = [...this.wb.names.values()].map((n) => [n.name, n.ref]).filter((n) => n[0].toLowerCase() !== text.toLowerCase());
      list.push([text, absRef(this.sheet.name, this.curRange())]);
      if (this.run(t('act.defineName'), (tx) => C.setNames(tx, list))) this.toast(t('msg.nameDefined', { name: text }));
      this.focusGrid();
      return;
    }
    this.toast(t('msg.badReference'), 'error');
    this.updateUi();
  }

  // ---------------------------------------------------------------- 外观与语言
  setZoom(z) {
    z = clamp(Math.round(z * 20) / 20, 0.5, 3);
    if (z === this.zoom) return;
    const a = this.sel.active;
    const { sx, sy } = this.grid;
    this.zoom = z; this.grid.axKey = null; this.grid.axes(); this.grid.updateSpacer();
    this.grid.setScroll(sx, sy); // 滚动条位置按新比例重设，保持可见区域不跳动
    this.grid.scrollIntoView(a.r, a.c); this.grid.invalidate(); this.charts.position(); this.updateUi();
  }
  setTheme(th) { this.theme = th; document.documentElement.dataset.theme = th; try { localStorage.setItem('gc.theme', th); } catch { /* 忽略 */ } this.grid.readColors(); this.charts.rebuild(); this.menus.updateState(); }
  setLanguage(l) {
    this.loc = l; setParseLocale(l); setLang(l);
    try { localStorage.setItem('gc.lang', l); } catch { /* 忽略 */ }
    this.worker.postMessage({ type: 'locale', locale: l });
    this.pendingCalc++; this.seq++; this.worker.postMessage({ type: 'ops', ops: [], seq: this.seq });
    this.valueVersion++;
    this.refreshAll(); this.setSaveState($('#save-state').dataset.state || 'saved');
    if (!$('#welcome').hidden) showWelcome(this);
  }

  // ---------------------------------------------------------------- 界面刷新
  updateUi(light) {
    const a = this.sel.active, g = this.curRange();
    const nb = $('#name-box');
    if (document.activeElement !== nb) {
      const dragging = this.grid.drag && (g.r1 !== g.r2 || g.c1 !== g.c2);
      nb.value = dragging && g.r2 < MAX_ROWS - 1 && g.c2 < MAX_COLS - 1 ? `${g.r2 - g.r1 + 1}R × ${g.c2 - g.c1 + 1}C` : cellName(a.r, a.c);
    }
    $('#lang-select').value = getLang();
    if (!this.editor.active) this.editor.park();
    if (!light) this.menus.updateState();
    this.updateStatus();
    this.announceCell();
  }
  updateStatus() { clearTimeout(this.statusTimer); this.statusTimer = setTimeout(() => this.computeStatus(), 60); }
  computeStatus() {
    const sh = this.sheet, ext = sh.extent();
    let sum = 0, n = 0, cnt = 0, min = Infinity, max = -Infinity, cells = 0;
    for (const g of this.sel.ranges) {
      const r2 = Math.min(g.r2, ext.rows - 1), c2 = Math.min(g.c2, ext.cols - 1);
      if (r2 < g.r1 || c2 < g.c1) continue;
      cells += (r2 - g.r1 + 1) * (c2 - g.c1 + 1);
      if (cells > 3000000) { cnt = -1; break; }
      for (let r = g.r1; r <= r2; r++) {
        if (sh.filtR.size && sh.filtR.has(r)) continue;
        for (let c = g.c1; c <= c2; c++) { const v = sh.valueAt(r, c); if (v === null) continue; cnt++; if (typeof v === 'number') { sum += v; n++; if (v < min) min = v; if (v > max) max = v; } }
      }
    }
    const el = $('#status-agg');
    clear(el);
    const fmt = (v) => formatValue(Number(v.toPrecision(12)), Math.abs(v) >= 1000 ? '#,##0.##' : 'General', this.loc).text.replace(/\.$/, '');
    if (cnt < 0) el.append(h('span', { text: t('status.tooMany') }));
    else if (cnt > 1 || (cnt === 1 && this.sel.ranges.length > 1)) {
      if (n > 0) el.append(h('span', { id: 'st-sum', text: t('status.sum') + ': ' + fmt(sum) }), h('span', { id: 'st-avg', text: t('status.avg') + ': ' + fmt(sum / n) }), h('span', { class: 'opt', text: t('status.min') + ': ' + fmt(min) }), h('span', { class: 'opt', text: t('status.max') + ': ' + fmt(max) }));
      el.append(h('span', { id: 'st-count', text: t('status.count') + ': ' + cnt }));
    }
    $('#status-zoom').textContent = Math.round(this.zoom * 100) + '%';
    const info = $('#status-info');
    info.textContent = sh.filtR.size ? t('status.filtered', { n: sh.filtR.size }) : (this.pendingCalc ? t('status.calculating') : '');
  }
  /** 屏幕阅读器播报活动单元格 */
  announceCell() {
    const a = this.sel.active, sh = this.sheet;
    const key = sh.id + ':' + a.r + ':' + a.c + ':' + this.valueVersion + ':' + this.sel.ranges.length + ':' + rangeName(this.curRange());
    if (key === this.lastAnnounce) return;
    this.lastAnnounce = key;
    const slot = sh.get(a.r, a.c);
    const txt = displayText(this.wb, sh, a.r, a.c, this.loc);
    const g = this.curRange();
    const multi = g.r1 !== g.r2 || g.c1 !== g.c2;
    let msg = cellName(a.r, a.c) + ' ' + (txt === '' ? t('a11y.empty') : txt);
    const f = slotFormula(slot);
    if (f) msg += ', ' + t('a11y.formula') + ' ' + f;
    if (slot && slot.n) msg += ', ' + t('a11y.comment') + ' ' + slot.n;
    if (multi) msg += ', ' + t('a11y.selected', { range: rangeName(g) });
    const cell = $('#a11y-cell');
    cell.setAttribute('aria-rowindex', a.r + 1); cell.setAttribute('aria-colindex', a.c + 1);
    this.editor.ta.setAttribute('aria-label', msg);
    $('#a11y-grid').setAttribute('aria-rowcount', Math.max(sh.extent().rows, a.r + 1)); $('#a11y-grid').setAttribute('aria-colcount', Math.max(sh.extent().cols, a.c + 1));
    clearTimeout(this.annTimer);
    this.annTimer = setTimeout(() => this.announce(msg), 120);
  }
  announce(msg) { const live = $('#live'); live.textContent = ''; setTimeout(() => { live.textContent = msg; }, 10); }

  toast(msg, kind = 'info') {
    const box = $('#toasts');
    const el = h('div', { class: 'toast ' + kind, role: kind === 'error' ? 'alert' : 'status', text: msg });
    box.append(el);
    while (box.children.length > 4) box.firstChild.remove();
    setTimeout(() => el.remove(), kind === 'error' ? 6000 : 3500);
  }
  banner(msg, buttons = []) {
    const b = $('#banner');
    clear(b); b.hidden = false;
    b.append(h('span', { text: msg }), ...buttons.map(([label, fn]) => h('button', { class: 'btn small', text: label, onclick: fn })));
    this.grid.resize();
  }
  hideBanner() { const b = $('#banner'); if (!b.hidden) { b.hidden = true; clear(b); this.grid.resize(); } }

  // ---------------------------------------------------------------- 导入导出（经由 Worker）
  exportVia(kind, opts = {}) {
    return this.whenCalculated().then(() => new Promise((resolve, reject) => {
      const id = ++this.reqId;
      this.exports.set(id, { resolve, reject });
      this.worker.postMessage({ type: 'export', id, kind, sheetId: this.sheet.id, name: this.doc ? this.doc.name : '', ...opts });
    }));
  }
  /** 向 Worker 发请求并等待应答 */
  workerCall(msg) { return new Promise((resolve, reject) => { const id = ++this.reqId; this.exports.set(id, { resolve, reject }); this.worker.postMessage({ ...msg, id }); }); }
  /** Worker 的诊断信息（堆大小、公式数），性能测试用 */
  workerStats() { return this.workerCall({ type: 'stats' }); }
  /**
   * 经由 Worker 从 IndexedDB 读取文档：Worker 负责读库、重放操作日志并建立镜像，再把内容分批发回，
   * 主线程不会被大文档的反序列化长时间阻塞。返回 {wb, info, seq, replayed, gen} 或 null。
   */
  loadVia(docId) {
    return new Promise((resolve) => {
      const id = ++this.reqId, gen = ++this.genSeq;
      let wb = null, extra = null;
      this.imports.set(id, (m) => {
        if (m.type === 'importStart') { wb = Workbook.fromJSON({ styles: m.head.styles, names: m.head.names, nextId: m.head.nextId, sheets: m.head.sheets }); extra = m.extra; }
        else if (m.type === 'importRows') { const sh = wb.sheets[m.sheet]; for (const x of m.rows) sh.loadRow(x); }
        else if (m.type === 'importError') { this.imports.delete(id); resolve(null); }
        else if (m.type === 'importDone') { this.imports.delete(id); wb.newStyles = wb.styles.length; resolve({ wb, info: extra.info, seq: extra.seq, replayed: extra.replayed, gen }); }
      });
      this.worker.postMessage({ type: 'open', id, docId, gen });
    });
  }
  /** 导入文件为新文档；返回 Promise */
  importFile(file, opts = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.reqId;
      const prog = dialogs.progress(this, t('msg.importing', { name: file.name }));
      let wb = null, info = { warnings: [] };
      const seq = 1, gen = ++this.genSeq;
      this.imports.set(id, async (m) => {
        try {
          if (m.type === 'importStart') wb = Workbook.fromJSON({ styles: m.head.styles, names: m.head.names, nextId: m.head.nextId, sheets: m.head.sheets });
          else if (m.type === 'importRows') { const sh = wb.sheets[m.sheet]; for (const x of m.rows) sh.loadRow(x); }
          else if (m.type === 'importProgress') prog.set(m.pct, m.rows);
          else if (m.type === 'importInfo') info.encoding = m.encoding;
          else if (m.type === 'importError') { this.imports.delete(id); prog.close(); this.toast(t('msg.importFailed', { msg: t(has(m.error) ? m.error : 'err.badFile') }), 'error'); reject(new Error(m.error)); }
          else if (m.type === 'importDone') {
            this.imports.delete(id);
            if (m.styles) wb.setStyles(m.styles);
            wb.newStyles = wb.styles.length;
            prog.close();
            const name = file.name.replace(/\.(csv|tsv|tab|txt|xlsx|json|gridcraft)$/i, '') || t('doc.untitled');
            await this.createDoc(name, wb, { workerHasIt: true, gen });
            for (const w of m.warnings || []) this.toast(t(w), 'error');
            if (info.encoding && !/^utf-8$/i.test(info.encoding)) this.toast(t('msg.encodingDetected', { enc: info.encoding }));
            resolve(wb);
          }
        } catch (err) { this.imports.delete(id); prog.close(); reject(err); }
      });
      this.flush().then(() => this.worker.postMessage({ type: 'import', id, file, name: file.name, seq, gen, ...opts }));
    });
  }
}

const has = (k) => typeof k === 'string' && /^(err|zip|xml|xlsx|warn)\./.test(k) && t(k) !== k;
/** 生成带工作表名的绝对引用文本（命名区域用） */
export function absRef(sheetName, g) {
  let s;
  if (g.r1 === 0 && g.r2 >= MAX_ROWS - 1) s = '$' + colName(g.c1) + ':$' + colName(g.c2);
  else if (g.c1 === 0 && g.c2 >= MAX_COLS - 1) s = '$' + (g.r1 + 1) + ':$' + (g.r2 + 1);
  else s = cellName(g.r1, g.c1, true, true) + (g.r1 === g.r2 && g.c1 === g.c2 ? '' : ':' + cellName(g.r2, g.c2, true, true));
  return quoteSheet(sheetName) + '!' + s;
}
void shiftFormula; void generalText; void isMac;

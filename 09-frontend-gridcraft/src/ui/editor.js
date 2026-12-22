// 单元格编辑器与编辑栏：IME 友好的常驻输入框、公式着色、函数自动补全、参数提示、点选引用
import { tokenize, refText } from '../core/formula/lexer.js';
import { parseFormula } from '../core/formula/parser.js';
import { FUNCS } from '../core/formula/eval.js';
import '../core/formula/functions/index.js';
import { parseInput } from '../core/parseinput.js';
import { formatValue, isDateFormat, generalText, resolveFormat } from '../core/numfmt.js';
import { slotFormula, slotRaw } from '../core/model.js';
import { quoteSheet, MAX_ROWS, MAX_COLS } from '../core/refs.js';
import { h, clear, clamp } from './dom.js';
import { t } from '../i18n/index.js';

export const REF_COLORS = ['#2563eb', '#dc2626', '#9333ea', '#059669', '#d97706', '#db2777', '#0891b2', '#65a30d'];

/** 单元格内容 → 可再次解析的编辑文本 */
export function editText(slot, style, loc) {
  const f = slotFormula(slot);
  if (f !== undefined) return f;
  const v = slotRaw(slot);
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') {
    const nf = style && style.nf;
    if (nf && isDateFormat(nf)) {
      const hasDate = v >= 1, hasTime = Math.abs(v - Math.round(v)) > 1e-9;
      return formatValue(v, hasDate && hasTime ? 'yyyy-mm-dd hh:mm:ss' : hasDate ? 'yyyy-mm-dd' : 'hh:mm:ss').text;
    }
    if (nf && /%/.test(resolveFormat(nf, loc)) && !/"[^"]*%[^"]*"/.test(nf)) return generalText(Number((v * 100).toPrecision(15))) + '%';
    return generalText(v);
  }
  // 文本若会被识别成别的类型，加前导单引号保持为文本
  const p = parseInput(v, loc);
  return p.f !== undefined || typeof p.v !== 'string' || v[0] === "'" ? "'" + v : v;
}

export class Editor {
  constructor(app) {
    this.app = app;
    this.wrap = document.getElementById('cell-editor-wrap');
    this.ta = document.getElementById('cell-editor');
    this.hl = document.getElementById('cell-hl');
    this.bar = document.getElementById('formula-input');
    this.barHl = document.getElementById('formula-hl');
    this.active = false; this.mode = 'enter'; this.source = 'cell';
    this.sheetId = 0; this.r = 0; this.c = 0;
    this.pickSpan = null; this.pickCell = null; this.refs = [];
    this.pop = null; this.popItems = []; this.popIndex = 0; this.hint = null;
    this.composing = false;
    for (const el of [this.ta, this.bar]) {
      el.addEventListener('input', () => this.onInput(el));
      el.addEventListener('compositionstart', () => { this.composing = true; if (!this.active) this.start(null, false, el === this.bar ? 'bar' : 'cell'); });
      el.addEventListener('compositionend', () => { this.composing = false; });
      el.addEventListener('select', () => this.refresh());
      el.addEventListener('click', () => { this.pickSpan = null; this.refresh(); });
      el.addEventListener('scroll', () => { const b = el === this.ta ? this.hl : this.barHl; b.scrollTop = el.scrollTop; b.scrollLeft = el.scrollLeft; });
    }
    this.bar.addEventListener('focus', () => { if (!this.active && !this.app.readOnly) this.start(null, true, 'bar'); });
    this.bar.addEventListener('keydown', (e) => this.app.onKeyDown(e));
  }

  get el() { return this.source === 'bar' ? this.bar : this.ta; }
  get text() { return this.el.value; }
  isFormula() { return this.active && this.text[0] === '='; }

  /** 进入编辑。initial 为 null 且 keep 为真时载入单元格现有内容 */
  start(initial, keep, source = 'cell') {
    const app = this.app;
    if (app.readOnly) { app.toast(t('msg.readOnly')); return false; }
    const a = app.sel.active;
    const m = app.sheet.mergeAt(a.r, a.c);
    this.sheetId = app.sheet.id; this.r = m ? m.r1 : a.r; this.c = m ? m.c1 : a.c;
    this.active = true; this.source = source; this.mode = keep || source === 'bar' ? 'edit' : 'enter';
    this.pickSpan = null; this.pickCell = null;
    if (keep) {
      const txt = editText(app.sheet.get(this.r, this.c), app.wb.styles[app.sheet.styleAt(this.r, this.c)], app.loc);
      this.ta.value = txt; this.bar.value = txt;
    } else if (initial !== null && initial !== undefined) { this.ta.value = initial; this.bar.value = initial; }
    else { this.bar.value = this.ta.value; }
    this.wrap.classList.add('editing');
    if (source === 'cell') { this.ta.focus(); if (keep || initial) this.ta.setSelectionRange(this.ta.value.length, this.ta.value.length); }
    app.grid.scrollIntoView(a.r, a.c);
    this.refresh();
    app.grid.invalidate();
    return true;
  }

  onInput(el) {
    if (!this.active) {
      if (el !== this.ta || el.value === '') return;
      if (!this.start(null, false, 'cell')) { el.value = ''; return; }
    }
    this.source = el === this.bar ? 'bar' : 'cell';
    const other = el === this.bar ? this.ta : this.bar;
    other.value = el.value;
    this.pickSpan = null; this.pickCell = null;
    this.refresh();
  }

  /** 重新计算着色、引用高亮、补全与提示，并调整单元格内编辑框的位置大小 */
  refresh() {
    if (!this.active) return;
    const text = this.text;
    this.refs = [];
    let toks = null;
    if (text[0] === '=') { try { toks = tokenize(text.slice(1), true); } catch { toks = null; } }
    this.paint(this.hl, text, toks); this.paint(this.barHl, text, toks);
    this.layout();
    if (!this.composing) { this.updatePopup(text, toks); this.updateHint(text, toks); }
    this.app.grid.invalidate();
  }

  paint(box, text, toks) {
    clear(box);
    if (!toks) { box.textContent = text; return; }
    const colorOf = new Map();
    let ci = 0;
    box.append('=');
    this.refs = [];
    for (const tk of toks) {
      const src = text.slice(tk.s + 1, tk.e + 1);
      if (tk.t === 'ref') {
        const key = refText(tk).replace(/\$/g, '').toUpperCase();
        if (!colorOf.has(key)) colorOf.set(key, REF_COLORS[ci++ % REF_COLORS.length]);
        const span = h('span', { text: src });
        span.style.color = colorOf.get(key);
        box.append(span);
        this.refs.push({ tok: tk, color: colorOf.get(key) });
      } else if (tk.t === 'str') box.append(h('span', { class: 'tk-str', text: src }));
      else if (tk.t === 'num') box.append(h('span', { class: 'tk-num', text: src }));
      else if (tk.t === 'name' && FUNCS.has(tk.v.toUpperCase())) box.append(h('span', { class: 'tk-fn', text: src }));
      else box.append(src);
    }
    box.append('\u200b');
  }

  /** 供网格绘制的引用高亮列表 */
  highlights() {
    if (!this.active || !this.refs.length) return EMPTY_LIST;
    const app = this.app, out = [];
    const editSheet = app.wb.sheetById(this.sheetId);
    for (const { tok, color } of this.refs) {
      const sh = tok.sheet !== undefined ? app.wb.sheetByName(tok.sheet) : editSheet;
      if (!sh) continue;
      const pick = this.pickSpan && tok.s + 1 === this.pickSpan[0];
      out.push({ sheetId: sh.id, r1: tok.r1, c1: tok.c1, r2: tok.r2, c2: tok.c2, color, pick });
    }
    return out;
  }

  layout() {
    const app = this.app, g = app.grid;
    if (app.sheet.id !== this.sheetId) { this.wrap.classList.add('offsheet'); return; }
    this.wrap.classList.remove('offsheet');
    const rc = g.cellRect(this.r, this.c);
    const st = app.wb.styles[app.sheet.styleAt(this.r, this.c)] || {};
    const z = app.zoom;
    const fontPx = Math.round(((st.fs || 11) * 4 / 3) * z * 10) / 10;
    const w = this.wrap.style;
    w.left = Math.round(rc.x) - 1 + 'px'; w.top = Math.round(rc.y) - 1 + 'px';
    w.fontSize = fontPx + 'px'; w.fontWeight = st.b ? '700' : '400'; w.fontStyle = st.i ? 'italic' : 'normal';
    const ctx = g.ctx;
    ctx.save(); ctx.font = g.fontOf(st, z);
    let tw = 0;
    const lines = this.ta.value.split('\n');
    for (const line of lines) tw = Math.max(tw, ctx.measureText(line).width);
    ctx.restore();
    const maxW = Math.max(rc.w + 1, g.vw - rc.x - 20);
    const width = clamp(Math.ceil(tw + 16), rc.w + 1, maxW);
    w.width = width + 'px';
    this.ta.style.height = '0px';
    const need = Math.max(rc.h + 1, this.ta.scrollHeight + 2);
    const height = Math.min(need, Math.max(rc.h + 1, g.vh - rc.y - 10));
    w.height = height + 'px'; this.ta.style.height = height + 'px';
  }

  /** 非编辑状态下把隐藏的输入框放到活动单元格处（IME 候选窗会出现在正确位置） */
  park() {
    if (this.active) return;
    const app = this.app, a = app.sel.active;
    const rc = app.grid.cellRect(a.r, a.c);
    const w = this.wrap.style;
    w.left = clamp(Math.round(rc.x), 0, Math.max(0, app.grid.vw - 20)) + 'px'; w.top = clamp(Math.round(rc.y), 0, Math.max(0, app.grid.vh - 20)) + 'px';
    w.width = Math.max(20, rc.w) + 'px'; w.height = Math.max(18, rc.h) + 'px'; this.ta.style.height = Math.max(18, rc.h) + 'px';
    if (!this.composing && this.ta.value !== '') this.ta.value = '';
    const txt = editText(app.sheet.get(...this.anchorOf(a)), app.wb.styles[app.sheet.styleAt(a.r, a.c)], app.loc);
    if (document.activeElement !== this.bar && this.bar.value !== txt) { this.bar.value = txt; this.barHl.textContent = txt; }
  }
  anchorOf(a) { const m = this.app.sheet.mergeAt(a.r, a.c); return m ? [m.r1, m.c1] : [a.r, a.c]; }

  // ---------------------------------------------------------------- 提交 / 取消
  /** 提交编辑；失败（语法错误、验证不通过）返回 false 并保持编辑状态 */
  commit(move) {
    if (!this.active) return true;
    const app = this.app;
    let text = this.text;
    if (text[0] === '=' && text.length > 1) {
      let err = null;
      try { parseFormula(text); } catch (e) { err = e; }
      if (err && (err.key === 'ferr.missingParen' || err.key === 'ferr.incomplete')) {
        // 自动补全缺失的右括号
        for (let k = 1; k <= 8 && err; k++) { try { parseFormula(text + ')'.repeat(k)); text += ')'.repeat(k); err = null; } catch (e2) { err = e2; } }
      }
      if (err) {
        app.toast(t('msg.formulaError', { msg: t(err.key || 'ferr.unexpected'), pos: (err.pos ?? 0) + 1 }), 'error');
        if (typeof err.pos === 'number') { const p = Math.min(text.length, err.pos + 1); this.el.focus(); this.el.setSelectionRange(p, Math.min(text.length, p + 1)); }
        return false;
      }
      // 函数名统一为大写
      text = normalizeCase(text);
    }
    const sh = app.wb.sheetById(this.sheetId);
    if (!sh) { this.cancel(); return true; }
    if (!app.commitCell(sh, this.r, this.c, text)) return false;
    this.finish();
    if (app.sheet.id !== this.sheetId) app.switchSheet(this.sheetId);
    if (move) app.moveAfterCommit(move);
    return true;
  }
  cancel() { if (!this.active) return; const back = this.app.sheet.id !== this.sheetId; this.finish(); if (back) this.app.switchSheet(this.sheetId); }
  finish() {
    this.active = false; this.refs = []; this.pickSpan = null; this.pickCell = null;
    this.wrap.classList.remove('editing', 'offsheet');
    this.ta.value = ''; clear(this.hl);
    this.closePopup(); this.closeHint();
    this.app.focusGrid();
    this.park();
    this.app.grid.invalidate();
    this.app.updateUi();
  }

  // ---------------------------------------------------------------- 点选引用
  /** 当前是否处于“期待引用”的位置（可用鼠标/方向键点选） */
  picking() {
    if (!this.active || this.text[0] !== '=') return false;
    if (this.pickSpan) return true;
    const el = this.el;
    if (el.selectionStart !== el.selectionEnd) return false;
    const before = this.text.slice(0, el.selectionStart).replace(/\s+$/, '');
    const after = this.text.slice(el.selectionStart);
    if (/^[\w.$"']/.test(after)) return false;
    return /[=+\-*/^&(,<>:;{]$/.test(before);
  }
  /** 在光标处插入（或替换上次点选的）引用 */
  pick(g) {
    const app = this.app;
    let s;
    const m = g.r1 === g.r2 && g.c1 === g.c2 ? null : g;
    const one = (r, c) => { const mm = app.sheet.mergeAt(r, c); return mm ? { r: mm.r1, c: mm.c1 } : { r, c }; };
    if (!m) { const p = one(g.r1, g.c1); s = refText({ k: 'cell', r1: p.r, c1: p.c, r2: p.r, c2: p.c, a: [false, false, false, false] }); }
    else if (g.r1 === 0 && g.r2 >= MAX_ROWS - 1) s = refText({ k: 'cols', c1: g.c1, c2: g.c2, a: [false, true, false, true] });
    else if (g.c1 === 0 && g.c2 >= MAX_COLS - 1) s = refText({ k: 'rows', r1: g.r1, r2: g.r2, a: [true, false, true, false] });
    else s = refText({ k: 'range', ...g, a: [false, false, false, false] });
    if (app.sheet.id !== this.sheetId) s = quoteSheet(app.sheet.name) + '!' + s;
    const el = this.el;
    const [a, b] = this.pickSpan || [el.selectionStart, el.selectionEnd];
    const text = this.text.slice(0, a) + s + this.text.slice(b);
    this.ta.value = text; this.bar.value = text;
    this.pickSpan = [a, a + s.length];
    el.setSelectionRange(a + s.length, a + s.length);
    this.pickCell = { r: g.r2 === g.r1 ? g.r1 : g.r2, c: g.c2 === g.c1 ? g.c1 : g.c2 };
    this.refresh();
  }
  pickDone() { this.el.focus(); }
  /** 方向键点选：从上次点选位置（或活动单元格）移动 */
  pickMove(dr, dc) {
    const app = this.app;
    const base = this.pickCell || (app.sheet.id === this.sheetId ? { r: this.r, c: this.c } : app.sel.active);
    const { rowAx, colAx } = app.grid.fullAxes();
    const r = dr ? rowAx.step(base.r, dr) : base.r, c = dc ? colAx.step(base.c, dc) : base.c;
    this.pick({ r1: r, c1: c, r2: r, c2: c });
    app.grid.scrollIntoView(r, c);
  }
  /** F4：在 A1 → $A$1 → A$1 → $A1 之间循环 */
  toggleAbs() {
    const el = this.el, pos = el.selectionStart, text = this.text;
    if (text[0] !== '=') return;
    let toks;
    try { toks = tokenize(text.slice(1), true); } catch { return; }
    const tk = toks.find((x) => x.t === 'ref' && pos >= x.s + 1 && pos <= x.e + 1);
    if (!tk) return;
    const state = (tk.a[0] ? 1 : 0) + (tk.a[1] ? 2 : 0);
    const next = { 0: 3, 3: 2, 2: 1, 1: 0 }[state];
    const c = !!(next & 1), r = !!(next & 2);
    tk.a = tk.k === 'cols' ? [c, true, c, true] : tk.k === 'rows' ? [true, r, true, r] : [c, r, c, r];
    const s = refText(tk);
    const out = text.slice(0, tk.s + 1) + s + text.slice(tk.e + 1);
    this.ta.value = out; this.bar.value = out;
    el.setSelectionRange(tk.s + 1 + s.length, tk.s + 1 + s.length);
    this.refresh();
  }

  // ---------------------------------------------------------------- 键盘
  /** 编辑状态下的按键处理；返回 true 表示已处理 */
  onKey(e) {
    if (e.isComposing || e.keyCode === 229 || this.composing) return true; // 输入法组合中：全部交给输入法
    const k = e.key;
    if (this.pop) {
      if (k === 'ArrowDown' || k === 'ArrowUp') { this.popIndex = (this.popIndex + (k === 'ArrowDown' ? 1 : -1) + this.popItems.length) % this.popItems.length; this.renderPopup(); e.preventDefault(); return true; }
      if (k === 'Tab' || (k === 'Enter' && !e.altKey)) { this.acceptPopup(); e.preventDefault(); return true; }
      if (k === 'Escape') { this.closePopup(); e.preventDefault(); return true; }
    }
    if (k === 'Enter') {
      e.preventDefault();
      if (e.altKey) { this.insertText('\n'); return true; }
      if (e.ctrlKey || e.metaKey) { this.commit(null); return true; }
      this.commit(e.shiftKey ? 'up' : 'down'); return true;
    }
    if (k === 'Tab') { e.preventDefault(); this.commit(e.shiftKey ? 'left' : 'right'); return true; }
    if (k === 'Escape') { e.preventDefault(); this.cancel(); return true; }
    if (k === 'F4') { e.preventDefault(); this.toggleAbs(); return true; }
    if (k === 'F2') { e.preventDefault(); this.mode = this.mode === 'enter' ? 'edit' : 'enter'; return true; }
    if (k.startsWith('Arrow') && !e.ctrlKey && !e.metaKey && !e.altKey && this.mode === 'enter') {
      const d = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[k];
      if (this.picking()) { e.preventDefault(); this.pickMove(d[0], d[1]); return true; }
      if (this.text[0] !== '=') { e.preventDefault(); this.commit({ ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[k]); return true; }
    }
    return true; // 其余按键保留浏览器默认行为（输入、光标移动、撤销等）
  }
  insertText(s) {
    const el = this.el, a = el.selectionStart, b = el.selectionEnd;
    const text = this.text.slice(0, a) + s + this.text.slice(b);
    this.ta.value = text; this.bar.value = text;
    el.setSelectionRange(a + s.length, a + s.length);
    this.pickSpan = null;
    this.refresh();
  }

  // ---------------------------------------------------------------- 自动补全与参数提示
  updatePopup(text, toks) {
    const el = this.el, pos = el.selectionStart;
    if (!toks || pos !== el.selectionEnd) return this.closePopup();
    const m = /([A-Za-z_][A-Za-z0-9_.]*)$/.exec(text.slice(0, pos));
    if (!m || /^[A-Za-z0-9_.(]/.test(text.slice(pos))) return this.closePopup();
    const before = text.slice(0, pos - m[1].length);
    if (/["']$/.test(before) || (before.split('"').length % 2 === 0)) return this.closePopup(); // 在字符串内
    const pre = m[1].toUpperCase();
    const items = [];
    for (const name of FUNCS.keys()) if (name.startsWith(pre)) items.push({ name, fn: true });
    for (const nm of this.app.wb.names.values()) if (nm.name.toUpperCase().startsWith(pre)) items.push({ name: nm.name, fn: false });
    items.sort((a, b) => a.name.length - b.name.length || (a.name < b.name ? -1 : 1));
    if (!items.length || (items.length === 1 && items[0].name === pre && !items[0].fn)) return this.closePopup();
    this.popItems = items.slice(0, 10); this.popIndex = 0; this.popPrefix = m[1].length;
    this.renderPopup();
    return undefined;
  }
  renderPopup() {
    if (!this.pop) { this.pop = h('div', { class: 'ac-pop', role: 'listbox', id: 'ac-pop' }); document.getElementById('layer').append(this.pop); }
    clear(this.pop);
    this.popItems.forEach((it, i) => {
      const row = h('div', { class: 'ac-item' + (i === this.popIndex ? ' on' : ''), role: 'option', 'aria-selected': i === this.popIndex ? 'true' : 'false' },
        h('span', { class: 'ac-name', text: it.name }), h('span', { class: 'ac-desc', text: it.fn ? t('fn.' + it.name) : t('ac.namedRange') }));
      row.addEventListener('mousedown', (e) => { e.preventDefault(); this.popIndex = i; this.acceptPopup(); });
      this.pop.append(row);
    });
    this.place(this.pop);
  }
  acceptPopup() {
    const it = this.popItems[this.popIndex];
    if (!it) return;
    const el = this.el, pos = el.selectionStart;
    const ins = it.fn ? it.name + '(' : it.name;
    const text = this.text.slice(0, pos - this.popPrefix) + ins + this.text.slice(pos);
    this.ta.value = text; this.bar.value = text;
    const p = pos - this.popPrefix + ins.length;
    el.setSelectionRange(p, p);
    this.closePopup();
    this.refresh();
  }
  closePopup() { if (this.pop) { this.pop.remove(); this.pop = null; } }

  updateHint(text, toks) {
    if (!toks || this.pop) return this.closeHint();
    const pos = this.el.selectionStart - 1; // 相对于去掉 = 后的偏移
    const stack = [];
    for (let i = 0; i < toks.length; i++) {
      const tk = toks[i];
      if (tk.s >= pos) break;
      if (tk.t === 'lp') { const prev = toks[i - 1]; stack.push({ name: prev && prev.t === 'name' ? prev.v.toUpperCase() : null, arg: 0 }); }
      else if (tk.t === 'rp') stack.pop();
      else if (tk.t === 'comma' && stack.length) stack[stack.length - 1].arg++;
    }
    let top = null;
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i].name && FUNCS.has(stack[i].name)) { top = stack[i]; break; }
    if (!top) return this.closeHint();
    const d = FUNCS.get(top.name);
    if (!this.hint) { this.hint = h('div', { class: 'fn-hint', role: 'status' }); document.getElementById('layer').append(this.hint); }
    clear(this.hint);
    const args = (d.sig || '').split(',').map((s) => s.trim()).filter(Boolean);
    const sigEl = h('div', { class: 'fn-sig' }, top.name + '(');
    args.forEach((a, i) => {
      const cur = i === top.arg || (i === args.length - 1 && top.arg >= args.length && /…/.test(a));
      sigEl.append(h(cur ? 'b' : 'span', { text: a }), i < args.length - 1 ? ', ' : '');
    });
    sigEl.append(')');
    this.hint.append(sigEl, h('div', { class: 'fn-desc', text: t('fn.' + top.name) }));
    this.place(this.hint);
    return undefined;
  }
  closeHint() { if (this.hint) { this.hint.remove(); this.hint = null; } }
  place(pop) {
    const src = this.source === 'bar' ? this.bar.parentElement : this.wrap;
    const r = src.getBoundingClientRect();
    pop.style.left = clamp(r.left, 4, Math.max(4, window.innerWidth - 330)) + 'px';
    const below = r.bottom + 4;
    pop.style.top = (below + 220 > window.innerHeight && r.top > 240 ? r.top - pop.offsetHeight - 4 : below) + 'px';
  }
}

const EMPTY_LIST = Object.freeze([]);

/** 把公式里的函数名、TRUE/FALSE 规范为大写（字符串字面量与工作表名不动） */
export function normalizeCase(text) {
  let toks;
  try { toks = tokenize(text.slice(1), true); } catch { return text; }
  let out = '=', last = 0;
  const body = text.slice(1);
  toks.forEach((tk, i) => {
    out += body.slice(last, tk.s);
    let s = body.slice(tk.s, tk.e);
    if (tk.t === 'name') { const nx = toks.slice(i + 1).find((x) => x.t !== 'ws'); if ((nx && nx.t === 'lp' && FUNCS.has(tk.v.toUpperCase())) || /^(true|false)$/i.test(tk.v)) s = s.toUpperCase(); }
    else if (tk.t === 'ref') s = refText(tk);
    out += s; last = tk.e;
  });
  return out + body.slice(last);
}

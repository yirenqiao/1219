// 网格视图：Canvas 虚拟化渲染（只画可见单元格）、冻结窗格、命中测试、鼠标/触摸交互。
// 原生滚动容器叠在画布之上提供滚动条与触摸惯性滚动；内容尺寸超过浏览器上限时按比例映射滚动位置。
import { Axis } from '../core/layout.js';
import { DEFAULT_COL_W, DEFAULT_ROW_H, slotVal, slotFormula } from '../core/model.js';
import { MAX_ROWS, MAX_COLS, colName } from '../core/refs.js';
import { formatValue, generalText, resolveFormat } from '../core/numfmt.js';
import { isErr } from '../core/values.js';
import { cfEval, cfStats, validationAt } from '../core/datatools.js';
import { clamp } from './dom.js';

const HDR_H = 24;
const SCROLL_LIMIT = 12000000; // 滚动容器内容尺寸上限（像素），超过则缩放映射
const FONT = '-apple-system, "Segoe UI", "Hiragino Sans", "Noto Sans CJK SC", "Microsoft YaHei", "Yu Gothic", "Noto Sans", sans-serif';
const PAD = 4;

export class GridView {
  constructor(app, root) {
    this.app = app;
    this.root = root;
    this.canvas = root.querySelector('#grid-canvas');
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    this.scroller = root.querySelector('#grid-scroll');
    this.spacer = root.querySelector('#grid-spacer');
    this.overlay = root.querySelector('#grid-overlay');
    this.sx = 0; this.sy = 0; this.vw = 0; this.vh = 0; this.hw = 46;
    this.viewRows = 200; this.viewCols = 52;
    this.raf = 0; this.frames = 0;
    this.colors = {};
    this.cfCache = new Map(); this.cfVersion = -1;
    this.drag = null;
    this.readColors();
    this.makeHandles();
    this.scroller.addEventListener('scroll', () => this.onScroll(), { passive: true });
    new ResizeObserver(() => this.resize()).observe(root);
    this.bindPointer();
  }

  readColors() {
    const cs = getComputedStyle(document.documentElement);
    const v = (n) => cs.getPropertyValue(n).trim();
    this.colors = { bg: v('--cell-bg'), fg: v('--cell-fg'), line: v('--grid-line'), hdr: v('--hdr-bg'), hdrFg: v('--hdr-fg'), hdrSel: v('--hdr-sel'), hdrLine: v('--hdr-line'), accent: v('--accent'), selFill: v('--sel-fill'), frozen: v('--frozen-line'), err: v('--err-fg') };
    this.invalidate();
  }

  // ---------------------------------------------------------------- 布局
  /** 当前表的行/列轴（按布局版本缓存） */
  axes() {
    const sh = this.app.sheet;
    const ext = sh.extent();
    const sel = this.app.sel;
    // 可滚动范围 = 已用范围 + 缓冲，并随选区/滚动位置增长（与 Excel 的滚动条行为一致）
    const needR = Math.min(MAX_ROWS, Math.max(ext.rows + 100, sel.active.r + 60, 200));
    const needC = Math.min(MAX_COLS, Math.max(ext.cols + 20, sel.active.c + 20, 52));
    if (needR > this.viewRows) this.viewRows = Math.min(MAX_ROWS, needR + 200);
    if (needC > this.viewCols) this.viewCols = Math.min(MAX_COLS, needC + 26);
    const key = sh.id + ':' + sh.layoutV + ':' + this.viewRows + ':' + this.viewCols;
    if (this.axKey !== key) {
      this.axKey = key;
      this.rowAx = new Axis(this.viewRows, DEFAULT_ROW_H, sh.rowH, [sh.hidR, sh.filtR]);
      this.colAx = new Axis(this.viewCols, DEFAULT_COL_W, sh.colW, [sh.hidC]);
      this.updateSpacer();
    }
    // 行号列宽度随可见的最大行号变化。放在这里而不是 draw() 里，保证命中测试/定位在下一帧绘制之前也使用最新布局
    const lastRow = this.rowAx.at(this.sy + (this.vh - this.hh) / this.z);
    const hw = Math.round(Math.max(40, String(lastRow + 1).length * 8 + 14) * this.z);
    if (hw !== this.hw) { this.hw = hw; this.updateSpacer(); }
    return this;
  }
  /** 完整范围的轴（键盘导航、全选时不受可视范围限制） */
  fullAxes() {
    const sh = this.app.sheet;
    return { rowAx: new Axis(MAX_ROWS, DEFAULT_ROW_H, sh.rowH, [sh.hidR, sh.filtR]), colAx: new Axis(MAX_COLS, DEFAULT_COL_W, sh.colW, [sh.hidC]) };
  }
  resetView() { this.viewRows = 200; this.viewCols = 52; this.axKey = null; this.sx = 0; this.sy = 0; this.scroller.scrollTop = 0; this.scroller.scrollLeft = 0; this.invalidate(); }
  get z() { return this.app.zoom; }
  get hh() { return Math.round(HDR_H * this.z); }

  updateSpacer() {
    const z = this.z;
    const tw = this.colAx.total * z + this.hw, th = this.rowAx.total * z + this.hh;
    this.fx = tw > SCROLL_LIMIT ? (tw - this.vw) / (SCROLL_LIMIT - this.vw) : 1;
    this.fy = th > SCROLL_LIMIT ? (th - this.vh) / (SCROLL_LIMIT - this.vh) : 1;
    // 多留一屏的余量，使最后一行/列可以滚到视口中部
    this.spacer.style.width = Math.min(tw + this.vw * 0.3, SCROLL_LIMIT) + 'px';
    this.spacer.style.height = Math.min(th + this.vh * 0.3, SCROLL_LIMIT) + 'px';
  }
  resize() {
    const r = this.root.getBoundingClientRect();
    this.vw = Math.max(50, Math.floor(r.width)); this.vh = Math.max(50, Math.floor(r.height));
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.floor(this.vw * dpr); this.canvas.height = Math.floor(this.vh * dpr);
    this.canvas.style.width = this.vw + 'px'; this.canvas.style.height = this.vh + 'px';
    this.axKey = null;
    this.invalidate();
  }
  onScroll() {
    const z = this.z;
    this.sx = this.scroller.scrollLeft * this.fx / z;
    this.sy = this.scroller.scrollTop * this.fy / z;
    // 滚到边缘附近时扩展可滚动范围
    const sc = this.scroller;
    if (sc.scrollTop + sc.clientHeight > sc.scrollHeight - 80 && this.viewRows < MAX_ROWS) { this.viewRows = Math.min(MAX_ROWS, this.viewRows + 300); }
    if (sc.scrollLeft + sc.clientWidth > sc.scrollWidth - 80 && this.viewCols < MAX_COLS) { this.viewCols = Math.min(MAX_COLS, this.viewCols + 30); }
    this.invalidate();
    this.app.onViewScroll();
  }
  setScroll(sx, sy) {
    const z = this.z;
    this.sx = Math.max(0, sx); this.sy = Math.max(0, sy);
    this.scroller.scrollLeft = this.sx * z / this.fx; this.scroller.scrollTop = this.sy * z / this.fy;
  }
  frozen() {
    const fz = this.app.sheet.freeze || { r: 0, c: 0 };
    return { r: fz.r, c: fz.c, w: this.colAx.pos(fz.c), h: this.rowAx.pos(fz.r) };
  }
  /** 单元格在视口中的矩形（CSS 像素；考虑冻结与合并） */
  cellRect(r, c, merge = true) {
    this.axes();
    const z = this.z, f = this.frozen();
    let r2 = r, c2 = c;
    if (merge) { const m = this.app.sheet.mergeAt(r, c); if (m) { r = m.r1; c = m.c1; r2 = m.r2; c2 = m.c2; } }
    const x = this.hw + (this.colAx.pos(c) - (c < f.c ? 0 : this.sx)) * z;
    const y = this.hh + (this.rowAx.pos(r) - (r < f.r ? 0 : this.sy)) * z;
    return { x, y, w: (this.colAx.pos(c2 + 1) - this.colAx.pos(c)) * z, h: (this.rowAx.pos(r2 + 1) - this.rowAx.pos(r)) * z };
  }
  rangeRect(g) {
    const a = this.cellRect(g.r1, g.c1, false);
    const z = this.z, f = this.frozen();
    const x2 = this.hw + (this.colAx.pos(Math.min(g.c2 + 1, this.viewCols)) - (g.c2 < f.c ? 0 : this.sx)) * z;
    const y2 = this.hh + (this.rowAx.pos(Math.min(g.r2 + 1, this.viewRows)) - (g.r2 < f.r ? 0 : this.sy)) * z;
    return { x: a.x, y: a.y, w: x2 - a.x, h: y2 - a.y };
  }
  /** 让单元格进入可视区域 */
  scrollIntoView(r, c) {
    this.axes();
    const z = this.z, f = this.frozen();
    let sx = this.sx, sy = this.sy;
    const availW = (this.vw - this.hw) / z - f.w, availH = (this.vh - this.hh) / z - f.h;
    if (c >= f.c) {
      const a = this.colAx.pos(c) - f.w, b = this.colAx.pos(c + 1) - f.w;
      if (a < sx) sx = a; else if (b > sx + availW - 14 / z) sx = Math.min(a, b - availW + 14 / z);
    }
    if (r >= f.r) {
      const a = this.rowAx.pos(r) - f.h, b = this.rowAx.pos(r + 1) - f.h;
      if (a < sy) sy = a; else if (b > sy + availH - 14 / z) sy = Math.min(a, b - availH + 14 / z);
    }
    if (sx !== this.sx || sy !== this.sy) this.setScroll(sx, sy);
    this.invalidate();
  }
  /** 一屏可见的行数（PageUp/PageDown 用） */
  pageRows() { return Math.max(1, Math.floor((this.vh - this.hh) / this.z / DEFAULT_ROW_H) - 1); }

  /** 命中测试：视口坐标 → {area, r, c, colEdge?, rowEdge?, fill?} */
  hit(x, y) {
    this.axes();
    const z = this.z, f = this.frozen();
    const ux = (x - this.hw) / z, uy = (y - this.hh) / z;
    const c = x < this.hw ? -1 : this.colAx.at(ux < f.w ? ux : ux + this.sx);
    const r = y < this.hh ? -1 : this.rowAx.at(uy < f.h ? uy : uy + this.sy);
    const res = { area: r < 0 && c < 0 ? 'corner' : r < 0 ? 'colhdr' : c < 0 ? 'rowhdr' : 'cell', r: Math.max(0, r), c: Math.max(0, c) };
    if (res.area === 'colhdr') {
      const cr = this.cellRect(0, res.c, false);
      if (x > cr.x + cr.w - 5) res.colEdge = res.c;
      else if (x < cr.x + 5 && res.c > 0) res.colEdge = this.colAx.step(res.c, -1) === res.c ? undefined : this.prevVisibleOrHidden(this.colAx, res.c);
    } else if (res.area === 'rowhdr') {
      const cr = this.cellRect(res.r, 0, false);
      if (y > cr.y + cr.h - 4) res.rowEdge = res.r;
      else if (y < cr.y + 4 && res.r > 0) res.rowEdge = this.prevVisibleOrHidden(this.rowAx, res.r);
    } else if (res.area === 'cell') {
      const fh = this.fillHandleRect();
      if (fh && Math.abs(x - fh.x) <= 6 && Math.abs(y - fh.y) <= 6) res.fill = true;
    }
    return res;
  }
  prevVisibleOrHidden(ax, i) { return i - 1; }
  fillHandleRect() {
    const sel = this.app.sel;
    if (sel.ranges.length !== 1 || this.app.readOnly) return null;
    const g = sel.ranges[0];
    if (g.r2 >= this.viewRows - 1 || g.c2 >= this.viewCols - 1) return null;
    const rc = this.rangeRect(g);
    return { x: rc.x + rc.w, y: rc.y + rc.h };
  }

  // ---------------------------------------------------------------- 绘制
  invalidate() { if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.draw(); }); }

  styleOf(sid) { return this.app.wb.styles[sid] || EMPTY; }
  fontOf(st, z) { return `${st.i ? 'italic ' : ''}${st.b ? 'bold ' : ''}${Math.round(((st.fs || 11) * 4 / 3) * z * 10) / 10}px ${FONT}`; }

  cfFor(sh) {
    // 条件格式统计量按“值版本”缓存
    if (this.cfVersion !== this.app.valueVersion || this.cfSheet !== sh) { this.cfCache.clear(); this.cfVersion = this.app.valueVersion; this.cfSheet = sh; }
    return sh.cf;
  }
  cfApply(sh, r, c, v) {
    let out = null;
    for (const rule of sh.cf) {
      let hit = false;
      for (const g of rule.ranges) if (r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2) { hit = true; break; }
      if (!hit) continue;
      let st = this.cfCache.get(rule);
      if (!st) { st = cfStats(sh, rule); this.cfCache.set(rule, st); }
      const res = cfEval(rule, v, st);
      if (res) { out = out || {}; if (res.style) Object.assign(out, res.style); if (res.bg) out.bg = res.bg; if (res.bar !== undefined) { out.bar = res.bar; out.barColor = res.color; } }
    }
    return out;
  }

  draw() {
    const app = this.app, sh = app.sheet;
    if (!sh || !this.vw) return;
    this.frames++;
    this.axes();
    const ctx = this.ctx, z = this.z, dpr = window.devicePixelRatio || 1, C = this.colors;
    const hh = this.hh, f = this.frozen();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = C.bg; ctx.fillRect(0, 0, this.vw, this.vh);
    this.cfFor(sh);
    const fW = f.w * z, fH = f.h * z;
    const panes = [];
    const colRange = (frozenPane) => {
      if (frozenPane) return f.c ? [0, f.c - 1, 0] : null;
      const c1 = Math.max(f.c, this.colAx.at(this.sx + f.w));
      const c2 = this.colAx.at(this.sx + (this.vw - this.hw) / z);
      return [c1, Math.min(c2, this.viewCols - 1), this.sx];
    };
    const rowRange = (frozenPane) => {
      if (frozenPane) return f.r ? [0, f.r - 1, 0] : null;
      const r1 = Math.max(f.r, this.rowAx.at(this.sy + f.h));
      const r2 = this.rowAx.at(this.sy + (this.vh - hh) / z);
      return [r1, Math.min(r2, this.viewRows - 1), this.sy];
    };
    for (const fr of [false, true]) for (const fc of [false, true]) {
      const rr = rowRange(fr), cr = colRange(fc);
      if (!rr || !cr) continue;
      panes.push({ r1: rr[0], r2: rr[1], oy: rr[2], c1: cr[0], c2: cr[1], ox: cr[2], clipX: fc ? this.hw : this.hw + fW, clipY: fr ? hh : hh + fH, clipW: fc ? fW : this.vw - this.hw - fW, clipH: fr ? fH : this.vh - hh - fH });
    }
    this.panes = panes;
    for (const p of panes) this.drawPane(p);
    this.drawOverlays(panes);
    this.drawHeaders(panes, f);
    // 冻结分隔线
    ctx.strokeStyle = C.frozen; ctx.lineWidth = 1.5;
    if (f.c) { ctx.beginPath(); ctx.moveTo(this.hw + fW, 0); ctx.lineTo(this.hw + fW, this.vh); ctx.stroke(); }
    if (f.r) { ctx.beginPath(); ctx.moveTo(0, hh + fH); ctx.lineTo(this.vw, hh + fH); ctx.stroke(); }
    app.onAfterDraw();
  }

  drawPane(p) {
    const ctx = this.ctx, z = this.z, C = this.colors, app = this.app, sh = app.sheet, wb = app.wb;
    const X = (c) => Math.round(this.hw + (this.colAx.pos(c) - p.ox) * z), Y = (r) => Math.round(this.hh + (this.rowAx.pos(r) - p.oy) * z);
    ctx.save();
    ctx.beginPath(); ctx.rect(p.clipX, p.clipY, p.clipW, p.clipH); ctx.clip();
    const xs = [], ys = [];
    for (let c = p.c1; c <= p.c2 + 1; c++) xs.push(X(c));
    for (let r = p.r1; r <= p.r2 + 1; r++) ys.push(Y(r));
    // 网格线
    if (app.showGrid) {
      ctx.strokeStyle = C.line; ctx.lineWidth = 1; ctx.beginPath();
      for (const x of xs) { ctx.moveTo(x - 0.5, p.clipY); ctx.lineTo(x - 0.5, p.clipY + p.clipH); }
      for (const y of ys) { ctx.moveTo(p.clipX, y - 0.5); ctx.lineTo(p.clipX + p.clipW, y - 0.5); }
      ctx.stroke();
    }
    const hasRC = sh.rowS.size || sh.colS.size, hasCf = sh.cf.length > 0, hasMerge = sh.merges.length > 0, hasSpill = sh.spill.size > 0;
    const loc = app.loc, texts = [], borders = [];
    ctx.textBaseline = 'middle';
    for (let i = 0; i < ys.length - 1; i++) {
      const r = p.r1 + i, y = ys[i], hgt = ys[i + 1] - y;
      if (hgt <= 0) continue;
      const row = sh.rows[r];
      if (!row && !hasRC && !hasSpill && !hasCf) continue;
      const rowSid = hasRC ? sh.rowS.get(r) : 0;
      for (let j = 0; j < xs.length - 1; j++) {
        const c = p.c1 + j, x = xs[j], w = xs[j + 1] - x;
        if (w <= 0) continue;
        const slot = row ? row[c] : undefined;
        let sid = 0, v = null;
        if (slot !== undefined && slot !== null) {
          if (typeof slot === 'object') { sid = slot.s || 0; v = slot.f !== undefined ? (app.showFormulas ? slot.f : slot.c ?? null) : slot.v ?? null; } else v = slot;
        }
        if (!sid && hasRC) sid = rowSid || sh.colS.get(c) || 0;
        if (v === null && hasSpill && !(slot && slot.f !== undefined)) { const e = sh.spill.get(r * 16384 + c); if (e) v = e.v; }
        if (v === null && !sid && !hasCf && !(slot && slot.n)) continue;
        if (hasMerge && sh.mergeAt(r, c)) continue; // 合并区域稍后统一绘制
        this.drawCell(ctx, sh, wb, r, c, x, y, w, hgt, slot, sid, v, loc, texts, borders, p, xs, j);
      }
    }
    // 合并单元格
    if (hasMerge) {
      for (const m of sh.merges) {
        if (m.r2 < p.r1 || m.r1 > p.r2 || m.c2 < p.c1 || m.c1 > p.c2) continue;
        const x = X(m.c1), y = Y(m.r1), w = X(m.c2 + 1) - x, hgt = Y(m.r2 + 1) - y;
        const slot = sh.get(m.r1, m.c1);
        const sid = sh.styleAt(m.r1, m.c1);
        ctx.fillStyle = C.bg; ctx.fillRect(x, y, w - 1, hgt - 1);
        this.drawCell(ctx, sh, wb, m.r1, m.c1, x, y, w, hgt, slot, sid, app.showFormulas && slotFormula(slot) !== undefined ? slotFormula(slot) : slotVal(slot), loc, texts, borders, p, null, 0);
      }
    }
    for (const t of texts) this.drawText(ctx, t);
    // 边框
    if (borders.length) {
      for (const b of borders) {
        const [x, y, w, hgt, bd] = b;
        const line = (spec, x1, y1, x2, y2) => {
          const [style, color] = spec.split(' ');
          ctx.strokeStyle = color || C.fg; ctx.lineWidth = style === 'medium' ? 2 : style === 'thick' ? 3 : 1;
          ctx.setLineDash(style === 'dashed' ? [4, 2] : style === 'dotted' ? [1, 2] : []);
          ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
        };
        if (bd.t) line(bd.t, x - 1, y - 0.5, x + w, y - 0.5);
        if (bd.b) line(bd.b, x - 1, y + hgt - 0.5, x + w, y + hgt - 0.5);
        if (bd.l) line(bd.l, x - 0.5, y - 1, x - 0.5, y + hgt);
        if (bd.r) line(bd.r, x + w - 0.5, y - 1, x + w - 0.5, y + hgt);
      }
      ctx.setLineDash([]);
    }
    ctx.restore();
  }

  drawCell(ctx, sh, wb, r, c, x, y, w, hgt, slot, sid, v, loc, texts, borders, p, xs, j) {
    const C = this.colors, z = this.z;
    let st = sid ? this.styleOf(sid) : EMPTY;
    const cf = sh.cf.length ? this.cfApply(sh, r, c, v) : null;
    if (cf) st = { ...st, ...cf };
    if (st.bg) { ctx.fillStyle = st.bg; ctx.fillRect(x, y, w - (st.bd ? 0 : 0), hgt); }
    if (cf && cf.bar !== undefined) { ctx.fillStyle = cf.barColor || C.accent; ctx.globalAlpha = 0.55; ctx.fillRect(x + 1, y + 2, Math.max(0, (w - 3) * cf.bar), hgt - 5); ctx.globalAlpha = 1; }
    if (st.bd) borders.push([x, y, w, hgt, st.bd]);
    if (slot && slot.n) { ctx.fillStyle = '#e2552d'; ctx.beginPath(); ctx.moveTo(x + w - 8 * z, y); ctx.lineTo(x + w - 1, y); ctx.lineTo(x + w - 1, y + 7 * z); ctx.fill(); }
    if (v === null || v === '') return;
    let text, color = st.fc, align = st.al;
    // 有填充色而未指定文字颜色时，按背景亮度选黑/白字，保证深色主题下也清晰可读
    if (st.bg && !color) color = contrastOn(st.bg);
    if (typeof v === 'number') {
      const fmt = resolveFormat(st.nf, loc);
      const fv = formatValue(v, st.nf, loc);
      text = fv.text; if (fv.color && !st.fc) color = fv.color;
      if (!align) align = 'right';
      texts.push({ text, x, y, w, h: hgt, st, color, align, num: v, general: fmt === 'General', wrap: false });
      return;
    }
    if (typeof v === 'string') { text = st.nf && st.nf !== 'General' ? formatValue(v, st.nf, loc).text : v; if (!align) align = 'left'; }
    else if (typeof v === 'boolean') { text = v ? 'TRUE' : 'FALSE'; if (!align) align = 'center'; }
    else if (isErr(v)) { text = v.e; if (!align) align = 'center'; if (!color) color = C.err; }
    else return;
    const t = { text, x, y, w, h: hgt, st, color, align, wrap: !!st.wr || text.indexOf('\n') >= 0 };
    // 左对齐长文本向右侧空单元格溢出。先按每字一个全角宽度粗略排除，汉字、假名和大字号才不会被低估
    if (xs && !t.wrap && align === 'left' && typeof v === 'string' && text.length * (st.fs || 11) * 4 / 3 * z + PAD * 2 * z > w) {
      ctx.font = this.fontOf(st, z);
      const tw = ctx.measureText(text).width + PAD * 2 * z;
      let k = j + 1, ext = w;
      const row = sh.rows[r];
      while (ext < tw && k < xs.length - 1) {
        const c2 = p.c1 + k, s2 = row ? row[c2] : undefined;
        if ((s2 !== undefined && s2 !== null && slotVal(s2) !== null) || (sh.spill.size && sh.spill.has(r * 16384 + c2)) || (sh.merges.length && sh.mergeAt(r, c2))) break;
        ext = xs[k + 1] - x; k++;
      }
      if (ext > w) { t.over = ext; t.bg = st.bg || C.bg; }
    }
    texts.push(t);
  }

  drawText(ctx, t) {
    const z = this.z, C = this.colors, st = t.st;
    ctx.font = this.fontOf(st, z);
    const pad = PAD * z;
    let text = t.text;
    let w = t.w;
    if (t.over) { ctx.fillStyle = t.bg; ctx.fillRect(t.x + t.w - 1, t.y, t.over - t.w, t.h - 1); w = t.over; }
    let tw;
    if (t.num !== undefined) {
      tw = ctx.measureText(text).width;
      if (tw > w - 2) {
        // 数字放不下：常规格式逐步降低精度，否则显示 ####
        let ok = false;
        if (t.general) { for (let pr = 12; pr >= 1; pr--) { const s = generalText(Number(t.num.toPrecision(pr))); if (ctx.measureText(s).width <= w - 2) { text = s; ok = true; break; } } }
        if (!ok) text = '#'.repeat(Math.max(1, Math.floor((w - 2) / Math.max(1, ctx.measureText('#').width))));
        tw = ctx.measureText(text).width;
      }
    }
    ctx.save();
    ctx.beginPath(); ctx.rect(t.x, t.y, w - 1, t.h - 1); ctx.clip();
    ctx.fillStyle = t.color || C.fg;
    const lh = Math.round((st.fs || 11) * 4 / 3 * z * 1.25);
    let lines = [text];
    if (t.wrap) lines = this.wrapLines(ctx, text, w - pad * 2);
    const total = lines.length * lh;
    let y0 = st.va === 'top' ? t.y + 2 + lh / 2 : st.va === 'middle' ? t.y + t.h / 2 - total / 2 + lh / 2 : t.y + t.h - 2 - total + lh / 2;
    if (total > t.h) y0 = t.y + lh / 2 + 1;
    for (const line of lines) {
      const lw = lines.length === 1 && tw !== undefined ? tw : ctx.measureText(line).width;
      const x = t.align === 'right' ? t.x + w - pad - lw : t.align === 'center' ? t.x + (w - lw) / 2 : t.x + pad;
      ctx.fillText(line, x, y0);
      if (st.u || st.st) {
        ctx.strokeStyle = t.color || C.fg; ctx.lineWidth = Math.max(1, z);
        const yy = st.u ? y0 + lh * 0.38 : y0;
        ctx.beginPath(); ctx.moveTo(x, yy); ctx.lineTo(x + lw, yy); ctx.stroke();
        if (st.u && st.st) { ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x + lw, y0); ctx.stroke(); }
      }
      y0 += lh;
    }
    ctx.restore();
  }

  /** 按宽度折行（CJK 逐字、西文按词） */
  wrapLines(ctx, text, maxW) {
    const out = [];
    for (const para of text.split('\n')) {
      if (para === '' || ctx.measureText(para).width <= maxW) { out.push(para); continue; }
      const parts = para.match(/[\u3000-\u9fff\uff00-\uffef]|[^\s\u3000-\u9fff\uff00-\uffef]+\s*|\s+/g) || [para];
      let line = '';
      for (const part of parts) {
        if (line && ctx.measureText(line + part).width > maxW) { out.push(line); line = ''; }
        if (ctx.measureText(part).width > maxW) { for (const ch of Array.from(part)) { if (line && ctx.measureText(line + ch).width > maxW) { out.push(line); line = ''; } line += ch; } } else line += part;
      }
      if (line) out.push(line);
      if (out.length > 200) break;
    }
    return out;
  }

  /** 把区域裁剪到各窗格后回调（用于画选区等覆盖层） */
  forRange(g, panes, cb) {
    const z = this.z;
    for (const p of panes) {
      const r1 = Math.max(g.r1, p.r1), r2 = Math.min(g.r2, p.r2), c1 = Math.max(g.c1, p.c1), c2 = Math.min(g.c2, p.c2);
      if (r1 > r2 || c1 > c2) continue;
      const x = Math.round(this.hw + (this.colAx.pos(c1) - p.ox) * z), y = Math.round(this.hh + (this.rowAx.pos(r1) - p.oy) * z);
      const x2 = Math.round(this.hw + (this.colAx.pos(c2 + 1) - p.ox) * z), y2 = Math.round(this.hh + (this.rowAx.pos(r2 + 1) - p.oy) * z);
      cb(x, y, x2 - x, y2 - y, { t: r1 === g.r1, b: r2 === g.r2, l: c1 === g.c1, r: c2 === g.c2 }, p);
    }
  }
  strokeRange(g, panes, color, width, dash) {
    const ctx = this.ctx;
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash || []);
    this.forRange(g, panes, (x, y, w, h, e, p) => {
      ctx.save(); ctx.beginPath(); ctx.rect(p.clipX - 2, p.clipY - 2, p.clipW + 4, p.clipH + 4); ctx.clip();
      ctx.beginPath();
      const o = width / 2 - 1;
      if (e.t) { ctx.moveTo(x - 1, y + o); ctx.lineTo(x + w, y + o); }
      if (e.b) { ctx.moveTo(x - 1, y + h - 1 - o); ctx.lineTo(x + w, y + h - 1 - o); }
      if (e.l) { ctx.moveTo(x + o, y - 1); ctx.lineTo(x + o, y + h); }
      if (e.r) { ctx.moveTo(x + w - 1 - o, y - 1); ctx.lineTo(x + w - 1 - o, y + h); }
      ctx.stroke(); ctx.restore();
    });
    ctx.setLineDash([]);
  }

  drawOverlays(panes) {
    const ctx = this.ctx, app = this.app, sh = app.sheet, C = this.colors, sel = app.sel;
    const fill = (g, color) => { ctx.fillStyle = color; this.forRange(g, panes, (x, y, w, h, e, p) => { ctx.save(); ctx.beginPath(); ctx.rect(p.clipX, p.clipY, p.clipW, p.clipH); ctx.clip(); ctx.fillRect(x, y, w, h); ctx.restore(); }); };
    // 筛选按钮、验证下拉箭头
    if (sh.filter) {
      const g = sh.filter.range;
      for (let c = g.c1; c <= g.c2; c++) this.forRange({ r1: g.r1, r2: g.r1, c1: c, c2: c }, panes, (x, y, w, h) => {
        const s = Math.min(16 * this.z, h - 4), bx = x + w - s - 3, by = y + h - s - 3;
        const active = sh.filter.cols && sh.filter.cols[c];
        ctx.fillStyle = active ? C.accent : C.hdr; ctx.strokeStyle = C.hdrLine; ctx.lineWidth = 1;
        ctx.fillRect(bx, by, s, s); ctx.strokeRect(bx + 0.5, by + 0.5, s - 1, s - 1);
        ctx.fillStyle = active ? '#fff' : C.hdrFg; ctx.beginPath(); ctx.moveTo(bx + s * 0.25, by + s * 0.38); ctx.lineTo(bx + s * 0.75, by + s * 0.38); ctx.lineTo(bx + s * 0.5, by + s * 0.7); ctx.fill();
      });
    }
    const a = sel.active;
    const val = sh.validations.length ? validationAt(sh, a.r, a.c) : null;
    if (val && val.rule.type === 'list') this.forRange({ r1: a.r, r2: a.r, c1: a.c, c2: a.c }, panes, (x, y, w, h) => {
      ctx.fillStyle = C.hdrFg; const s = 5 * this.z; ctx.beginPath(); ctx.moveTo(x + w - s * 2.6, y + h / 2 - s / 2); ctx.lineTo(x + w - s * 0.6, y + h / 2 - s / 2); ctx.lineTo(x + w - s * 1.6, y + h / 2 + s / 2); ctx.fill();
    });
    // 选区
    const multi = sel.ranges.length > 1 || sel.ranges[0].r1 !== sel.ranges[0].r2 || sel.ranges[0].c1 !== sel.ranges[0].c2;
    for (const g of sel.ranges) { if (multi) fill(g, C.selFill); }
    const last = sel.ranges[sel.ranges.length - 1];
    for (const g of sel.ranges) this.strokeRange(g, panes, C.accent, g === last ? 2 : 1);
    // 活动单元格（合并时取整个合并区）
    const m = sh.mergeAt(a.r, a.c) || { r1: a.r, c1: a.c, r2: a.r, c2: a.c };
    if (multi) { ctx.fillStyle = C.bg; this.forRange(m, panes, (x, y, w, h, e, p) => { ctx.save(); ctx.beginPath(); ctx.rect(p.clipX, p.clipY, p.clipW, p.clipH); ctx.clip(); ctx.globalAlpha = 0.6; ctx.fillRect(x + 1, y + 1, w - 3, h - 3); ctx.restore(); }); }
    this.strokeRange(m, panes, C.accent, 2);
    // 填充柄
    const fh = this.fillHandleRect();
    if (fh && !app.editor.active) { ctx.fillStyle = C.accent; ctx.strokeStyle = C.bg; ctx.lineWidth = 1; ctx.fillRect(fh.x - 4, fh.y - 4, 7, 7); ctx.strokeRect(fh.x - 4.5, fh.y - 4.5, 8, 8); }
    if (app.fillPreview) this.strokeRange(app.fillPreview, panes, C.accent, 1, [3, 3]);
    // 复制/剪切的虚线框
    if (app.clip && app.clip.sheetId === sh.id && app.clip.range) { ctx.lineDashOffset = -(Math.floor(performance.now() / 80) % 8); this.strokeRange(app.clip.range, panes, C.accent, 2, [5, 3]); ctx.lineDashOffset = 0; }
    // 公式中的引用高亮
    for (const hlt of app.editor.highlights()) { if (hlt.sheetId !== sh.id) continue; fill(hlt, hlt.color + '22'); this.strokeRange(hlt, panes, hlt.color, hlt.pick ? 2 : 1.5, hlt.pick ? [4, 3] : null); }
    // 查找结果高亮
    if (app.findHit && app.findHit.sheetId === sh.id) this.strokeRange({ r1: app.findHit.r, r2: app.findHit.r, c1: app.findHit.c, c2: app.findHit.c }, panes, '#f59e0b', 3);
  }

  drawHeaders(panes, f) {
    const ctx = this.ctx, C = this.colors, z = this.z, hh = this.hh, hw = this.hw, sel = this.app.sel, sh = this.app.sheet;
    const inSelC = (c) => sel.ranges.some((g) => c >= g.c1 && c <= g.c2), inSelR = (r) => sel.ranges.some((g) => r >= g.r1 && r <= g.r2);
    const fullC = (c) => sel.ranges.some((g) => c >= g.c1 && c <= g.c2 && g.r1 === 0 && g.r2 >= MAX_ROWS - 1), fullR = (r) => sel.ranges.some((g) => r >= g.r1 && r <= g.r2 && g.c1 === 0 && g.c2 >= MAX_COLS - 1);
    ctx.font = `${Math.round(11 * z * 10) / 10}px ${FONT}`; ctx.textBaseline = 'middle'; ctx.lineWidth = 1;
    ctx.fillStyle = C.hdr; ctx.fillRect(0, 0, this.vw, hh); ctx.fillRect(0, 0, hw, this.vh);
    const seenC = new Set(), seenR = new Set();
    for (const p of panes) {
      for (let c = p.c1; c <= p.c2; c++) {
        if (seenC.has(c)) continue; seenC.add(c);
        const x = Math.round(hw + (this.colAx.pos(c) - p.ox) * z), w = Math.round(hw + (this.colAx.pos(c + 1) - p.ox) * z) - x;
        if (w <= 0) { if (sh.hidC.has(c)) { ctx.fillStyle = C.accent; ctx.fillRect(x - 1.5, 2, 3, hh - 4); } continue; }
        ctx.save(); ctx.beginPath(); ctx.rect(Math.max(x, p.clipX), 0, w, hh); ctx.clip();
        const full = fullC(c), on = inSelC(c);
        ctx.fillStyle = full ? C.accent : on ? C.hdrSel : C.hdr; ctx.fillRect(x, 0, w, hh);
        ctx.strokeStyle = C.hdrLine; ctx.beginPath(); ctx.moveTo(x + w - 0.5, 0); ctx.lineTo(x + w - 0.5, hh); ctx.stroke();
        ctx.fillStyle = full ? '#fff' : C.hdrFg; const s = colName(c); ctx.fillText(s, x + (w - ctx.measureText(s).width) / 2, hh / 2 + 1);
        ctx.restore();
      }
      for (let r = p.r1; r <= p.r2; r++) {
        if (seenR.has(r)) continue; seenR.add(r);
        const y = Math.round(hh + (this.rowAx.pos(r) - p.oy) * z), h = Math.round(hh + (this.rowAx.pos(r + 1) - p.oy) * z) - y;
        if (h <= 0) { if (sh.hidR.has(r) || sh.filtR.has(r)) { ctx.fillStyle = C.accent; ctx.fillRect(2, y - 1.5, hw - 4, 3); } continue; }
        ctx.save(); ctx.beginPath(); ctx.rect(0, Math.max(y, p.clipY), hw, h); ctx.clip();
        const full = fullR(r), on = inSelR(r);
        ctx.fillStyle = full ? C.accent : on ? C.hdrSel : C.hdr; ctx.fillRect(0, y, hw, h);
        ctx.strokeStyle = C.hdrLine; ctx.beginPath(); ctx.moveTo(0, y + h - 0.5); ctx.lineTo(hw, y + h - 0.5); ctx.stroke();
        ctx.fillStyle = full ? '#fff' : (sh.filter && sh.filtR.size && r > sh.filter.range.r1 && r <= sh.filter.range.r2 ? C.accent : C.hdrFg);
        const s = String(r + 1); ctx.fillText(s, (hw - ctx.measureText(s).width) / 2, y + h / 2 + 1);
        ctx.restore();
      }
    }
    ctx.fillStyle = C.hdr; ctx.fillRect(0, 0, hw, hh);
    ctx.strokeStyle = C.hdrLine; ctx.beginPath(); ctx.moveTo(hw - 0.5, 0); ctx.lineTo(hw - 0.5, this.vh); ctx.moveTo(0, hh - 0.5); ctx.lineTo(this.vw, hh - 0.5); ctx.stroke();
    ctx.fillStyle = C.hdrLine; ctx.beginPath(); ctx.moveTo(hw - 4, hh - 14 * z); ctx.lineTo(hw - 4, hh - 4); ctx.lineTo(hw - 14 * z, hh - 4); ctx.fill();
    void f;
  }

  /** 测量一列内容所需宽度（自动适应列宽） */
  measureCol(c) {
    const sh = this.app.sheet, ctx = this.ctx, loc = this.app.loc;
    let max = 0, n = 0;
    for (let r = 0; r < sh.rows.length && n < 20000; r++) {
      const v = sh.valueAt(r, c);
      if (v === null) continue;
      n++;
      const m = sh.merges.length && sh.mergeAt(r, c);
      if (m && m.c1 !== m.c2) continue;
      const st = this.styleOf(sh.styleAt(r, c));
      ctx.font = this.fontOf(st, 1);
      const text = formatValue(v, st.nf, loc).text;
      for (const line of text.split('\n')) max = Math.max(max, ctx.measureText(line).width);
    }
    return max ? Math.min(600, Math.ceil(max + PAD * 2 + 6)) : DEFAULT_COL_W;
  }
  measureRow(r) {
    const sh = this.app.sheet, ctx = this.ctx, loc = this.app.loc;
    const row = sh.rows[r];
    let max = DEFAULT_ROW_H;
    if (!row) return max;
    for (let c = 0; c < row.length; c++) {
      const v = sh.valueAt(r, c);
      if (v === null) continue;
      const st = this.styleOf(sh.styleAt(r, c));
      ctx.font = this.fontOf(st, 1);
      const lh = Math.round((st.fs || 11) * 4 / 3 * 1.25);
      const text = formatValue(v, st.nf, loc).text;
      const m = sh.mergeAt(r, c);
      const w = m ? this.colAx.pos(m.c2 + 1) - this.colAx.pos(m.c1) : this.colAx.size(c);
      const lines = st.wr || text.includes('\n') ? this.wrapLines(ctx, text, w - PAD * 2).length : 1;
      if (!m || m.r1 === m.r2) max = Math.max(max, lines * lh + 6);
    }
    return Math.min(400, max);
  }

  // ---------------------------------------------------------------- 触摸选区手柄
  /** 触摸设备上没有 Shift/拖选：在选区左上角与右下角放两个可拖动的圆形手柄来调整范围 */
  makeHandles() {
    this.handles = ['tl', 'br'].map((which) => {
      const el = document.createElement('div');
      el.className = 'sel-handle';
      el.dataset.handle = which;
      el.hidden = true;
      el.setAttribute('aria-hidden', 'true');
      this.root.append(el);
      let fixed = null;
      el.addEventListener('pointerdown', (e) => {
        const g = this.app.curRange();
        fixed = which === 'tl' ? { r: g.r2, c: g.c2 } : { r: g.r1, c: g.c1 };
        try { el.setPointerCapture(e.pointerId); } catch { /* 合成事件没有活动指针 */ }
        e.preventDefault(); e.stopPropagation();
      });
      el.addEventListener('pointermove', (e) => {
        if (!fixed) return;
        const b = this.root.getBoundingClientRect();
        const hit = this.hit(clamp(e.clientX - b.left, this.hw + 1, this.vw - 2), clamp(e.clientY - b.top, this.hh + 1, this.vh - 2));
        const g = { r1: Math.min(fixed.r, hit.r), c1: Math.min(fixed.c, hit.c), r2: Math.max(fixed.r, hit.r), c2: Math.max(fixed.c, hit.c) };
        this.app.setSelection([this.app.expandMerge(g)], fixed, fixed, { scroll: false });
      });
      const end = (e) => { if (!fixed) return; fixed = null; try { el.releasePointerCapture(e.pointerId); } catch { /* 已释放 */ } this.app.onSelectionSettled(); };
      el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
      return el;
    });
  }
  positionHandles() {
    const app = this.app;
    const show = app.touchMode && !app.editor.active && app.sel.ranges.length === 1 && !app.readOnly;
    const g = app.curRange();
    const big = g.r2 >= this.viewRows - 1 || g.c2 >= this.viewCols - 1;
    for (const el of this.handles) {
      if (!show || big) { el.hidden = true; continue; }
      const rc = this.rangeRect(g);
      const x = el.dataset.handle === 'tl' ? rc.x : rc.x + rc.w, y = el.dataset.handle === 'tl' ? rc.y : rc.y + rc.h;
      el.hidden = x < this.hw - 2 || y < this.hh - 2 || x > this.vw || y > this.vh;
      el.style.left = x + 'px'; el.style.top = y + 'px';
    }
  }

  // ---------------------------------------------------------------- 指针交互
  bindPointer() {
    const sc = this.scroller, app = this.app;
    const pos = (e) => { const r = this.root.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    sc.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') { app.touchMode = true; return; } // 触摸：交给原生滚动，点击在 click 事件里处理
      if (e.button === 2) return;
      // 点在滚动条上不处理
      if (e.offsetX >= sc.clientWidth || e.offsetY >= sc.clientHeight) return;
      const { x, y } = pos(e);
      const hit = this.hit(x, y);
      e.preventDefault();
      app.focusGrid();
      this.startDrag(hit, e, x, y);
      if (this.drag) { try { sc.setPointerCapture(e.pointerId); } catch { /* 合成事件没有活动指针 */ } }
    });
    sc.addEventListener('pointermove', (e) => {
      const { x, y } = pos(e);
      if (this.drag) { this.drag.x = x; this.drag.y = y; this.dragMove(x, y); return; }
      if (e.pointerType === 'touch') return;
      const hit = this.hit(x, y);
      sc.style.cursor = hit.colEdge !== undefined ? 'col-resize' : hit.rowEdge !== undefined ? 'row-resize' : hit.fill ? 'crosshair' : hit.area === 'cell' ? 'cell' : 'default';
      app.onHover(hit, x, y);
    });
    const end = (e) => { if (this.drag) { try { sc.releasePointerCapture(e.pointerId); } catch { /* 已释放 */ } this.dragEnd(); } };
    sc.addEventListener('pointerup', end);
    sc.addEventListener('pointercancel', end);
    sc.addEventListener('click', (e) => {
      if (!app.touchMode || e.detail === 0) return;
      const { x, y } = pos(e);
      if (e.offsetX >= sc.clientWidth || e.offsetY >= sc.clientHeight) return;
      const hit = this.hit(x, y);
      app.focusGrid();
      this.tap(hit, x, y);
    });
    sc.addEventListener('dblclick', (e) => {
      const { x, y } = pos(e);
      const hit = this.hit(x, y);
      if (hit.colEdge !== undefined) app.autoFit('col', hit.colEdge);
      else if (hit.rowEdge !== undefined) app.autoFit('row', hit.rowEdge);
      else if (hit.area === 'cell' && !hit.fill) app.editor.start(null, true);
    });
    sc.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const { x, y } = pos(e);
      const hit = this.hit(x, y);
      app.onContextMenu(hit, e.clientX, e.clientY);
    });
    sc.addEventListener('mouseleave', () => app.onHover(null));
  }

  /** 触摸点击：选中单元格或整行/整列，并处理筛选按钮/下拉箭头 */
  tap(hit, x, y) {
    const app = this.app;
    if (hit.area === 'cell') { if (this.cellButton(hit, x, y)) return; if (app.editor.picking()) { app.editor.pick({ r1: hit.r, c1: hit.c, r2: hit.r, c2: hit.c }); return; } app.selectCell(hit.r, hit.c); }
    else if (hit.area === 'colhdr') app.setSelection([{ r1: 0, r2: MAX_ROWS - 1, c1: hit.c, c2: hit.c }], { r: 0, c: hit.c });
    else if (hit.area === 'rowhdr') app.setSelection([{ r1: hit.r, r2: hit.r, c1: 0, c2: MAX_COLS - 1 }], { r: hit.r, c: 0 });
    else app.selectAll();
  }
  /** 单元格内的小按钮（筛选、验证下拉）；命中则返回 true */
  cellButton(hit, x, y) {
    const app = this.app, sh = app.sheet;
    const rc = this.cellRect(hit.r, hit.c);
    if (sh.filter && hit.r === sh.filter.range.r1 && hit.c >= sh.filter.range.c1 && hit.c <= sh.filter.range.c2 && x > rc.x + rc.w - 22 * this.z && y > rc.y + rc.h - 22 * this.z) { app.openFilterMenu(hit.c, rc); return true; }
    const a = app.sel.active;
    if (hit.r === a.r && hit.c === a.c && x > rc.x + rc.w - 16 * this.z) { const v = validationAt(sh, a.r, a.c); if (v && v.rule.type === 'list') { app.openValidationList(rc); return true; } }
    return false;
  }

  startDrag(hit, e, x, y) {
    const app = this.app, sel = app.sel;
    if (hit.colEdge !== undefined || hit.rowEdge !== undefined) {
      const k = hit.colEdge !== undefined ? 'col' : 'row', i = k === 'col' ? hit.colEdge : hit.rowEdge;
      const ax = k === 'col' ? this.colAx : this.rowAx;
      this.drag = { type: 'resize', k, i, start: k === 'col' ? x : y, size: ax.size(i), cur: ax.size(i) };
      return;
    }
    if (hit.area === 'cell' && hit.fill && !app.editor.active) { this.drag = { type: 'fill', src: { ...sel.ranges[0] } }; return; }
    if (hit.area === 'cell' && this.cellButton(hit, x, y)) return;
    if (app.editor.picking()) {
      // 编辑公式时点选区域 → 插入引用
      if (hit.area !== 'cell') return;
      this.drag = { type: 'pick', r: hit.r, c: hit.c };
      app.editor.pick({ r1: hit.r, c1: hit.c, r2: hit.r, c2: hit.c });
      return;
    }
    if (app.editor.active && !app.editor.commit()) return;
    if (hit.area === 'corner') { app.selectAll(); return; }
    const add = (e.ctrlKey || e.metaKey), ext = e.shiftKey;
    if (hit.area === 'colhdr' || hit.area === 'rowhdr') {
      const k = hit.area === 'colhdr' ? 'col' : 'row', i = k === 'col' ? hit.c : hit.r;
      const from = ext ? (k === 'col' ? sel.anchor.c : sel.anchor.r) : i;
      this.drag = { type: 'hdr', k, from, add };
      this.selectHeader(k, from, i, add, !ext);
      return;
    }
    if (ext) app.extendSelection(hit.r, hit.c);
    else app.selectCell(hit.r, hit.c, { add });
    this.drag = { type: 'select' };
  }
  selectHeader(k, a, b, add, fresh) {
    const app = this.app;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const g = k === 'col' ? { r1: 0, r2: MAX_ROWS - 1, c1: lo, c2: hi } : { r1: lo, r2: hi, c1: 0, c2: MAX_COLS - 1 };
    const keep = add ? app.sel.ranges.slice(0, fresh ? undefined : -1) : [];
    const f = this.frozen();
    const act = k === 'col' ? { r: Math.max(f.r, this.rowAx.at(this.sy + f.h)), c: a } : { r: a, c: Math.max(f.c, this.colAx.at(this.sx + f.w)) };
    app.setSelection([...keep, g], act, act, { scroll: false });
  }
  dragMove(x, y) {
    const d = this.drag, app = this.app;
    if (d.type === 'resize') {
      d.cur = Math.max(0, Math.round(d.size + ((d.k === 'col' ? x : y) - d.start) / this.z));
      app.showResizeTip(d.k, d.i, d.cur, x, y);
      return;
    }
    this.autoScroll(x, y);
    const hit = this.hit(clamp(x, this.hw + 1, this.vw - 2), clamp(y, this.hh + 1, this.vh - 2));
    if (d.type === 'select') app.extendSelection(hit.r, hit.c, false);
    else if (d.type === 'hdr') this.selectHeader(d.k, d.from, d.k === 'col' ? hit.c : hit.r, d.add, false);
    else if (d.type === 'pick') app.editor.pick({ r1: Math.min(d.r, hit.r), c1: Math.min(d.c, hit.c), r2: Math.max(d.r, hit.r), c2: Math.max(d.c, hit.c) });
    else if (d.type === 'fill') {
      const s = d.src;
      // 只沿一个方向延伸：取偏移更大的方向
      const dv = hit.r > s.r2 ? hit.r - s.r2 : hit.r < s.r1 ? s.r1 - hit.r : 0, dh = hit.c > s.c2 ? hit.c - s.c2 : hit.c < s.c1 ? s.c1 - hit.c : 0;
      let g = null;
      if (dv >= dh && dv > 0) g = { ...s, r1: Math.min(s.r1, hit.r), r2: Math.max(s.r2, hit.r) };
      else if (dh > 0) g = { ...s, c1: Math.min(s.c1, hit.c), c2: Math.max(s.c2, hit.c) };
      app.fillPreview = g; d.dst = g; this.invalidate();
    }
  }
  autoScroll(x, y) {
    const d = this.drag;
    const dx = x < this.hw + 12 ? -1 : x > this.vw - 24 ? 1 : 0, dy = y < this.hh + 12 ? -1 : y > this.vh - 24 ? 1 : 0;
    if (!dx && !dy) { if (d.timer) { clearInterval(d.timer); d.timer = 0; } return; }
    if (d.timer) return;
    d.timer = setInterval(() => {
      if (!this.drag) return;
      const ddx = this.drag.x < this.hw + 12 ? -1 : this.drag.x > this.vw - 24 ? 1 : 0, ddy = this.drag.y < this.hh + 12 ? -1 : this.drag.y > this.vh - 24 ? 1 : 0;
      this.setScroll(this.sx + ddx * 40, this.sy + ddy * 30);
      this.dragMove(this.drag.x, this.drag.y);
    }, 50);
  }
  dragEnd() {
    const d = this.drag, app = this.app;
    this.drag = null;
    if (!d) return;
    if (d.timer) clearInterval(d.timer);
    if (d.type === 'resize') { app.hideResizeTip(); if (d.cur !== d.size) app.resizeAxis(d.k, d.i, d.cur); }
    else if (d.type === 'fill') { app.fillPreview = null; if (d.dst) app.doFill(d.src, d.dst); this.invalidate(); }
    else if (d.type === 'pick') app.editor.pickDone();
    else app.onSelectionSettled();
  }
}

const EMPTY = Object.freeze({});
const contrastCache = new Map();
/** 返回在给定背景色上对比度足够的文字颜色 */
export function contrastOn(bg) {
  let c = contrastCache.get(bg);
  if (c === undefined) {
    const n = parseInt(String(bg).replace('#', ''), 16);
    const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
    c = lum > 0.55 ? '#111827' : '#ffffff';
    if (contrastCache.size > 500) contrastCache.clear();
    contrastCache.set(bg, c);
  }
  return c;
}

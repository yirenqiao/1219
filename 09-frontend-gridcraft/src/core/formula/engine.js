// 计算引擎：依赖图 + 增量重算 + 循环检测 + 数组溢出。
// 每个公式槽位上挂引擎私有字段：_a(AST) _d(静态依赖) _st(0净/1脏/2求值中) _s/_r/_c(位置) _sp(溢出尺寸) _vol(易失)
import { parseFormula } from './parser.js';
import { EvalContext, evalAst, finalize, FUNCS } from './eval.js';
import './functions/index.js';
import { E, isErr, Arr } from '../values.js';
import { MAX_ROWS, MAX_COLS } from '../refs.js';

const NEED = { need: true, slot: null }; // 读取到尚未算出的单元格时抛出的信号（复用同一对象）
const KEY = 16384;
const isF = (s) => typeof s === 'object' && s !== null && s.f !== undefined;
const same = (a, b) => a === b || (a === null && b === undefined) || (isErr(a) && isErr(b) && a.e === b.e);

class EngineCtx extends EvalContext {
  slotValue(slot) {
    if (typeof slot === 'object' && slot !== null) {
      if (slot.f !== undefined) {
        if (slot._st !== 0 && slot._st !== undefined) { NEED.slot = slot; throw NEED; }
        return slot.c ?? null;
      }
      return slot.v ?? null;
    }
    return slot ?? null;
  }
}

export class Engine {
  constructor(wb, locale = 'en') {
    this.wb = wb;
    this.ctx = new EngineCtx(wb, locale);
    this.dirty = new Set();   // 脏公式槽位
    this.queue = [];          // 值发生变化的位置（sheet, r, c 三元组平铺），待向下游传播
    this.vol = new Set();     // 易失公式
    this.out = new Set();     // 本轮结果有变化的槽位
    this.spillSheets = new Set();
    this.all = true;          // 需要整体重建
    this.fullDirty = false;
    this.pass = 0; this.rid = 0; this.garbage = 0;
    wb.onCell = (sh, r, c, old, nw) => this.cellChanged(sh, r, c, old, nw);
    wb.onStruct = () => { this.all = true; };
  }

  setLocale(loc) { if (this.ctx.locale !== loc) { this.ctx.locale = loc; this.fullDirty = true; } }

  /** 重建全部索引并把所有公式标脏 */
  rebuild() {
    this.dirty.clear(); this.vol.clear(); this.queue.length = 0; this.garbage = 0;
    for (const sh of this.wb.sheets) {
      sh._cd = new Map(); sh._rc = new Map(); sh._wide = []; sh._rk = new Map(); sh._dc = new Map(); sh._blocked = new Set();
      if (sh.spill.size) this.spillSheets.add(sh);
      sh.spill = new Map(); sh.spR = 0; sh.spC = 0;
    }
    for (const nm of this.wb.names.values()) nm._ast = undefined;
    this.wb.eachFormula((sh, r, c, s) => { this.register(sh, r, c, s); this.markDirty(s); });
  }

  register(sh, r, c, s) {
    s._s = sh; s._r = r; s._c = c; s._st = 0; s._sp = null; s._circ = false; s._dead = false; s._n = 0; s._rv = -1;
    try { s._a = parseFormula(s.f); } catch { s._a = null; }
    const deps = [];
    let vol = false;
    const wb = this.wb;
    const walk = (n, cur, depth) => {
      switch (n.t) {
        case 'ref': { const t = n.sheet !== undefined ? wb.sheetByName(n.sheet) : cur; if (t) deps.push({ s: t, r1: n.r1, c1: n.c1, r2: n.r2, c2: n.c2 }); break; }
        case 'bin': walk(n.l, cur, depth); walk(n.r, cur, depth); break;
        case 'un': case 'pos': case 'pct': walk(n.x, cur, depth); break;
        case 'call': { const d = FUNCS.get(n.name); if (d && d.vol) vol = true; for (const a of n.args) walk(a, cur, depth); break; }
        case 'name': {
          const nm = wb.names.get(n.v.toLowerCase());
          if (!nm || depth > 16) break;
          if (nm._ast === undefined) { try { nm._ast = parseFormula(nm.ref); } catch { nm._ast = null; } }
          if (nm._ast) walk(nm._ast, wb.sheets[0], depth + 1);
          break;
        }
        default: break;
      }
    };
    if (s._a) walk(s._a, sh, 0);
    s._d = deps; s._vol = vol;
    if (vol) this.vol.add(s);
    for (const d of deps) {
      const t = d.s;
      if (!t._cd) continue;
      if (d.r1 === d.r2 && d.c1 === d.c2) {
        const k = d.r1 * KEY + d.c1;
        let set = t._cd.get(k);
        if (!set) t._cd.set(k, set = new Set());
        set.add(s);
      } else {
        const k = d.r1 + ',' + d.c1 + ',' + d.r2 + ',' + d.c2;
        let e = t._rk.get(k);
        if (!e) {
          e = { r1: d.r1, c1: d.c1, r2: d.r2, c2: d.c2, deps: new Set(), m: 0 };
          t._rk.set(k, e);
          if (d.c2 - d.c1 < 64) { for (let c2 = d.c1; c2 <= d.c2; c2++) { let l = t._rc.get(c2); if (!l) t._rc.set(c2, l = []); l.push(e); } } else t._wide.push(e);
        }
        e.deps.add(s);
        d.e = e;
      }
    }
  }

  unregister(s) {
    if (s._d) {
      for (const d of s._d) {
        if (d.e) { d.e.deps.delete(s); if (!d.e.deps.size) this.garbage++; }
        else { const set = d.s._cd && d.s._cd.get(d.r1 * KEY + d.c1); if (set) set.delete(s); }
      }
    }
    this.vol.delete(s); this.dirty.delete(s);
    const sh = s._s;
    if (sh && sh._dc) { const set = sh._dc.get(s._c); if (set) set.delete(s); sh._blocked.delete(s); }
    if (s._sp) this.clearSpill(s);
    s._dead = true; s._st = 0;
    if (this.garbage > 20000) this.all = true;
  }

  markDirty(s) {
    if (s._st !== 0 || s._dead) return false;
    if (s._rv !== this.rid) { s._rv = this.rid; s._n = 0; }
    if (++s._n > 6) return false; // 同一轮内反复被标脏（循环溢出等）→ 放弃，保证终止
    s._st = 1;
    this.dirty.add(s);
    const dc = s._s._dc;
    let set = dc.get(s._c);
    if (!set) dc.set(s._c, set = new Set());
    set.add(s);
    return true;
  }

  cellChanged(sh, r, c, old, nw) {
    if (this.all || !sh._cd) { this.all = true; return; }
    if (isF(old) && old._s) this.unregister(old);
    if (isF(nw)) { this.register(sh, r, c, nw); this.markDirty(nw); }
    this.queue.push(sh, r, c);
    if (sh.spill.size) { const e = sh.spill.get(r * KEY + c); if (e) this.markDirty(e.a); }
    if (sh._blocked.size) for (const a of sh._blocked) this.markDirty(a);
  }

  /** 把 queue 中变化位置的下游公式标脏（广度优先）；工作量超预算时退化为全量 */
  propagate() {
    const q = this.queue;
    let budget = 4000000;
    this.pass++;
    for (let i = 0; i < q.length; i += 3) {
      const sh = q[i], r = q[i + 1], c = q[i + 2];
      if (!sh._cd) continue;
      const set = sh._cd.get(r * KEY + c);
      if (set) for (const s of set) if (this.markDirty(s)) q.push(s._s, s._r, s._c);
      const list = sh._rc.get(c);
      if (list) {
        budget -= list.length;
        for (let k = 0; k < list.length; k++) {
          const e = list[k];
          if (e.m !== this.pass && r >= e.r1 && r <= e.r2) { e.m = this.pass; for (const s of e.deps) if (this.markDirty(s)) q.push(s._s, s._r, s._c); }
        }
      }
      const wide = sh._wide;
      if (wide.length) {
        budget -= wide.length;
        for (let k = 0; k < wide.length; k++) {
          const e = wide[k];
          if (e.m !== this.pass && r >= e.r1 && r <= e.r2 && c >= e.c1 && c <= e.c2) { e.m = this.pass; for (const s of e.deps) if (this.markDirty(s)) q.push(s._s, s._r, s._c); }
        }
      }
      if (budget < 0 || q.length > 6000000) { this.markAll(); break; }
    }
    q.length = 0;
  }

  markAll() { this.wb.eachFormula((sh, r, c, s) => { if (s._s) this.markDirty(s); }); }

  /** 执行重算，返回 {full, sheets:[{id, cells:[r,c,v,...], spill?:[r,c,v,...]}]} */
  recalc() {
    this.rid++;
    const full = this.all;
    if (this.all) { this.all = false; this.rebuild(); }
    else if (this.fullDirty) this.markAll();
    this.fullDirty = false;
    for (const s of this.vol) if (this.markDirty(s)) this.queue.push(s._s, s._r, s._c);
    let passes = 0;
    do {
      this.propagate();
      for (const s of this.dirty) if (s._st !== 0) this.evalFrom(s);
      this.dirty.clear();
    } while (this.queue.length && ++passes < 12);
    this.queue.length = 0;
    return this.collect(full);
  }

  collect(full) {
    const by = new Map();
    const get = (sh) => { let o = by.get(sh); if (!o) by.set(sh, o = { id: sh.id, cells: [] }); return o; };
    if (full) {
      this.wb.eachFormula((sh, r, c, s) => { get(sh).cells.push(r, c, s.c ?? null); });
      for (const sh of this.wb.sheets) this.spillSheets.add(sh);
    } else {
      for (const s of this.out) if (!s._dead) get(s._s).cells.push(s._r, s._c, s.c ?? null);
    }
    for (const sh of this.spillSheets) {
      if (!this.wb.sheets.includes(sh)) continue;
      const arr = [];
      for (const [k, e] of sh.spill) arr.push(Math.floor(k / KEY), k % KEY, e.v);
      get(sh).spill = arr;
    }
    this.out.clear(); this.spillSheets.clear();
    return { full, sheets: [...by.values()] };
  }

  /** 以显式栈按“先算前驱”的顺序求值，避免长依赖链造成递归溢出；途中发现回边即判定循环引用 */
  evalFrom(start) {
    const stack = [start];
    while (stack.length) {
      const s = stack[stack.length - 1];
      if (s._st === 0 || s._dead) { stack.pop(); continue; }
      if (s._st === 1) {
        s._st = 2;
        const deps = s._d;
        for (let i = 0; i < deps.length; i++) {
          const d = deps[i];
          if (d.e === undefined) {
            const row = d.s.rows[d.r1], p = row && row[d.c1];
            if (isF(p)) { if (p._st === 1) stack.push(p); else if (p._st === 2) this.markCycle(stack, p); }
          } else {
            const dc = d.s._dc;
            if (!dc || !dc.size) continue;
            for (const [col, set] of dc) {
              if (col < d.c1 || col > d.c2 || !set.size) continue;
              for (const p of set) {
                if (p._r < d.r1 || p._r > d.r2) continue;
                if (p._st === 1) stack.push(p); else if (p._st === 2) this.markCycle(stack, p);
              }
            }
          }
        }
        continue;
      }
      if (!this.compute(s, stack)) stack.pop();
    }
  }

  markCycle(stack, p) {
    for (let i = stack.length - 1; i >= 0; i--) {
      const x = stack[i];
      if (x._st === 2) x._circ = true;
      if (x === p) break;
    }
  }

  /** 计算单个槽位；若因动态引用需要先算别的单元格则把它压栈并返回 true */
  compute(s, stack) {
    let v;
    if (s._circ) v = E.CIRC;
    else if (!s._a) v = E.SYNTAX;
    else {
      const ctx = this.ctx;
      ctx.sheet = s._s; ctx.r = s._r; ctx.c = s._c; ctx.depth = 0;
      try { v = finalize(evalAst(s._a, ctx), ctx); } catch (err) {
        if (err === NEED) {
          const p = NEED.slot;
          if (p === s || p._st === 2) v = E.CIRC;
          else if (p._st === 1 && !p._dead) { stack.push(p); return true; }
          else v = E.VALUE;
        } else v = E.VALUE; // 栈溢出等内部异常一律收敛为错误值，绝不向外抛
      }
    }
    s._circ = false;
    if (v instanceof Arr) v = this.spillOut(s, v);
    else if (s._sp) this.clearSpill(s);
    if (!same(v, s.c)) { s.c = v; this.out.add(s); }
    s._st = 0;
    this.dirty.delete(s);
    const set = s._s._dc.get(s._c);
    if (set) set.delete(s);
    return false;
  }

  clearSpill(s) {
    const sh = s._s, sp = s._sp;
    for (let i = 0; i < sp.h; i++) for (let j = 0; j < sp.w; j++) {
      if (!i && !j) continue;
      const k = (s._r + i) * KEY + s._c + j, e = sh.spill.get(k);
      if (e && e.a === s) { sh.spill.delete(k); this.queue.push(sh, s._r + i, s._c + j); }
    }
    s._sp = null;
    if (!sh.spill.size) { sh.spR = 0; sh.spC = 0; }
    this.spillSheets.add(sh);
  }

  /** 把数组结果写入溢出区；被占用则返回 #SPILL! */
  spillOut(s, arr) {
    const sh = s._s, r0 = s._r, c0 = s._c, h = arr.rows, w = arr.cols;
    const sameShape = s._sp && s._sp.h === h && s._sp.w === w;
    if (s._sp && !sameShape) this.clearSpill(s);
    let blocked = r0 + h > MAX_ROWS || c0 + w > MAX_COLS;
    for (let i = 0; i < h && !blocked; i++) {
      const row = sh.rows[r0 + i];
      for (let j = 0; j < w; j++) {
        if (!i && !j) continue;
        const slot = row && row[c0 + j];
        if (slot !== undefined && slot !== null && (typeof slot !== 'object' || slot.f !== undefined || (slot.v !== undefined && slot.v !== null))) { blocked = true; break; }
        const e = sh.spill.get((r0 + i) * KEY + c0 + j);
        if (e && e.a !== s) { blocked = true; break; }
      }
    }
    if (blocked) {
      if (s._sp) this.clearSpill(s);
      sh._blocked.add(s);
      return E.SPILL;
    }
    sh._blocked.delete(s);
    for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) {
      if (!i && !j) continue;
      let v = arr.d[i][j];
      if (v === null || v === undefined) v = 0;
      const k = (r0 + i) * KEY + c0 + j, e = sh.spill.get(k);
      if (e && e.a === s && same(e.v, v)) continue;
      sh.spill.set(k, { a: s, v });
      this.queue.push(sh, r0 + i, c0 + j);
      this.spillSheets.add(sh);
    }
    s._sp = { h, w };
    if (r0 + h > sh.spR) sh.spR = r0 + h;
    if (c0 + w > sh.spC) sh.spC = c0 + w;
    const v0 = arr.d[0][0];
    return v0 === null || v0 === undefined ? 0 : v0;
  }
}

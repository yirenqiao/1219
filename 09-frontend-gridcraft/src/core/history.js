// 撤销/重做：每个事务记录正向 op 列表与逆向 op 列表；重做即重放正向 op（op 是确定性的纯数据）
import { applyOp } from './model.js';

export class History {
  constructor(wb, onOps) {
    this.wb = wb; this.onOps = onOps || (() => {});
    this.undoStack = []; this.redoStack = [];
    this.limit = 2000;       // 事务数上限
    this.cellBudget = 3e7;   // 历史中累计单元格数上限（近似内存控制）
    this.cells = 0;
  }
  /** 执行事务：fn(tx) 中通过 tx.do(op) 应用操作。抛异常时回滚。返回是否产生了修改。 */
  run(label, fn, sel) {
    const wb = this.wb;
    const tx = { wb, ops: [], inv: [], do(op) { const inv = applyOp(wb, op); tx.ops.push(op); if (inv) tx.inv.push(inv); return inv; } };
    try { fn(tx); } catch (err) {
      for (let i = tx.inv.length - 1; i >= 0; i--) applyOp(wb, tx.inv[i], false);
      throw err;
    }
    if (!tx.ops.length) return false;
    const st = wb.takeStyleOp();
    const size = opsSize(tx.ops);
    this.undoStack.push({ label, ops: tx.ops, inv: tx.inv.reverse(), sel, size });
    this.cells += size;
    this.redoStack.length = 0;
    while (this.undoStack.length > this.limit || (this.cells > this.cellBudget && this.undoStack.length > 1)) this.cells -= this.undoStack.shift().size;
    this.onOps(st ? [st, ...tx.ops] : tx.ops, size);
    return true;
  }
  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
  undo() {
    const e = this.undoStack.pop();
    if (!e) return null;
    for (const op of e.inv) applyOp(this.wb, op, false);
    this.cells -= e.size;
    this.redoStack.push(e);
    this.onOps(e.inv, e.size);
    return e;
  }
  redo() {
    const e = this.redoStack.pop();
    if (!e) return null;
    const inv = [];
    for (const op of e.ops) { const i = applyOp(this.wb, op); if (i) inv.push(i); }
    e.inv = inv.reverse();
    this.undoStack.push(e);
    this.cells += e.size;
    this.onOps(e.ops, e.size);
    return e;
  }
  clear() { this.undoStack.length = 0; this.redoStack.length = 0; this.cells = 0; }
}

/** 估算一组 op 涉及的单元格数 */
export function opsSize(ops) {
  let n = 0;
  for (const op of ops) n += op.t === 'block' ? op.h * op.w : op.t === 'rc' ? op.idx.length : 50;
  return n;
}
/** 是否包含会改变单元格位置的结构性操作 */
export function isStructural(ops) {
  for (const op of ops) if (op.t === 'ins' || op.t === 'del' || op.t === 'addSheet' || op.t === 'delSheet' || op.t === 'names' || (op.t === 'meta' && op.k === 'name')) return true;
  return false;
}

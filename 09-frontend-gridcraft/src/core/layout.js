// 行/列像素布局：默认尺寸 + 稀疏的自定义尺寸与隐藏项，二分查找实现 O(log n) 的位置换算，百万行无压力
export class Axis {
  /** count 总数；def 默认尺寸；sizes Map(索引→尺寸)；hidden 若干 Set（任何一个包含即隐藏） */
  constructor(count, def, sizes, hidden) {
    this.count = count; this.def = def; this.sizes = sizes; this.hidden = hidden.filter((h) => h.size);
    const set = new Set(sizes.keys());
    for (const h of this.hidden) for (const k of h) set.add(k);
    const idx = Float64Array.from(set).filter((k) => k < count).sort();
    const cum = new Float64Array(idx.length); // cum[k] = 前 k+1 个特殊项相对默认尺寸的累计偏差
    let acc = 0;
    for (let k = 0; k < idx.length; k++) { acc += this.size(idx[k]) - def; cum[k] = acc; }
    this.idx = idx; this.cum = cum;
    this.total = count * def + acc;
  }
  isHidden(i) { for (const h of this.hidden) if (h.has(i)) return true; return false; }
  size(i) {
    if (this.hidden.length && this.isHidden(i)) return 0;
    const s = this.sizes.get(i);
    return s === undefined ? this.def : s;
  }
  /** 第 i 项的起始像素位置（i 可等于 count） */
  pos(i) {
    const idx = this.idx;
    let lo = 0, hi = idx.length; // 找出 idx 中 < i 的个数
    while (lo < hi) { const m = (lo + hi) >> 1; if (idx[m] < i) lo = m + 1; else hi = m; }
    return i * this.def + (lo ? this.cum[lo - 1] : 0);
  }
  /** 像素位置 → 索引（落在隐藏项上时返回其后第一个可见项） */
  at(px) {
    if (px <= 0) return this.next(0, 1);
    if (px >= this.total) return this.next(this.count - 1, -1);
    const idx = this.idx, cum = this.cum, def = this.def;
    // 找最后一个起始位置 <= px 的特殊项
    let lo = 0, hi = idx.length;
    while (lo < hi) { const m = (lo + hi) >> 1; const p = idx[m] * def + (m ? cum[m - 1] : 0); if (p <= px) lo = m + 1; else hi = m; }
    if (lo === 0) return Math.min(this.count - 1, Math.floor(px / def));
    const k = lo - 1, p = idx[k] * def + (k ? cum[k - 1] : 0), sz = this.size(idx[k]);
    if (px < p + sz) return idx[k];
    return Math.min(this.count - 1, idx[k] + 1 + Math.floor((px - p - sz) / def));
  }
  /** 从 i 出发沿 dir 找第一个可见项（含 i），找不到返回 -1 */
  next(i, dir) {
    while (i >= 0 && i < this.count) { if (this.size(i) > 0) return i; i += dir; }
    return -1;
  }
  /** 沿 dir 移动 n 个可见项 */
  step(i, dir, n = 1) {
    let cur = i;
    for (let k = 0; k < n; k++) { const nx = this.next(cur + dir, dir); if (nx < 0) break; cur = nx; }
    return cur;
  }
}

// 填充柄的序列识别：等差数字、日期、带数字后缀的文本、三种语言的星期与月份；其余按原样循环复制
import { LOCALES } from './locale.js';
import { snap } from './values.js';

// 所有语言的循环列表（长/短星期、长/短月份）
const LISTS = [];
for (const L of Object.values(LOCALES)) {
  for (const k of ['daysLong', 'daysShort', 'monthsLong', 'monthsShort']) LISTS.push(L[k]);
}
LISTS.push(['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月']);
LISTS.push(['第一季度', '第二季度', '第三季度', '第四季度'], ['Q1', 'Q2', 'Q3', 'Q4']);

function findList(vals) {
  for (const list of LISTS) {
    const lower = list.map((x) => x.toLowerCase());
    const idx = vals.map((v) => lower.indexOf(String(v).toLowerCase()));
    if (idx.every((i) => i >= 0)) return { list, idx };
  }
  return null;
}
const constDiff = (xs) => {
  if (xs.length < 2) return null;
  const d = xs[1] - xs[0];
  for (let i = 2; i < xs.length; i++) if (Math.abs(xs[i] - xs[i - 1] - d) > Math.abs(d) * 1e-9 + 1e-12) return null;
  return d;
};

/**
 * 根据源值序列构造填充函数。vals: 源单元格的原始值数组（公式单元格传 undefined）。
 * 返回 fn(k)：k 为相对源起点的偏移（可 >= n 向后，也可 < 0 向前）；
 * 结果为 {v: 值} 或 {copy: 源下标}（由调用方复制该源单元格，公式需平移）
 */
export function makeFiller(vals, isDate = false) {
  const n = vals.length;
  const mod = (k) => ((k % n) + n) % n;
  const copy = (k) => ({ copy: mod(k) });
  if (!n || vals.some((v) => v === undefined || v === null || typeof v === 'boolean')) return copy;
  if (vals.every((v) => typeof v === 'number')) {
    if (n === 1) return isDate ? (k) => ({ v: vals[0] + k }) : copy;
    const d = constDiff(vals);
    if (d === null) return copy;
    return (k) => ({ v: Number(snap(vals[0] + d * k, vals[0], d * k).toPrecision(15)) });
  }
  if (vals.every((v) => typeof v === 'string')) {
    const hit = findList(vals);
    if (hit) {
      const { list, idx } = hit, m = list.length;
      let step = 1;
      if (n >= 2) { step = ((idx[1] - idx[0]) % m + m) % m || m; for (let i = 2; i < n; i++) if ((((idx[i] - idx[i - 1]) % m) + m) % m !== step % m) return copy; }
      return (k) => ({ v: matchCase(list[(((idx[0] + step * k) % m) + m) % m], vals[0]) });
    }
    // 文本 + 数字后缀（Item 1 → Item 2），保留前导零宽度
    const parts = vals.map((v) => /^(.*?)(\d+)$/.exec(v));
    if (parts.every(Boolean) && parts.every((p) => p[1] === parts[0][1])) {
      const nums = parts.map((p) => Number(p[2]));
      const d = n === 1 ? 1 : constDiff(nums);
      if (d !== null && Number.isInteger(d)) {
        const width = parts[0][2][0] === '0' ? parts[0][2].length : 0;
        return (k) => { const x = nums[0] + d * k; return x < 0 ? copy(k) : { v: parts[0][1] + String(x).padStart(width, '0') }; };
      }
    }
  }
  return copy;
}

function matchCase(s, like) {
  if (like === like.toUpperCase() && like !== like.toLowerCase()) return s.toUpperCase();
  if (like === like.toLowerCase() && like !== like.toUpperCase()) return s.toLowerCase();
  return s;
}

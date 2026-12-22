// DOM 小工具。所有用户内容一律通过 textContent / 属性赋值写入，绝不拼接 HTML。
/** 创建元素：h('button', {class:'x', onclick: fn, dataset:{a:1}}, '文本', 子元素…) */
export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'text') el.textContent = v;
      else if (k in el && k !== 'list' && k !== 'form') { try { el[k] = v; } catch { el.setAttribute(k, v); } }
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
export const $ = (sel, root = document) => root.querySelector(sel);
export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

const SVG_NS = 'http://www.w3.org/2000/svg';
/** 由虚拟节点 {tag, attrs, kids, text} 构造 SVG DOM */
export function svgFromVnode(v) {
  const el = document.createElementNS(SVG_NS, v.tag);
  for (const [k, val] of Object.entries(v.attrs || {})) if (val !== undefined && val !== null) el.setAttribute(k, String(val));
  if (v.text !== undefined) el.textContent = v.text;
  for (const kid of v.kids || []) el.append(svgFromVnode(kid));
  return el;
}

/** 触发浏览器下载 */
export function download(data, name, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** 限制文件名中的危险字符 */
export const safeFileName = (s) => (String(s).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 100) || 'gridcraft');
export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '');

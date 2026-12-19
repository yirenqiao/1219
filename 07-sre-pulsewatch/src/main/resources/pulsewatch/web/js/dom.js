// DOM 小工具。所有用户数据都通过 textContent / 属性写入，从不拼接 HTML。
import { t, locale } from './i18n.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

// 创建元素。attrs 里：class、text、on<Event> 处理器、dataset 对象，其余当作属性；值为 null/false 的属性被跳过。
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  applyAttrs(el, attrs);
  append(el, children);
  return el;
}

export function s(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) for (const k of Object.keys(attrs)) {
    if (attrs[k] !== null && attrs[k] !== undefined && attrs[k] !== false) el.setAttribute(k, String(attrs[k]));
  }
  append(el, children);
  return el;
}

function applyAttrs(el, attrs) {
  if (!attrs) return;
  for (const k of Object.keys(attrs)) {
    const v = attrs[k];
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'required' || k === 'multiple' || k === 'open') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

export function toast(message, kind) {
  const box = document.getElementById('toasts');
  const el = h('div', { class: 'toast ' + (kind || 'info') }, message);
  box.appendChild(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
}

// 模态对话框（原生 <dialog>：自带焦点陷阱和 Esc 关闭）。返回 { close, el }。
export function modal(title, body, buttons) {
  const dlg = h('dialog', { class: 'modal', 'aria-label': title });
  const foot = h('div', { class: 'modal-foot' });
  const close = () => { if (dlg.open) dlg.close(); dlg.remove(); };
  for (const b of buttons || []) {
    foot.appendChild(h('button', { class: 'btn ' + (b.kind || ''), type: 'button', onclick: () => b.action(close) }, b.label));
  }
  dlg.append(h('h2', { class: 'modal-title' }, title), h('div', { class: 'modal-body' }, body), foot);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  dlg.showModal();
  return { close, el: dlg };
}

export function confirmDialog(message, okLabel, danger) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v, close) => { if (!done) { done = true; resolve(v); } if (close) close(); };
    const m = modal(t('common.confirm'), h('p', null, message), [
      { label: t('common.cancel'), action: (c) => finish(false, c) },
      { label: okLabel || t('common.ok'), kind: danger ? 'danger' : 'primary', action: (c) => finish(true, c) },
    ]);
    m.el.addEventListener('close', () => finish(false));
  });
}

// ---------- 格式化 ----------

export function fmtTime(ms) {
  if (!ms) return '—';
  return new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(ms));
}

export function fmtDay(ms) {
  return new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(ms));
}

export function fmtDuration(ms) {
  let sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return t('dur.s', { s: sec });
  if (sec < 3600) return t('dur.ms', { m: Math.floor(sec / 60), s: sec % 60 });
  if (sec < 86400) return t('dur.hm', { h: Math.floor(sec / 3600), m: Math.floor((sec % 3600) / 60) });
  return t('dur.dh', { d: Math.floor(sec / 86400), h: Math.floor((sec % 86400) / 3600) });
}

export function fmtAgo(ms, now) {
  if (!ms) return '—';
  return t('common.ago', { d: fmtDuration(Math.max(0, (now || Date.now()) - ms)) });
}

export function fmtPct(x) {
  if (x === null || x === undefined || Number.isNaN(x)) return '—';
  const v = x * 100;
  // 不把 99.996% 四舍五入成 100%：只有真正 100% 才显示 100
  if (v >= 100) return '100%';
  return (Math.floor(v * 100) / 100).toFixed(2) + '%';
}

export function fmtMs(x) {
  if (x === null || x === undefined || x < 0) return '—';
  return x >= 1000 ? (x / 1000).toFixed(2) + ' s' : Math.round(x) + ' ms';
}

// 状态徽标：圆点 + 文字，颜色之外还有文字，不只靠颜色区分。
export function statusBadge(status) {
  return h('span', { class: 'badge st-' + status }, h('span', { class: 'dot', 'aria-hidden': 'true' }), t('status.' + status));
}

export function field(label, control, hint) {
  const id = control.id || ('f' + Math.random().toString(36).slice(2, 9));
  control.id = id;
  const wrap = h('div', { class: 'field' },
    h('label', { for: id }, label), control,
    hint ? h('div', { class: 'hint' }, hint) : null,
    h('div', { class: 'field-error', role: 'alert' }));
  return wrap;
}

// 把服务端返回的字段级错误显示到对应输入框下面；找不到字段就用 toast。
export function showFormError(form, err) {
  for (const e of form.querySelectorAll('.field-error')) e.textContent = '';
  for (const e of form.querySelectorAll('.invalid')) e.classList.remove('invalid');
  const input = err.field ? form.querySelector('[name="' + CSS.escape(err.field) + '"]') : null;
  if (input) {
    input.classList.add('invalid');
    const box = input.closest('.field');
    if (box) box.querySelector('.field-error').textContent = err.message;
    input.focus();
  } else {
    toast(err.message, 'error');
  }
}

export function emptyState(text, action) {
  return h('div', { class: 'empty' }, h('p', null, text), action || null);
}

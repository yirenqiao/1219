'use strict';
/* InsightDesk 前端基础设施：三语文案、DOM 小工具、接口调用、提示与对话框、通用表格。
   约定：所有用户内容与数据内容一律通过 textContent / setAttribute 写入，绝不拼接 HTML。 */

const Views = {};   // 路由名 → render(container, args, query)，由各视图文件注册
const LOCALES = { zh: 'zh-CN', ja: 'ja-JP', en: 'en-US' };

const I18N = (() => {
  const LANGS = ['zh', 'ja', 'en'];
  const NAMES = { zh: '中文', ja: '日本語', en: 'English' };
  let table = {};
  function initial() {
    let saved = null;
    try { saved = localStorage.getItem('insightdesk.lang'); } catch { /* 隐私模式下可能不可用 */ }
    if (LANGS.includes(saved)) return saved;
    const nav = (navigator.language || '').slice(0, 2).toLowerCase();
    return LANGS.includes(nav) ? nav : 'en';
  }
  let lang = initial();
  async function load() {
    const res = await fetch('/static/locales.json', { cache: 'no-cache' });
    table = await res.json();
  }
  function t(key, params) {
    const entry = table[key];
    const text = entry ? entry[LANGS.indexOf(lang)] : key;
    if (!params) return text;
    return text.replace(/\{(\w+)\}/g, (_, k) => (params[k] == null ? '' : String(params[k])));
  }
  function has(key) { return Object.prototype.hasOwnProperty.call(table, key); }
  /** 把带 data-i18n* 属性的静态元素替换为当前语言。 */
  function applyStatic(root) {
    document.documentElement.lang = LOCALES[lang];
    (root || document).querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    (root || document).querySelectorAll('[data-i18n-aria-label]').forEach((el) => {
      el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel));
    });
    document.querySelectorAll('.lang-select').forEach((el) => { el.value = lang; });
  }
  function setLang(next) {
    if (!LANGS.includes(next)) return false;
    lang = next;
    try { localStorage.setItem('insightdesk.lang', next); } catch { /* 忽略 */ }
    applyStatic();
    return true;
  }
  return { LANGS, NAMES, load, t, has, applyStatic, setLang, get lang() { return lang; } };
})();
const t = I18N.t;

const $ = (sel, root) => (root || document).querySelector(sel);

/** 创建元素：h('div', {class: 'x', onclick}, child, '文字')。字符串子节点成为文本节点。 */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === false || v == null) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'for') el.htmlFor = v;
      else if (k === 'role' || k.startsWith('aria-') || k === 'colspan' || k === 'list') el.setAttribute(k, v === true ? 'true' : v);
      else el[k] = v;
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
/** 往元素里追加内容：自动展开数组、跳过 null / false（原生 append 会把它们写成文字）。 */
function put(parent, ...nodes) {
  for (const c of nodes.flat(Infinity)) {
    if (c == null || c === false) continue;
    parent.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return parent;
}
function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

// ---------- 格式化 ----------
function fmtNum(v, maxFrac) {
  if (v == null || v === '') return '';
  if (typeof v !== 'number') return String(v);
  if (!Number.isFinite(v)) return '–';
  return new Intl.NumberFormat(LOCALES[I18N.lang], { maximumFractionDigits: maxFrac == null ? 4 : maxFrac }).format(v);
}
function fmtCompact(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '–';
  return new Intl.NumberFormat(LOCALES[I18N.lang], { notation: 'compact', maximumFractionDigits: 1 }).format(v);
}
function fmtPct(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '–';
  return new Intl.NumberFormat(LOCALES[I18N.lang], { maximumFractionDigits: 1 }).format(v) + '%';
}
function fmtBytes(n) {
  if (n == null) return '–';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; let x = Number(n);
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i += 1; }
  return fmtNum(x, i ? 1 : 0) + ' ' + units[i];
}
/** 服务端时间戳是 UTC 的 ISO 文本，转成浏览器时区并按界面语言显示。 */
function fmtTime(s) {
  if (!s) return '';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return String(s);
  return d.toLocaleString(LOCALES[I18N.lang], { dateStyle: 'medium', timeStyle: 'short' });
}

// ---------- 接口 ----------
const session = { user: null, csrf: '', settings: {}, limits: {}, version: '' };
const hooks = { onUnauthorized: null };

function apiHeaders(json) {
  const hd = { 'Accept-Language': I18N.lang, 'X-Requested-With': 'InsightDesk' };
  if (json) hd['Content-Type'] = 'application/json';
  if (session.csrf) hd['X-CSRF-Token'] = session.csrf;
  return hd;
}
async function apiRaw(method, path, body, raw) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: apiHeaders(body !== undefined && !raw),
      body: body === undefined ? undefined : (raw ? body : JSON.stringify(body)),
      credentials: 'same-origin',
    });
  } catch {
    throw Object.assign(new Error(t('error.network')), { network: true });
  }
  return res;
}
async function failFrom(res) {
  let data = null;
  try { data = await res.json(); } catch { data = null; } // 反向代理的错误页等非 JSON 响应
  const err = Object.assign(new Error((data && data.error) || t('error.request', { status: res.status })),
    { status: res.status, code: data && data.code, data: data || {} });
  if (res.status === 401 && session.user && hooks.onUnauthorized) {
    err.sessionExpired = true;
    hooks.onUnauthorized();
  }
  return err;
}
async function api(method, path, body) {
  const res = await apiRaw(method, path, body);
  if (!res.ok) throw await failFrom(res);
  if (res.status === 204) return null;
  try { return await res.json(); } catch { return null; }
}
/** 请求一个文件并触发浏览器下载。 */
async function apiDownload(method, path, body, fallbackName) {
  const res = await apiRaw(method, path, body);
  if (!res.ok) throw await failFrom(res);
  const blob = await res.blob();
  let name = fallbackName || 'download';
  const m = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get('Content-Disposition') || '');
  if (m) { try { name = decodeURIComponent(m[1]); } catch { /* 用回退名 */ } }
  saveBlob(blob, name);
  return { truncated: res.headers.get('X-Export-Truncated') === '1', rows: res.headers.get('X-Export-Rows') };
}
function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name, class: 'hidden' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
/** 轮询后台任务直到结束；onProgress 用来更新进度条。 */
async function pollJob(job, onProgress) {
  let cur = job;
  for (;;) {
    if (onProgress) onProgress(cur);
    if (cur.state === 'done') return cur.result;
    if (cur.state === 'error') throw Object.assign(new Error(cur.error || t('error.request', { status: '' })), { code: cur.code });
    await new Promise((r) => setTimeout(r, 500));
    cur = (await api('GET', '/api/jobs/' + cur.id)).job;
  }
}

// ---------- 提示 ----------
let toastTimer;
function toast(msg, kind) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast' + (kind === 'error' ? ' toast-error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), kind === 'error' ? 7000 : 3500);
}
function report(err) {
  if (err && err.sessionExpired) return; // 登录页已经说明了原因
  toast((err && err.message) || String(err), 'error');
}
/** 请求进行期间禁用按钮，防止重复提交；出错统一提示。 */
async function busy(button, fn) {
  if (button && button.disabled) return undefined;
  if (button) button.disabled = true;
  try { return await fn(); } catch (err) { report(err); return undefined; } finally { if (button) button.disabled = false; }
}

// ---------- 对话框 ----------
function modal(title, bodyNodes, actions, opts) {
  const root = $('#modal-root');
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); if (opener && opener.focus) opener.focus(); };
  const opener = document.activeElement;
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const box = h('div', { class: 'modal' + (opts && opts.wide ? ' modal-wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'modal-head' }, h('h2', null, title),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('action.close'), onclick: close }, '×')),
    h('div', { class: 'modal-body' }, bodyNodes),
    h('div', { class: 'modal-foot' }, (actions || []).map((a) => h('button', {
      type: 'button', class: 'btn' + (a.primary ? ' btn-primary' : '') + (a.danger ? ' btn-danger' : ''),
      onclick: async (e) => {
        // run() 返回 false 或抛出异常时保持对话框打开
        const b = e.currentTarget;
        if (b.disabled) return;
        b.disabled = true;
        try { const r = a.run ? await a.run() : undefined; if (r !== false) close(); } catch (err) { report(err); } finally { b.disabled = false; }
      },
    }, a.label))));
  const overlay = h('div', { class: 'overlay', onmousedown: (e) => { if (e.target === overlay) close(); } }, box);
  root.append(overlay);
  document.addEventListener('keydown', onKey);
  const first = box.querySelector('input, textarea, select, button.btn-primary');
  if (first) first.focus();
  return { close, box };
}
/** 确认对话框，返回 Promise<boolean>。 */
function confirmBox(message, okLabel, danger) {
  return new Promise((resolve) => {
    let done = false;
    const m = modal(t('action.confirm'), [h('p', null, message)], [
      { label: t('action.cancel'), run: () => { done = true; resolve(false); return true; } },
      { label: okLabel || t('action.ok'), primary: !danger, danger, run: () => { done = true; resolve(true); return true; } },
    ]);
    const obs = new MutationObserver(() => { if (!m.box.isConnected) { obs.disconnect(); if (!done) resolve(false); } });
    obs.observe($('#modal-root'), { childList: true });
  });
}

// ---------- 表单小件 ----------
function field(label, control, hint) {
  const id = control.id || ('f' + Math.random().toString(36).slice(2, 9));
  control.id = id;
  return h('div', { class: 'field' }, h('label', { for: id }, label), control, hint ? h('p', { class: 'hint' }, hint) : null);
}
function select(options, value, props) {
  const el = h('select', props || null, options.map((o) => h('option', { value: o.value }, o.label)));
  if (value != null) el.value = String(value);
  return el;
}
function visibilitySelect(value) {
  return select(['private', 'viewer', 'editor'].map((v) => ({ value: v, label: t('vis.' + v) })), value || 'private');
}

// ---------- 通用数据表 ----------
const NUMERIC_TYPES = ['integer', 'real'];
function cellText(v, col) {
  if (v == null) return '';
  if (typeof v === 'number') return fmtNum(v, 6);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (col && col.type === 'boolean') return v === 1 ? t('common.yes') : v === 0 ? t('common.no') : String(v);
  return String(v);
}
/** columns: [{label|name, type, role}]；rows: 二维数组。opts.onSort(colIndex)、opts.sorted {index, desc}。 */
function dataTable(columns, rows, opts) {
  opts = opts || {};
  const head = h('tr', null, columns.map((c, i) => {
    const numeric = NUMERIC_TYPES.includes(c.type) || c.role === 'measure';
    const th = h('th', { class: numeric ? 'num' : '', scope: 'col' }, c.label != null ? c.label : c.name);
    if (opts.onSort) {
      th.classList.add('sortable');
      th.tabIndex = 0;
      th.setAttribute('role', 'button');
      const go = () => opts.onSort(i);
      th.addEventListener('click', go);
      th.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
      if (opts.sorted && opts.sorted.index === i) th.append(opts.sorted.desc ? ' ▼' : ' ▲');
    }
    return th;
  }));
  const body = h('tbody', null, rows.map((r) => h('tr', null, r.map((v, i) => {
    const c = columns[i] || {};
    const td = h('td', { class: typeof v === 'number' ? 'num' : '' }, cellText(v, c));
    if (v == null) td.classList.add('null');
    return td;
  }))));
  const table = h('table', { class: 'data' }, h('thead', null, head), body);
  if (!rows.length) return h('div', { class: 'table-wrap' }, table, h('p', { class: 'empty' }, opts.empty || t('common.no_rows')));
  return h('div', { class: 'table-wrap' }, table);
}

function debounce(fn, ms) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}
function pageHeader(title, ...actions) {
  return h('div', { class: 'page-head' }, h('h1', null, title), h('div', { class: 'actions' }, actions));
}
function badge(text, kind) { return h('span', { class: 'badge' + (kind ? ' badge-' + kind : '') }, text); }
function canEdit() { return session.user && (session.user.role === 'editor' || session.user.role === 'admin'); }
function isAdmin() { return session.user && session.user.role === 'admin'; }
function loading() { return h('p', { class: 'loading', role: 'status' }, t('common.loading')); }

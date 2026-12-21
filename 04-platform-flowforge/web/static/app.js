'use strict';
/*
 * FlowForge 前端：原生 JS 单页应用。
 * 安全约定：所有来自服务端的内容（工作流名称、任务 id、参数、日志……）一律通过 textContent / 文本节点写入，
 * 全文件不使用任何把字符串解析成 HTML 的接口，也不拼接 HTML；SVG 用 createElementNS 构造。令牌只放在 Authorization 头里，
 * 实时事件用 fetch 流式读取，因此令牌不会出现在任何 URL 中。
 */
const t = I18N.t;
const LOCALES = { zh: 'zh-CN', ja: 'ja-JP', en: 'en-US' };
const SVG_NS = 'http://www.w3.org/2000/svg';
const RUN_STATUSES = ['queued', 'running', 'success', 'failed', 'timeout', 'cancelled', 'interrupted'];
const TRIGGERS = ['manual', 'schedule', 'catchup', 'retry'];
const ACTIVE = new Set(['queued', 'running', 'pending', 'retrying']);
const PAGE_SIZE = 25;
const LOG_TAIL_BYTES = 256 * 1024;   // 打开日志时先加载的末尾字节数
const LOG_MAX_CHARS = 2000000;       // 日志窗口里最多保留的字符数，超出后丢弃最早的部分
const LOG_KEEP_CHARS = 1500000;

const $ = (sel) => document.querySelector(sel);
const state = {
  token: sessionStorage.getItem('ff_token') || localStorage.getItem('ff_token') || '',
  signedIn: false,
  view: null,         // 当前视图对象
  viewSeq: 0,
  streamCtl: null,
  streamBackoff: 1000,
  streamTimer: null,
  live: false,
  pollTimer: null,
  refreshTimer: null,
};

/** 创建元素：h('div', {class: 'x', onclick}, child, '文本')。字符串子节点是文本节点，不会被当作 HTML。 */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'role' || k === 'for' || k === 'tabindex' || k === 'colspan' || k.startsWith('aria-') || k.startsWith('data-')) el.setAttribute(k, v);
    else el[k] = v;
  }
  el.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return el;
}
/** 创建 SVG 元素。 */
function s(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  el.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return el;
}

// ---------- 格式化 ----------
function fmtTime(iso, timeZone) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const opts = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
  if (timeZone) opts.timeZone = timeZone;
  try {
    return d.toLocaleString(LOCALES[I18N.lang], opts);
  } catch {
    delete opts.timeZone; // 浏览器不认识这个时区名时退回本地时区
    return d.toLocaleString(LOCALES[I18N.lang], opts);
  }
}
/** 调度时间按工作流声明的时区显示并标注时区名；没有声明时按浏览器时区。 */
function fmtScheduled(iso, timeZone) {
  if (!timeZone) return fmtTime(iso);
  return `${fmtTime(iso, timeZone)} (${timeZone})`;
}
function fmtDuration(ms) {
  if (ms == null || ms < 0) return '—';
  if (ms < 1000) return `${ms} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)} s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} min ${Math.floor(sec % 60)} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}
function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
/** 相对时间：“5 分钟后”“2 小时前”。 */
function fmtRelative(iso) {
  const diff = new Date(iso).getTime() - Date.now();
  const abs = Math.abs(diff);
  let n; let unit;
  if (abs < 60000) { n = Math.round(abs / 1000); unit = 'second'; }
  else if (abs < 3600000) { n = Math.round(abs / 60000); unit = 'minute'; }
  else if (abs < 86400000) { n = Math.round(abs / 3600000); unit = 'hour'; }
  else { n = Math.round(abs / 86400000); unit = 'day'; }
  try {
    return new Intl.RelativeTimeFormat(LOCALES[I18N.lang], { numeric: 'always' }).format(diff < 0 ? -n : n, unit);
  } catch {
    return '';
  }
}
/** 运行耗时：进行中的按开始时间实时计算。 */
function runDuration(run) {
  if (run.finished_at || !run.started_at) return fmtDuration(run.duration_ms);
  return fmtDuration(Math.max(0, Date.now() - new Date(run.started_at).getTime()));
}
function badge(status) {
  return h('span', { class: `badge st-${status}` }, t('status.' + status));
}

// ---------- 提示 ----------
function setOffline(off) { $('#offline').classList.toggle('hidden', !off); }
let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 5000);
}
function report(err) { if (!err.sessionExpired) toast(err.message); }
/** 请求进行期间禁用按钮，防止重复提交。 */
async function busy(button, fn) {
  if (button.disabled) return;
  button.disabled = true;
  try { await fn(); } catch (err) { report(err); } finally { button.disabled = false; }
}
function confirmDialog(title, text, yesLabel) {
  return new Promise((resolve) => {
    const dlg = $('#confirm-dialog');
    $('#confirm-title').textContent = title;
    $('#confirm-text').textContent = text;
    const yes = $('#confirm-yes');
    const no = $('#confirm-no');
    yes.textContent = yesLabel;
    let answer = false;
    const onYes = () => { answer = true; dlg.close(); };
    const onNo = () => dlg.close();
    const onClose = () => {
      yes.removeEventListener('click', onYes);
      no.removeEventListener('click', onNo);
      dlg.removeEventListener('close', onClose);
      resolve(answer);
    };
    yes.addEventListener('click', onYes);
    no.addEventListener('click', onNo);
    dlg.addEventListener('close', onClose);
    dlg.showModal();
    no.focus();
  });
}

// ---------- 接口 ----------
function authHeaders() {
  return { Authorization: 'Bearer ' + state.token, 'Accept-Language': I18N.lang };
}
async function rawFetch(method, path, body, signal) {
  let res;
  try {
    res = await fetch('/api' + path, {
      method,
      headers: { ...authHeaders(), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (err) {
    if (signal && signal.aborted) throw err;
    setOffline(true);
    throw Object.assign(new Error(t('error.network')), { network: true });
  }
  setOffline(false);
  return res;
}
async function api(method, path, body) {
  const res = await rawFetch(method, path, body);
  let data = null;
  try { data = await res.json(); } catch { data = null; } // 反向代理的错误页等非 JSON 响应
  if (res.ok) return data;
  const err = Object.assign(new Error((data && data.error) || t('error.request', { status: res.status })), { status: res.status, code: data && data.code });
  if (res.status === 401 && state.signedIn) {
    err.sessionExpired = true;
    signOut(t('login.expired'));
  }
  throw err;
}

// ---------- 登录 ----------
function showLogin(message) {
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  $('#login-error').textContent = message || '';
  $('#login-token').value = '';
  $('#login-token').focus();
}
function signOut(message) {
  state.signedIn = false;
  state.token = '';
  sessionStorage.removeItem('ff_token');
  localStorage.removeItem('ff_token');
  stopStream();
  clearInterval(state.pollTimer);
  if (state.view && state.view.destroy) state.view.destroy();
  state.view = null;
  $('#main').replaceChildren();
  for (const dlg of document.querySelectorAll('dialog[open]')) dlg.close();
  showLogin(message);
}
async function trySignIn(token, remember) {
  state.token = token;
  const res = await rawFetch('GET', '/version');
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    state.token = '';
    throw Object.assign(new Error((data && data.error) || t('error.request', { status: res.status })), { status: res.status });
  }
  sessionStorage.setItem('ff_token', token);
  if (remember) localStorage.setItem('ff_token', token); else localStorage.removeItem('ff_token');
  state.signedIn = true;
  $('#version').textContent = `FlowForge ${data.version}`;
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  startStream();
  clearInterval(state.pollTimer);
  // 实时连接断开期间退回到轮询
  state.pollTimer = setInterval(() => { if (!state.live && state.view) scheduleRefresh(0); }, 5000);
  route();
}
$('#login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = $('#login-submit');
  const token = $('#login-token').value.trim();
  if (!token || btn.disabled) return;
  btn.disabled = true;
  $('#login-error').textContent = '';
  try {
    await trySignIn(token, $('#login-remember').checked);
  } catch (err) {
    $('#login-error').textContent = err.message;
    $('#login-token').focus();
  } finally {
    btn.disabled = false;
  }
});
$('#logout').addEventListener('click', () => signOut(''));

// ---------- 实时事件（fetch 流式读取 SSE） ----------
function setLive(on) {
  state.live = on;
  const el = $('#live');
  el.classList.toggle('on', on);
  el.classList.toggle('off', !on);
  $('#live-text').textContent = t(on ? 'live.on' : 'live.off');
}
/** 解析 SSE 字节流，逐个事件回调。 */
async function readSSE(body, onEvent) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = 'message';
      const data = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (!data.length) continue; // 注释行（心跳）
      let parsed = null;
      try { parsed = JSON.parse(data.join('\n')); } catch { continue; }
      onEvent(event, parsed);
    }
  }
}
function stopStream() {
  clearTimeout(state.streamTimer);
  if (state.streamCtl) state.streamCtl.abort();
  state.streamCtl = null;
  setLive(false);
}
async function startStream() {
  stopStream();
  const ctl = new AbortController();
  state.streamCtl = ctl;
  try {
    const res = await fetch('/api/events', { headers: authHeaders(), signal: ctl.signal });
    if (res.status === 401) { signOut(t('login.expired')); return; }
    if (!res.ok || !res.body) throw new Error('stream');
    setOffline(false);
    setLive(true);
    const reconnected = state.streamBackoff > 1000;
    state.streamBackoff = 1000;
    if (reconnected) scheduleRefresh(0); // 断线期间可能错过事件
    await readSSE(res.body, onServerEvent);
  } catch {
    /* 断线或被中止，下面统一处理 */
  }
  if (ctl.signal.aborted || state.streamCtl !== ctl) return;
  setLive(false);
  state.streamBackoff = Math.min(state.streamBackoff * 2, 10000);
  state.streamTimer = setTimeout(startStream, state.streamBackoff);
}
function onServerEvent(event, data) {
  const view = state.view;
  if (!view) return;
  if (event === 'run') {
    if (view.onRun && view.onRun(data)) return; // 视图自己就地更新了
    scheduleRefresh(400);
  } else if (event === 'workflows' || event === 'resync') {
    scheduleRefresh(200);
  }
}
/** 合并短时间内的多次刷新请求。 */
function scheduleRefresh(delay) {
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(() => {
    if (state.view && state.view.refresh && state.signedIn) state.view.refresh(true);
  }, delay);
}

// ---------- 视图框架 ----------
/** 重新渲染一个容器并尽量保住键盘焦点（按 data-fk 找回原来的元素）和输入框里的光标位置。 */
function renderInto(container, nodes) {
  const active = document.activeElement;
  const key = active && container.contains(active) ? active.getAttribute('data-fk') : null;
  let caret = null;
  if (key && active.tagName === 'INPUT') {
    try { caret = [active.selectionStart, active.selectionEnd]; } catch { caret = null; }
  }
  container.replaceChildren(...nodes.flat(Infinity).filter(Boolean));
  if (key) {
    for (const el of container.querySelectorAll('[data-fk]')) {
      if (el.getAttribute('data-fk') !== key) continue;
      el.focus({ preventScroll: true });
      if (caret && caret[0] != null) { try { el.setSelectionRange(caret[0], caret[1]); } catch { /* 该类型的输入框不支持 */ } }
      break;
    }
  }
}
/*
 * 鼠标 / 手指按下期间不重绘：一次点击需要在同一个元素上按下再抬起，
 * 如果实时更新恰好在这中间把按钮换成了新的元素，这次点击就丢了。
 */
let pointerHeld = false;
let deferredRender = null;
document.addEventListener('pointerdown', () => { pointerHeld = true; }, true);
function releasePointer() {
  pointerHeld = false;
  if (deferredRender) {
    const fn = deferredRender;
    deferredRender = null;
    setTimeout(fn, 0);
  }
}
document.addEventListener('pointerup', releasePointer, true);
document.addEventListener('pointercancel', releasePointer, true);
function whenPointerFree(fn) {
  if (pointerHeld) deferredRender = fn; else fn();
}
function loadingNode() { return h('p', { class: 'loading', role: 'status' }, t('common.loading')); }
function errorNode(err, retry) {
  return h('div', { class: 'view-error', role: 'alert' },
    h('p', {}, t('error.load_failed', { detail: err.message })),
    h('button', { type: 'button', onclick: retry }, t('action.reload')));
}
/**
 * 定义视图：load() 取数据，render(data) 返回节点数组。
 * 首次加载显示“加载中”，失败显示可重试的错误；后台刷新失败时保留旧内容。
 * 如果视图提供了 update(data)：render 只在第一次调用（搭好筛选栏等骨架，并返回 anchor 元素所在的节点），
 * 之后的数据变化只调用 update 更新内容区。这样筛选栏里正在操作的下拉框、输入框不会被重建。
 */
function makeView(def) {
  const view = {
    data: null,
    seq: 0,
    anchor: null, // 骨架里的一个元素；它还挂在页面上就说明骨架没有被“加载中 / 错误”替换掉
    async refresh(background) {
      const main = $('#main');
      const seq = ++view.seq;
      if (!background || view.data == null) renderInto(main, [loadingNode()]);
      try {
        const data = await def.load();
        if (seq !== view.seq || state.view !== view) return; // 已经有更新的请求或已切换视图
        view.data = data;
        if (background) whenPointerFree(() => view.render()); else view.render();
      } catch (err) {
        if (seq !== view.seq || state.view !== view || err.sessionExpired) return;
        if (view.data == null) renderInto(main, [errorNode(err, () => view.refresh(false))]);
      }
    },
    render() {
      if (state.view !== view || view.data == null) return;
      const main = $('#main');
      if (def.update && view.anchor && main.contains(view.anchor)) {
        def.update(view.data, view);
      } else {
        renderInto(main, def.render(view.data, view));
        if (def.update) def.update(view.data, view);
      }
      document.title = (def.title ? def.title(view.data) + ' · ' : '') + 'FlowForge';
    },
    onRun: def.onRun ? (run) => def.onRun(run, view) : null,
    destroy: def.destroy || null,
    tick: def.tick || null,
  };
  return view;
}
function parseHash() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path, query = ''] = raw.split('?');
  const parts = path.split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  return { parts, query: new URLSearchParams(query) };
}
function route() {
  if (!state.signedIn) return;
  const { parts, query } = parseHash();
  if (state.view && state.view.destroy) state.view.destroy();
  let view; let nav;
  if (parts.length === 0) { view = dashboardView(); nav = 'dashboard'; }
  else if (parts[0] === 'workflows' && parts.length === 1) { view = workflowsView(); nav = 'workflows'; }
  else if (parts[0] === 'workflows' && parts.length === 2) { view = workflowView(parts[1]); nav = 'workflows'; }
  else if (parts[0] === 'runs' && parts.length === 1) { view = runsView(query); nav = 'runs'; }
  else if (parts[0] === 'runs' && parts.length === 2) { view = runView(parts[1], query.get('task')); nav = 'runs'; }
  else { view = notFoundView(); nav = ''; }
  for (const a of document.querySelectorAll('nav a[data-nav]')) {
    if (a.dataset.nav === nav) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  state.view = view;
  view.refresh(false);
}
window.addEventListener('hashchange', route);
// 每秒更新进行中的耗时显示
setInterval(() => { if (state.view && state.view.tick) state.view.tick(); }, 1000);

function notFoundView() {
  return makeView({
    load: async () => ({}),
    render: () => [h('div', { class: 'card' }, h('h1', {}, t('notfound.title')), h('p', {}, h('a', { href: '#/' }, t('notfound.back'))))],
  });
}

// ---------- 通用片段 ----------
function runsTable(runs, opts = {}) {
  if (!runs.length) return h('p', { class: 'empty' }, opts.empty || t('runs.empty'));
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {},
      h('th', {}, t('col.run')),
      !opts.hideWorkflow && h('th', {}, t('col.workflow')),
      h('th', {}, t('col.status')),
      h('th', {}, t('col.trigger')),
      h('th', {}, t('col.created')),
      h('th', {}, t('col.duration')),
      h('th', {}, t('col.tasks')))),
    h('tbody', {}, runs.map((r) => h('tr', {},
      h('td', { class: 'mono' }, h('a', { href: `#/runs/${encodeURIComponent(r.id)}`, 'data-fk': 'run:' + r.id }, r.id)),
      !opts.hideWorkflow && h('td', {}, h('a', { href: `#/workflows/${encodeURIComponent(r.workflow_id)}` }, r.workflow_name || r.workflow_id)),
      h('td', { class: 'nowrap' }, badge(r.status)),
      h('td', { class: 'nowrap' }, t('trigger.' + r.trigger)),
      h('td', { class: 'nowrap' }, fmtTime(r.created_at)),
      h('td', { class: 'nowrap', 'data-run-duration': r.id }, runDuration(r)),
      h('td', { class: 'nowrap' }, taskCountsText(r)))))));
}
function taskCountsText(r) {
  const c = r.task_counts || {};
  const done = (c.success || 0);
  const bad = (c.failed || 0) + (c.timeout || 0);
  let text = `${done}/${r.task_count}`;
  if (bad) text += ` · ${t('runs.failed_tasks', { n: bad })}`;
  return text;
}
function loadErrorsCard(errors) {
  if (!errors || !errors.length) return null;
  return h('section', { class: 'card', role: 'alert' },
    h('h2', {}, t('workflows.load_errors', { n: errors.length })),
    errors.map((fe) => h('div', {},
      h('strong', { class: 'mono' }, fe.file),
      fe.kept_previous && h('span', { class: 'muted' }, ' — ' + t('workflows.kept_previous')),
      h('ul', { class: 'issues' }, fe.issues.map((i) => h('li', {}, i.message))))));
}

// ---------- 触发对话框 ----------
function openTrigger(wf) {
  const dlg = $('#trigger-dialog');
  $('#trigger-title').textContent = t('trigger.title', { name: wf.name });
  $('#trigger-desc').textContent = wf.params.length ? t('trigger.with_params') : t('trigger.no_params');
  $('#trigger-error').textContent = '';
  const box = $('#trigger-params');
  box.replaceChildren(...wf.params.map((p) => h('label', {},
    h('span', { class: 'mono' }, p.name + (p.required ? ' *' : '')),
    p.description && h('span', { class: 'desc' }, p.description),
    h('input', { type: 'text', name: p.name, value: p.default || '', required: !!p.required, maxLength: 4096, spellcheck: false, autocomplete: 'off' }))));
  const form = $('#trigger-form');
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const params = {};
    for (const input of box.querySelectorAll('input')) params[input.name] = input.value;
    const btn = $('#trigger-submit');
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const res = await api('POST', `/workflows/${encodeURIComponent(wf.id)}/trigger`, { params });
      dlg.close();
      toast(t('trigger.done', { id: res.run.id }));
      location.hash = `#/runs/${encodeURIComponent(res.run.id)}`;
    } catch (err) {
      if (!err.sessionExpired) $('#trigger-error').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  };
  dlg.showModal();
  const first = box.querySelector('input');
  (first || $('#trigger-submit')).focus();
}
$('#trigger-cancel').addEventListener('click', () => $('#trigger-dialog').close());

async function togglePause(wf, button, after) {
  await busy(button, async () => {
    await api('POST', `/workflows/${encodeURIComponent(wf.id)}/${wf.paused ? 'resume' : 'pause'}`);
    toast(t(wf.paused ? 'workflows.resumed' : 'workflows.paused_done', { name: wf.name }));
    await after();
  });
}

// ---------- 仪表盘 ----------
function dashboardView() {
  return makeView({
    title: () => t('nav.dashboard'),
    load: async () => {
      const [stats, runs, wfs] = await Promise.all([api('GET', '/stats'), api('GET', '/runs?limit=10'), api('GET', '/workflows')]);
      return { stats, runs: runs.runs, errors: wfs.errors };
    },
    render: ({ stats, runs, errors }) => {
      const rate = (p) => (p.success_rate < 0 ? '—' : `${Math.round(p.success_rate * 100)}%`);
      const stat = (num, label, href) => h('div', { class: 'stat' },
        h('div', { class: 'num' }, href ? h('a', { href }, String(num)) : String(num)),
        h('div', { class: 'label' }, label));
      return [
        h('div', { class: 'page-head' }, h('div', { class: 'titles' }, h('h1', {}, t('nav.dashboard')))),
        !stats.storage_ok && h('div', { class: 'view-error', role: 'alert' }, t('dashboard.storage_degraded')),
        loadErrorsCard(errors),
        h('div', { class: 'grid' },
          stat(stats.workflows.total, t('dashboard.workflows'), '#/workflows'),
          stat(stats.runs.active, t('dashboard.active'), '#/runs?status=running'),
          stat(stats.runs.queued, t('dashboard.queued'), '#/runs?status=queued'),
          stat(rate(stats.last_24h), t('dashboard.rate_24h')),
          stat(rate(stats.last_7d), t('dashboard.rate_7d')),
          stat(stats.last_24h.failed, t('dashboard.failed_24h'), '#/runs?status=failed')),
        h('div', { class: 'two-col' },
          h('div', {},
            h('section', { class: 'card' }, h('h2', {}, t('dashboard.recent')), runsTable(runs, { empty: t('dashboard.no_runs') })),
            h('section', { class: 'card' }, h('h2', {}, t('dashboard.daily')), dailyChart(stats.daily))),
          h('section', { class: 'card' },
            h('h2', {}, t('dashboard.upcoming')),
            stats.upcoming.length
              ? h('ul', { class: 'plain' }, stats.upcoming.map((u) => h('li', {},
                h('a', { href: `#/workflows/${encodeURIComponent(u.workflow_id)}` }, u.workflow_name),
                h('div', { class: 'muted' }, `${fmtScheduled(u.at, u.timezone)} · ${fmtRelative(u.at)}`))))
              : h('p', { class: 'empty' }, t('dashboard.no_upcoming')))),
      ];
    },
    tick: tickDurations,
  });
}
function tickDurations() {
  const view = state.view;
  if (!view || !view.data) return;
  const runs = view.data.runs || (view.data.run ? [view.data.run] : []);
  for (const r of runs) {
    if (r.finished_at || !r.started_at) continue;
    for (const el of document.querySelectorAll(`[data-run-duration="${CSS.escape(r.id)}"]`)) el.textContent = runDuration(r);
  }
}
/** 最近 14 天成功 / 失败的堆叠柱状图（纯 SVG）。 */
function dailyChart(days) {
  const W = 560; const H = 120; const pad = 18;
  const max = Math.max(1, ...days.map((d) => d.success + d.failed));
  const bw = (W - pad * 2) / days.length;
  const scale = (H - pad * 2) / max;
  const svg = s('svg', { class: 'chart', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': t('dashboard.daily') });
  svg.append(s('line', { class: 'axis', x1: pad, y1: H - pad, x2: W - pad, y2: H - pad }));
  days.forEach((d, i) => {
    const x = pad + i * bw + bw * 0.15;
    const w = bw * 0.7;
    const hs = d.success * scale; const hf = d.failed * scale;
    const g = s('g', {});
    g.append(s('title', {}, `${d.date}: ${t('status.success')} ${d.success}, ${t('status.failed')} ${d.failed}`));
    if (hs > 0) g.append(s('rect', { class: 'bar-ok', x, y: H - pad - hs, width: w, height: hs }));
    if (hf > 0) g.append(s('rect', { class: 'bar-fail', x, y: H - pad - hs - hf, width: w, height: hf }));
    g.append(s('rect', { x, y: pad, width: w, height: H - pad * 2, fill: 'transparent' }));
    if (i % 2 === 1 || i === days.length - 1) g.append(s('text', { x: x + w / 2, y: H - 5, 'text-anchor': 'middle' }, d.date.slice(5)));
    svg.append(g);
  });
  return h('div', {}, svg, h('div', { class: 'legend' },
    h('span', {}, h('span', { class: 'sw ok' }), t('status.success')),
    h('span', {}, h('span', { class: 'sw fail' }), t('dashboard.not_success'))));
}

// ---------- 工作流列表 ----------
const wfFilter = { q: '', kind: 'all' };
function workflowsView() {
  const errorsBox = h('div', {});
  const body = h('div', {});
  const view = makeView({
    title: () => t('nav.workflows'),
    load: () => api('GET', '/workflows'),
    render: () => {
      view.anchor = body;
      return [
        h('div', { class: 'page-head' }, h('div', { class: 'titles' }, h('h1', {}, t('nav.workflows')), h('p', { class: 'muted' }, t('workflows.hint')))),
        errorsBox,
        h('section', { class: 'card' },
          h('div', { class: 'filters' },
            h('label', {}, t('filter.search'), h('input', { type: 'search', value: wfFilter.q, 'data-fk': 'wf-q', placeholder: t('filter.search_ph'), maxLength: 100, oninput: (ev) => { wfFilter.q = ev.target.value; view.render(); } })),
            h('label', {}, t('filter.show'), h('select', { 'data-fk': 'wf-kind', onchange: (ev) => { wfFilter.kind = ev.target.value; view.render(); } },
              ['all', 'scheduled', 'paused', 'failing'].map((k) => h('option', { value: k, selected: wfFilter.kind === k }, t('filter.kind.' + k)))))),
          body),
      ];
    },
    update: (data) => {
      renderInto(errorsBox, [loadErrorsCard(data.errors)]);
      const q = wfFilter.q.trim().toLowerCase();
      const list = data.workflows.filter((w) => {
        if (q && !w.id.toLowerCase().includes(q) && !(w.name || '').toLowerCase().includes(q)) return false;
        if (wfFilter.kind === 'scheduled') return !!w.schedule;
        if (wfFilter.kind === 'paused') return w.paused;
        if (wfFilter.kind === 'failing') return w.last_run && !['success', 'running', 'queued'].includes(w.last_run.status);
        return true;
      });
      renderInto(body, [!data.workflows.length
        ? h('p', { class: 'empty' }, t('workflows.empty'))
        : !list.length ? h('p', { class: 'empty' }, t('workflows.no_match'))
        : h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {},
            h('th', {}, t('col.workflow')), h('th', {}, t('col.schedule')), h('th', {}, t('col.next')),
            h('th', {}, t('col.last')), h('th', {}, t('col.actions')))),
          h('tbody', {}, list.map((w) => h('tr', {},
            h('td', {},
              h('a', { href: `#/workflows/${encodeURIComponent(w.id)}`, 'data-fk': 'wf:' + w.id }, w.name),
              h('div', { class: 'muted mono' }, w.id)),
            h('td', {}, w.schedule
              ? [h('code', {}, w.schedule), w.timezone && h('div', { class: 'muted' }, w.timezone)]
              : h('span', { class: 'muted' }, t('workflows.manual_only'))),
            h('td', {}, !w.schedule ? '—' : w.paused ? h('span', { class: 'badge st-paused' }, t('workflows.paused'))
              : (w.next_runs && w.next_runs[0]) ? [fmtScheduled(w.next_runs[0], w.timezone), h('div', { class: 'muted' }, fmtRelative(w.next_runs[0]))] : '—'),
            h('td', {}, w.last_run
              ? [h('a', { href: `#/runs/${encodeURIComponent(w.last_run.id)}` }, badge(w.last_run.status)), h('div', { class: 'muted' }, fmtRelative(w.last_run.created_at))]
              : h('span', { class: 'muted' }, t('workflows.never_run'))),
            h('td', { class: 'actions' },
              h('button', { type: 'button', class: 'small primary', 'data-fk': 'trig:' + w.id, onclick: () => openTrigger(w) }, t('action.trigger')),
              w.schedule && h('button', { type: 'button', class: 'small', 'data-fk': 'pause:' + w.id, onclick: (ev) => togglePause(w, ev.currentTarget, () => view.refresh(true)) },
                t(w.paused ? 'action.resume' : 'action.pause'))))))))]);
    },
  });
  return view;
}

// ---------- DAG ----------
/**
 * 分层布局：层号 = 到根的最长路径；跨多层的边插入虚拟节点，层内按上游的平均位置排序以减少交叉。
 * tasks: [{id, name, type, depends_on}]；statuses: id → 状态；onSelect 存在时节点可聚焦、可点击。
 */
function renderDag(tasks, statuses, selected, onSelect) {
  const NW = 172; const NH = 46; const HG = 60; const VG = 18; const PAD = 14;
  const byId = new Map(tasks.map((x) => [x.id, x]));
  const layer = new Map();
  const depth = (id, seen) => {
    if (layer.has(id)) return layer.get(id);
    if (seen.has(id)) return 0; // 定义已保证无环，这里只是防御
    seen.add(id);
    let d = 0;
    for (const dep of byId.get(id).depends_on || []) if (byId.has(dep)) d = Math.max(d, depth(dep, seen) + 1);
    layer.set(id, d);
    return d;
  };
  tasks.forEach((x) => depth(x.id, new Set()));
  const layers = [];
  const pos = new Map(); // key → {layer, order, real}
  tasks.forEach((x) => {
    const l = layer.get(x.id);
    (layers[l] = layers[l] || []).push({ key: x.id, real: true, parents: [] });
  });
  // 边与虚拟节点
  const edges = [];
  let dummy = 0;
  for (const x of tasks) {
    for (const dep of x.depends_on || []) {
      if (!byId.has(dep)) continue;
      const chain = [dep];
      for (let l = layer.get(dep) + 1; l < layer.get(x.id); l++) {
        const key = `\u0000d${dummy++}`;
        layers[l].push({ key, real: false, parents: [chain[chain.length - 1]] });
        chain.push(key);
      }
      chain.push(x.id);
      edges.push(chain);
    }
  }
  for (const l of layers) for (const n of l) if (n.real) n.parents = (byId.get(n.key).depends_on || []).filter((d) => byId.has(d));
  // 逐层按上游重心排序
  const order = new Map();
  layers.forEach((l, li) => {
    if (li > 0) {
      l.forEach((n, i) => {
        const ps = n.parents.map((p) => order.get(p)).filter((v) => v != null);
        n.bary = ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : i;
        n.idx = i;
      });
      l.sort((a, b) => a.bary - b.bary || a.idx - b.idx);
    }
    l.forEach((n, i) => order.set(n.key, i));
  });
  const maxRows = Math.max(...layers.map((l) => l.length));
  const width = PAD * 2 + layers.length * NW + (layers.length - 1) * HG;
  const height = PAD * 2 + maxRows * NH + (maxRows - 1) * VG;
  layers.forEach((l, li) => {
    const total = l.length * NH + (l.length - 1) * VG;
    const top = (height - total) / 2;
    l.forEach((n, i) => pos.set(n.key, { x: PAD + li * (NW + HG), y: top + i * (NH + VG), real: n.real }));
  });
  const svg = s('svg', { class: 'dag', width, height, viewBox: `0 0 ${width} ${height}`, role: 'group', 'aria-label': t('dag.label') });
  svg.append(s('defs', {}, s('marker', { id: 'arrow', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: 'auto' },
    s('path', { class: 'arrow', d: 'M0,0 L8,4 L0,8 z' }))));
  for (const chain of edges) {
    let d = '';
    for (let i = 0; i < chain.length - 1; i++) {
      const a = pos.get(chain[i]); const b = pos.get(chain[i + 1]);
      const x1 = a.x + NW; const y1 = a.y + NH / 2;
      const x2 = b.x; const y2 = b.y + NH / 2;
      const mx = (x1 + x2) / 2;
      if (i === 0) d += `M${x1},${y1}`;
      d += ` C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
      if (!b.real) d += ` L${b.x + NW},${y2}`; // 虚拟节点：水平穿过这一层
    }
    svg.append(s('path', { class: 'edge', d, 'marker-end': 'url(#arrow)' }));
  }
  const clipText = (text, n) => (text.length > n ? text.slice(0, n - 1) + '…' : text);
  for (const x of tasks) {
    const p = pos.get(x.id);
    const st = (statuses && statuses[x.id]) || 'none';
    const label = `${x.id} — ${st === 'none' ? t('dag.not_run') : t('status.' + st)}`;
    const g = s('g', {
      class: `node st-${st}${selected === x.id ? ' selected' : ''}`, transform: `translate(${p.x},${p.y})`,
      'data-task': x.id, 'data-fk': 'node:' + x.id, 'aria-label': label,
    });
    if (onSelect) {
      g.setAttribute('tabindex', '0');
      g.setAttribute('role', 'button');
      g.setAttribute('aria-pressed', selected === x.id ? 'true' : 'false');
      g.addEventListener('click', () => onSelect(x.id));
      g.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onSelect(x.id); } });
    } else {
      g.setAttribute('role', 'img');
    }
    g.append(
      s('title', {}, `${x.id}${x.name ? ' · ' + x.name : ''} — ${st === 'none' ? t('dag.not_run') : t('status.' + st)}`),
      s('rect', { class: 'box', width: NW, height: NH, rx: 7 }),
      s('rect', { class: 'stripe', width: 6, height: NH, rx: 3 }),
      s('text', { x: 14, y: 19 }, clipText(x.id, 21)),
      s('text', { class: 'sub', x: 14, y: 35 }, clipText(`${x.type} · ${st === 'none' ? t('dag.not_run') : t('status.' + st)}`, 26)));
    svg.append(g);
  }
  return svg;
}
/** 渲染 DAG 并保留容器的滚动位置。 */
function dagBox(container, tasks, statuses, selected, onSelect) {
  const left = container.scrollLeft; const top = container.scrollTop;
  renderInto(container, [renderDag(tasks, statuses, selected, onSelect)]);
  container.scrollLeft = left; container.scrollTop = top;
}

// ---------- 工作流详情 ----------
function workflowView(id) {
  const view = makeView({
    title: (d) => d.wf.name,
    load: async () => {
      const [detail, runs] = await Promise.all([
        api('GET', `/workflows/${encodeURIComponent(id)}`),
        api('GET', `/runs?workflow=${encodeURIComponent(id)}&limit=10`),
      ]);
      let latest = null;
      if (runs.runs.length) {
        try { latest = (await api('GET', `/runs/${encodeURIComponent(runs.runs[0].id)}`)).run; } catch { latest = null; }
      }
      return { wf: detail.workflow, runs: runs.runs, total: runs.total, latest };
    },
    render: ({ wf, runs, total, latest }) => {
      const statuses = {};
      if (latest) for (const tk of latest.tasks) statuses[tk.id] = tk.status;
      const dag = h('div', { class: 'dag-wrap' });
      dagBox(dag, wf.tasks, statuses, null, null);
      const prop = (label, value) => [h('dt', {}, label), h('dd', {}, value)];
      return [
        h('div', { class: 'page-head' },
          h('div', { class: 'titles' },
            h('div', { class: 'crumbs' }, h('a', { href: '#/workflows' }, t('nav.workflows')), ' / ', h('span', { class: 'mono' }, wf.id)),
            h('h1', {}, wf.name),
            wf.description && h('p', { class: 'muted' }, wf.description),
            wf.warnings.length > 0 && h('details', { class: 'warnings' },
              h('summary', {}, t('workflow.warnings', { n: wf.warnings.length })),
              h('ul', { class: 'issues' }, wf.warnings.map((w) => h('li', {}, w.message))))),
          h('div', { class: 'actions' },
            h('button', { type: 'button', class: 'primary', 'data-fk': 'trigger', onclick: () => openTrigger(wf) }, t('action.trigger')),
            wf.schedule && h('button', { type: 'button', 'data-fk': 'pause', onclick: (ev) => togglePause(wf, ev.currentTarget, () => view.refresh(true)) }, t(wf.paused ? 'action.resume' : 'action.pause')))),
        h('div', { class: 'two-col' },
          h('section', { class: 'card' },
            h('h2', {}, t('workflow.dag')),
            h('p', { class: 'muted' }, latest ? t('workflow.dag_latest', { id: latest.id }) : t('workflow.dag_never')),
            dag),
          h('section', { class: 'card' },
            h('h2', {}, t('workflow.settings')),
            h('dl', { class: 'props' },
              prop(t('col.schedule'), wf.schedule
                ? [h('code', {}, wf.schedule), ' ', wf.paused && h('span', { class: 'badge st-paused' }, t('workflows.paused')), h('div', { class: 'muted' }, wf.schedule_text)]
                : t('workflows.manual_only')),
              wf.schedule && prop(t('workflow.timezone'), wf.timezone || t('workflow.server_tz')),
              wf.schedule && prop(t('workflow.next_runs'), wf.paused || !wf.next_runs.length ? '—'
                : h('ul', { class: 'plain' }, wf.next_runs.map((x) => h('li', {}, fmtScheduled(x, wf.timezone))))),
              prop(t('workflow.concurrency'), t('concurrency.' + wf.concurrency)),
              prop(t('workflow.max_parallel'), String(wf.max_parallel)),
              prop(t('workflow.timeout'), wf.timeout || t('workflow.no_timeout')),
              wf.schedule && prop(t('workflow.catchup'), t(wf.catchup ? 'common.yes' : 'common.no')),
              prop(t('workflow.file'), h('span', { class: 'mono' }, wf.file)),
              prop(t('workflow.params'), wf.params.length
                ? h('ul', { class: 'plain' }, wf.params.map((p) => h('li', {},
                  h('span', { class: 'kv mono' }, `${p.name}=${p.default}`), p.required && h('span', { class: 'muted' }, t('workflow.required') + ' '), p.description)))
                : t('workflow.no_params'))))),
        h('section', { class: 'card' },
          h('h2', {}, t('workflow.tasks', { n: wf.tasks.length })),
          h('div', { class: 'table-wrap' }, h('table', {},
            h('thead', {}, h('tr', {}, h('th', {}, t('col.task')), h('th', {}, t('col.type')), h('th', {}, t('col.depends')), h('th', {}, t('col.policy')), h('th', {}, t('col.definition')))),
            h('tbody', {}, wf.tasks.map((tk) => h('tr', {},
              h('td', {}, h('span', { class: 'mono' }, tk.id), tk.name && h('div', { class: 'muted' }, tk.name)),
              h('td', {}, tk.type),
              h('td', { class: 'mono' }, tk.depends_on.length ? tk.depends_on.join(', ') : '—'),
              h('td', {},
                h('div', {}, t('when.' + tk.when)),
                tk.retries > 0 && h('div', { class: 'muted' }, t('workflow.retries', { n: tk.retries, delay: tk.retry_delay })),
                tk.timeout && h('div', { class: 'muted' }, t('workflow.task_timeout', { timeout: tk.timeout }))),
              h('td', {}, h('pre', { class: 'code' }, tk.type === 'http' ? `${tk.method} ${tk.url}` : tk.command)))))))),
        h('section', { class: 'card' },
          h('h2', {}, t('workflow.recent_runs')),
          runsTable(runs, { hideWorkflow: true, empty: t('workflow.no_runs') }),
          total > runs.length && h('p', {}, h('a', { href: `#/runs?workflow=${encodeURIComponent(wf.id)}` }, t('workflow.all_runs', { n: total })))),
      ];
    },
    tick: tickDurations,
  });
  return view;
}

// ---------- 运行列表 ----------
function runsView(query) {
  const filter = {
    workflow: query.get('workflow') || '', status: query.get('status') || '', trigger: query.get('trigger') || '',
    q: query.get('q') || '', page: Math.max(0, parseInt(query.get('page') || '0', 10) || 0),
  };
  const apply = () => {
    const p = new URLSearchParams();
    for (const k of ['workflow', 'status', 'trigger', 'q']) if (filter[k]) p.set(k, filter[k]);
    if (filter.page) p.set('page', String(filter.page));
    const qs = p.toString();
    history.replaceState(null, '', '#/runs' + (qs ? '?' + qs : ''));
    view.refresh(true);
  };
  let searchTimer;
  const body = h('div', {});
  const wfSelect = h('select', { 'data-fk': 'f-workflow', onchange: (ev) => { filter.workflow = ev.target.value; filter.page = 0; apply(); } });
  let wfOptionsKey = null;
  /** 工作流下拉框只在选项确实变化、且用户没有正在操作它时才重建。 */
  function syncWorkflowOptions(workflows) {
    const options = workflows.map((w) => [w.id, w.name]);
    if (filter.workflow && !workflows.some((w) => w.id === filter.workflow)) options.push([filter.workflow, filter.workflow]); // 已删除的工作流仍可筛选
    const key = JSON.stringify(options);
    if (key === wfOptionsKey || document.activeElement === wfSelect) return;
    wfOptionsKey = key;
    wfSelect.replaceChildren(h('option', { value: '' }, t('filter.all')), ...options.map(([value, text]) => h('option', { value }, text)));
    wfSelect.value = filter.workflow;
  }
  const view = makeView({
    title: () => t('nav.runs'),
    load: async () => {
      const p = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(filter.page * PAGE_SIZE) });
      for (const k of ['workflow', 'status', 'trigger', 'q']) if (filter[k]) p.set(k, filter[k]);
      const [runs, wfs] = await Promise.all([api('GET', '/runs?' + p.toString()), api('GET', '/workflows')]);
      return { runs: runs.runs, total: runs.total, workflows: wfs.workflows };
    },
    render: () => {
      view.anchor = body;
      const select = (key, label, options) => h('label', {}, label,
        h('select', { 'data-fk': 'f-' + key, onchange: (ev) => { filter[key] = ev.target.value; filter.page = 0; apply(); } },
          h('option', { value: '' }, t('filter.all')),
          options.map(([value, text]) => h('option', { value, selected: filter[key] === value }, text))));
      return [
        h('div', { class: 'page-head' }, h('div', { class: 'titles' }, h('h1', {}, t('nav.runs')))),
        h('section', { class: 'card' },
          h('div', { class: 'filters' },
            h('label', {}, t('col.workflow'), wfSelect),
            select('status', t('col.status'), RUN_STATUSES.map((x) => [x, t('status.' + x)])),
            select('trigger', t('col.trigger'), TRIGGERS.map((x) => [x, t('trigger.' + x)])),
            h('label', {}, t('filter.search'), h('input', {
              type: 'search', value: filter.q, 'data-fk': 'f-q', placeholder: t('filter.run_search_ph'), maxLength: 100,
              oninput: (ev) => { filter.q = ev.target.value; filter.page = 0; clearTimeout(searchTimer); searchTimer = setTimeout(apply, 300); },
            }))),
          body),
      ];
    },
    update: ({ runs, total, workflows }) => {
      syncWorkflowOptions(workflows);
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      if (filter.page >= pages) { filter.page = pages - 1; apply(); return; } // 记录被清理后当前页可能已经不存在
      renderInto(body, [
        runsTable(runs, { empty: t(filter.workflow || filter.status || filter.trigger || filter.q ? 'runs.no_match' : 'runs.empty') }),
        h('div', { class: 'pager' },
          h('span', { class: 'muted' }, t('runs.total', { n: total })),
          h('button', { type: 'button', class: 'small', 'data-fk': 'prev', disabled: filter.page <= 0, onclick: () => { filter.page--; apply(); } }, t('pager.prev')),
          h('span', {}, t('pager.page', { page: filter.page + 1, pages })),
          h('button', { type: 'button', class: 'small', 'data-fk': 'next', disabled: filter.page + 1 >= pages, onclick: () => { filter.page++; apply(); } }, t('pager.next'))),
      ]);
    },
    destroy: () => clearTimeout(searchTimer),
    tick: tickDurations,
  });
  return view;
}

// ---------- 日志查看器 ----------
/** 去掉 ANSI 转义序列和其他控制字符；\r 视为换行。chunk 末尾不完整的转义序列留到下一次。 */
function makeLogCleaner() {
  let carry = '';
  return (text, flush) => {
    let input = carry + text;
    carry = '';
    if (!flush) {
      const esc = input.lastIndexOf('\u001b');
      if (esc >= 0 && input.length - esc < 32 && !/^\u001b(\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/.test(input.slice(esc))) {
        carry = input.slice(esc);
        input = input.slice(0, esc);
      } else if (input.endsWith('\r')) {
        carry = '\r';
        input = input.slice(0, -1);
      }
    }
    return input
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)?/g, '')
      .replace(/\u001b[@-Z\\-_]?/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  };
}
function createLogViewer(runId) {
  const pre = h('pre', { class: 'log', tabindex: '0', role: 'log', 'aria-live': 'off' });
  const title = h('h2', {}, t('log.title'));
  const follow = h('input', { type: 'checkbox', checked: true, id: 'log-follow' });
  const earlier = h('button', { type: 'button', class: 'small hidden' }, t('log.earlier'));
  const download = h('button', { type: 'button', class: 'small', disabled: true }, t('log.download'));
  const note = h('p', { class: 'log-note', role: 'status' });
  const el = h('section', { class: 'card', id: 'log-card' },
    h('div', { class: 'log-head' }, title,
      h('label', { for: 'log-follow' }, follow, t('log.follow')), earlier, download),
    pre, note);
  let task = null; let ctl = null; let earliest = 0; let next = 0; let chars = 0; let trimmed = false;
  let ended = false; let pending = []; let raf = 0; let clean = makeLogCleaner(); let retryTimer = null; let destroyed = false;
  let total = 0; let truncated = false;

  pre.addEventListener('scroll', () => { follow.checked = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40; });
  follow.addEventListener('change', () => { if (follow.checked) pre.scrollTop = pre.scrollHeight; });

  function setNote() {
    const parts = [];
    if (!task) { note.textContent = ''; return; }
    parts.push(ended ? t('log.ended', { size: fmtBytes(total) }) : t('log.live'));
    if (truncated) parts.push(t('log.truncated'));
    if (trimmed) parts.push(t('log.trimmed'));
    note.textContent = parts.join(' · ');
  }
  function flush() {
    raf = 0;
    if (!pending.length) return;
    const text = pending.join('');
    pending = [];
    const stick = follow.checked;
    pre.append(document.createTextNode(text));
    chars += text.length;
    if (chars > LOG_MAX_CHARS) {
      // 只保留最近的内容，避免超大日志拖垮页面；完整内容可以下载
      while (chars > LOG_KEEP_CHARS && pre.firstChild) {
        const node = pre.firstChild;
        let drop = chars - LOG_KEEP_CHARS;
        if (drop >= node.length) {
          chars -= node.length;
          node.remove();
        } else {
          // 一个动画帧可能合并数 MB 日志，只裁掉超出窗口的前缀，避免截断代理对。
          const first = node.data.charCodeAt(drop);
          if (first >= 0xdc00 && first <= 0xdfff) drop++;
          node.deleteData(0, drop);
          chars -= drop;
        }
      }
      if (!trimmed) { trimmed = true; earlier.classList.add('hidden'); setNote(); }
    }
    if (stick) pre.scrollTop = pre.scrollHeight;
  }
  function push(text) {
    if (!text) return;
    pending.push(text);
    if (!raf) raf = requestAnimationFrame(flush);
  }
  async function stream(offset) {
    ctl = new AbortController();
    const mine = ctl;
    const forTask = task;
    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(forTask)}/log/stream?offset=${offset}`,
        { headers: authHeaders(), signal: mine.signal });
      if (res.status === 401) { signOut(t('login.expired')); return; }
      if (!res.ok || !res.body) {
        let data = null;
        try { data = await res.json(); } catch { data = null; }
        throw new Error((data && data.error) || t('error.request', { status: res.status }));
      }
      await readSSE(res.body, (event, data) => {
        if (mine.signal.aborted) return;
        if (event === 'start') {
          if (offset < 0 || next === 0) { earliest = data.offset; next = data.offset; }
          earlier.classList.toggle('hidden', earliest <= 0 || trimmed);
        } else if (event === 'chunk') {
          next = data.next;
          push(clean(data.text, false));
        } else if (event === 'end') {
          ended = true;
          total = data.size;
          truncated = !!data.truncated;
          push(clean('', true));
          setNote();
        }
      });
    } catch (err) {
      if (mine.signal.aborted || destroyed) return;
      note.textContent = t('log.stream_error', { detail: err.message });
    }
    if (mine.signal.aborted || destroyed || ended || task !== forTask) return;
    retryTimer = setTimeout(() => stream(next), 2000); // 连接中断：从上次的位置继续
  }
  function stop() {
    clearTimeout(retryTimer);
    if (ctl) ctl.abort();
    ctl = null;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    pending = [];
  }
  earlier.addEventListener('click', () => busy(earlier, async () => {
    const from = Math.max(0, earliest - LOG_TAIL_BYTES);
    const forTask = task;
    const res = await rawFetch('GET', `/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(forTask)}/log?offset=${from}&limit=${earliest - from}`);
    if (!res.ok) throw new Error(t('error.request', { status: res.status }));
    const text = makeLogCleaner()(await res.text(), true);
    if (task !== forTask) return;
    const before = pre.scrollHeight;
    pre.prepend(document.createTextNode(text));
    chars += text.length;
    pre.scrollTop += pre.scrollHeight - before;
    earliest = from;
    earlier.classList.toggle('hidden', earliest <= 0);
  }));
  download.addEventListener('click', () => busy(download, async () => {
    const forTask = task;
    const res = await rawFetch('GET', `/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(forTask)}/log?download=1`);
    if (!res.ok) throw new Error(t('error.request', { status: res.status }));
    const url = URL.createObjectURL(await res.blob());
    const a = h('a', { href: url, download: `${runId}-${forTask}.log` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }));
  return {
    el,
    get task() { return task; },
    show(taskId) {
      if (task === taskId) return;
      stop();
      task = taskId; earliest = 0; next = 0; chars = 0; trimmed = false; ended = false; total = 0; truncated = false;
      clean = makeLogCleaner();
      pre.replaceChildren();
      follow.checked = true;
      download.disabled = false;
      title.textContent = t('log.title_task', { task: taskId });
      earlier.classList.add('hidden');
      setNote();
      stream(-LOG_TAIL_BYTES);
    },
    destroy() { destroyed = true; stop(); },
  };
}

// ---------- 运行详情 ----------
function runView(id, initialTask) {
  const head = h('div', {});
  const dag = h('div', { class: 'dag-wrap' });
  const tasksBox = h('div', {});
  const logs = createLogViewer(id);
  let selected = initialTask || null;
  let built = false;

  function select(taskId, scroll) {
    selected = taskId;
    logs.show(taskId);
    history.replaceState(null, '', `#/runs/${encodeURIComponent(id)}?task=${encodeURIComponent(taskId)}`);
    paint();
    if (scroll) logs.el.scrollIntoView({ block: 'nearest' });
  }
  /** 默认选中的任务：先看失败的，再看正在运行的，否则第一个。 */
  function pickDefault(run) {
    const by = (list) => run.tasks.find((tk) => list.includes(tk.status));
    return (by(['failed', 'timeout']) || by(['running', 'retrying']) || run.tasks[0] || {}).id || null;
  }
  function paint() {
    const run = view.data && view.data.run;
    if (!run) return;
    const active = ACTIVE.has(run.status);
    const canRetry = !active && run.status !== 'success';
    const prop = (label, value) => [h('dt', {}, label), h('dd', {}, value)];
    renderInto(head, [
      h('div', { class: 'page-head' },
        h('div', { class: 'titles' },
          h('div', { class: 'crumbs' }, h('a', { href: '#/runs' }, t('nav.runs')), ' / ',
            h('a', { href: `#/workflows/${encodeURIComponent(run.workflow_id)}` }, run.workflow_name || run.workflow_id)),
          h('h1', {}, h('span', { class: 'mono' }, run.id), ' ', badge(run.status)),
          run.error && h('p', { class: 'error', role: 'alert' }, run.error.message)),
        h('div', { class: 'actions' },
          active && h('button', { type: 'button', class: 'danger', 'data-fk': 'cancel', onclick: (ev) => cancelRun(run, ev.currentTarget) }, t('action.cancel')),
          canRetry && h('button', { type: 'button', class: 'primary', 'data-fk': 'retry', onclick: (ev) => retryRun(run, ev.currentTarget) }, t('action.retry_failed')))),
      h('section', { class: 'card' },
        h('dl', { class: 'props' },
          prop(t('col.trigger'), [t('trigger.' + run.trigger), run.retry_of && [' · ', h('a', { href: `#/runs/${encodeURIComponent(run.retry_of)}` }, t('run.retry_of', { id: run.retry_of }))]]),
          run.scheduled_at && prop(t('run.scheduled_at'), fmtScheduled(run.scheduled_at, run.timezone)),
          prop(t('col.created'), fmtTime(run.created_at)),
          prop(t('run.started_at'), fmtTime(run.started_at)),
          prop(t('run.finished_at'), fmtTime(run.finished_at)),
          prop(t('col.duration'), h('span', { 'data-run-duration': run.id }, runDuration(run))),
          prop(t('workflow.params'), Object.keys(run.params).length
            ? Object.keys(run.params).sort().map((k) => h('span', { class: 'kv mono' }, `${k}=${run.params[k]}`))
            : t('workflow.no_params')))),
    ]);
    const statuses = {};
    for (const tk of run.tasks) statuses[tk.id] = tk.status;
    dagBox(dag, run.tasks, statuses, selected, (taskId) => select(taskId, true));
    renderInto(tasksBox, [h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, t('col.task')), h('th', {}, t('col.status')), h('th', {}, t('col.attempts')), h('th', {}, t('col.duration')), h('th', {}, t('col.detail')), h('th', {}, t('col.log')))),
      h('tbody', {}, run.tasks.map((tk) => h('tr', { 'aria-selected': selected === tk.id ? 'true' : null },
        h('td', {}, h('span', { class: 'mono' }, tk.id), tk.name && h('div', { class: 'muted' }, tk.name)),
        h('td', { class: 'nowrap' }, badge(tk.status)),
        h('td', { class: 'nowrap' }, tk.attempt ? `${tk.attempt}/${tk.max_attempts}` : '—'),
        h('td', { class: 'nowrap' }, tk.started_at ? fmtDuration(tk.finished_at ? tk.duration_ms : Date.now() - new Date(tk.started_at).getTime()) : '—'),
        h('td', {},
          tk.error && h('div', { class: 'error' }, tk.error.message),
          tk.skip_reason && h('div', { class: 'muted' }, t('skip.' + tk.skip_reason)),
          tk.reused && h('div', { class: 'muted' }, t('run.reused')),
          tk.status === 'retrying' && tk.next_retry_at && h('div', { class: 'muted' }, t('run.next_retry', { when: fmtRelative(tk.next_retry_at) })),
          tk.output && h('div', {}, h('span', { class: 'muted' }, t('run.output') + ' '), h('code', {}, tk.output)),
          tk.exit_code != null && tk.type === 'shell' && tk.exit_code !== 0 && h('div', { class: 'muted' }, t('run.exit_code', { code: tk.exit_code }))),
        h('td', { class: 'actions' },
          h('button', { type: 'button', class: 'small', 'data-fk': 'log:' + tk.id, 'aria-pressed': selected === tk.id ? 'true' : 'false', onclick: () => select(tk.id, true) },
            t('action.view_log'))))))))]);
  }
  async function cancelRun(run, button) {
    const ok = await confirmDialog(t('confirm.cancel_title'), t('confirm.cancel_text', { id: run.id }), t('action.cancel'));
    if (!ok) return;
    await busy(button, async () => {
      await api('POST', `/runs/${encodeURIComponent(run.id)}/cancel`);
      toast(t('run.cancel_requested'));
    });
  }
  async function retryRun(run, button) {
    await busy(button, async () => {
      const res = await api('POST', `/runs/${encodeURIComponent(run.id)}/retry`);
      toast(t('run.retry_created', { id: res.run.id }));
      location.hash = `#/runs/${encodeURIComponent(res.run.id)}`;
    });
  }
  let paintTimer = 0;
  /** 合并密集的状态事件：大型运行（上百个任务）每秒可能有几百次变化，逐个重绘会让页面卡死。 */
  function schedulePaint() {
    if (paintTimer) return;
    const big = view.data && view.data.run.tasks.length > 60;
    paintTimer = setTimeout(() => { paintTimer = 0; whenPointerFree(paint); }, big ? 250 : 40);
  }
  const view = makeView({
    title: (d) => d.run.id,
    load: async () => ({ run: (await api('GET', `/runs/${encodeURIComponent(id)}`)).run }),
    render: ({ run }) => {
      view.anchor = logs.el;
      if (!built) {
        built = true;
        if (!selected || !run.tasks.some((tk) => tk.id === selected)) selected = pickDefault(run);
        if (selected) logs.show(selected);
      }
      return [head,
        h('section', { class: 'card' }, h('h2', {}, t('workflow.dag')), h('p', { class: 'muted' }, t('run.dag_hint')), dag),
        h('section', { class: 'card' }, h('h2', {}, t('run.tasks')), tasksBox),
        logs.el];
    },
    update: () => paint(),
    onRun: (run) => {
      if (run.id !== id) return true; // 其他运行的事件与本页无关
      if (!view.data || !built) return false;
      if (run.seq >= view.data.run.seq) { view.data = { run }; schedulePaint(); }
      return true;
    },
    destroy: () => { clearTimeout(paintTimer); logs.destroy(); },
    tick: () => {
      const run = view.data && view.data.run;
      if (run && ACTIVE.has(run.status)) { tickDurations(); }
    },
  });
  return view;
}

// ---------- 启动 ----------
function initLang() {
  for (const sel of document.querySelectorAll('.lang-select')) {
    sel.replaceChildren(...I18N.LANGS.map((l) => h('option', { value: l }, I18N.NAMES[l])));
    sel.addEventListener('change', () => {
      I18N.setLang(sel.value);
      setLive(state.live);
      if (state.signedIn) {
        // 服务端文案（错误信息、cron 说明）随语言变化：重新建立事件流并重新加载当前视图
        startStream();
        route();
      }
    });
  }
  I18N.applyStatic();
}
/** 用保存的令牌恢复会话；服务暂时连不上时保留令牌并定时重试。 */
async function resume(saved) {
  try {
    await trySignIn(saved, !!localStorage.getItem('ff_token'));
  } catch (err) {
    if (err.status === 401) {
      // 令牌已失效（服务端换了令牌）：清掉本地保存的
      sessionStorage.removeItem('ff_token');
      localStorage.removeItem('ff_token');
      showLogin('');
      return;
    }
    if ($('#login').classList.contains('hidden')) showLogin(err.message);
    else if (!$('#login-token').value) $('#login-error').textContent = err.message;
    setTimeout(() => { if (!state.signedIn && !$('#login-token').value) resume(saved); }, 3000);
  }
}
function boot() {
  initLang();
  setLive(false);
  if (!state.token) { showLogin(''); return; }
  resume(state.token);
}
boot();

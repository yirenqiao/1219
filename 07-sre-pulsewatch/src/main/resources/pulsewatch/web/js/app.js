// 应用外壳：会话、路由、导航、语言切换、SSE 实时更新。
import { t, setLang, detectLang, lang, LANGS } from './i18n.js';
import { h, clear, toast, showFormError, field } from './dom.js';
import { api, session, setUnauthorizedHandler, can } from './api.js';
import * as main from './views-main.js';
import * as ops from './views-ops.js';
import * as admin from './views-admin.js';

const root = document.getElementById('app');
let view = null;       // 当前视图对象：{ refresh? , destroy? }
let es = null;         // EventSource
let refreshTimer = null;
let lastRefresh = 0;

const ROUTES = [
  [/^\/$/, main.dashboard, 'nav.dashboard'],
  [/^\/monitors$/, main.monitors, 'nav.monitors'],
  [/^\/monitors\/new$/, main.monitorForm, 'nav.monitors'],
  [/^\/monitors\/(\d+)$/, main.monitorDetail, 'nav.monitors'],
  [/^\/monitors\/(\d+)\/edit$/, main.monitorForm, 'nav.monitors'],
  [/^\/incidents$/, ops.incidents, 'nav.incidents'],
  [/^\/incidents\/(\d+)$/, ops.incidentDetail, 'nav.incidents'],
  [/^\/alerting$/, ops.alerting, 'nav.alerting'],
  [/^\/maintenance$/, ops.maintenance, 'nav.maintenance'],
  [/^\/users$/, admin.users, 'nav.users'],
  [/^\/tokens$/, admin.tokens, 'nav.tokens'],
  [/^\/audit$/, admin.audit, 'nav.audit'],
  [/^\/settings$/, admin.settings, 'nav.settings'],
  [/^\/account$/, admin.account, 'nav.account'],
];

const NAV = [
  ['/', 'nav.dashboard', null],
  ['/monitors', 'nav.monitors', null],
  ['/incidents', 'nav.incidents', null],
  ['/alerting', 'nav.alerting', null],
  ['/maintenance', 'nav.maintenance', null],
  ['/users', 'nav.users', 'admin'],
  ['/tokens', 'nav.tokens', 'admin'],
  ['/audit', 'nav.audit', 'admin'],
  ['/settings', 'nav.settings', 'admin'],
];

async function loadSession() {
  const info = await api('GET', '/api/session');
  session.info = info;
  session.user = info.authenticated ? info.user : null;
  session.csrf = info.csrf || '';
}

function langSelect() {
  const sel = h('select', { class: 'lang-select', 'aria-label': t('common.language'), id: 'lang-select' });
  for (const [code, name] of LANGS) sel.appendChild(h('option', { value: code, selected: code === lang() }, name));
  sel.addEventListener('change', async () => {
    await setLang(sel.value);
    render();
  });
  return sel;
}

function authPage(title, subtitle, form) {
  document.title = title + ' · PulseWatch';
  clear(root);
  root.className = 'auth-page';
  root.appendChild(h('main', { class: 'auth-card', id: 'main' },
    h('div', { class: 'auth-brand' }, h('img', { src: '/favicon.svg', alt: '', width: 36, height: 36 }), h('span', null, 'PulseWatch')),
    h('h1', null, title), subtitle ? h('p', { class: 'muted' }, subtitle) : null, form,
    h('div', { class: 'auth-foot' }, langSelect(),
      session.info.statusPageEnabled ? h('a', { href: '/status' }, t('nav.status_page')) : null)));
  const first = root.querySelector('input');
  if (first) first.focus();
}

function renderSetup() {
  const u = h('input', { name: 'username', autocomplete: 'username', required: true, maxlength: 32 });
  const p = h('input', { name: 'password', type: 'password', autocomplete: 'new-password', required: true, minlength: 10 });
  const p2 = h('input', { name: 'password2', type: 'password', autocomplete: 'new-password', required: true });
  const form = h('form', { class: 'form', novalidate: true },
    field(t('auth.username'), u, t('auth.username_hint')),
    field(t('auth.password'), p, t('auth.password_hint')),
    field(t('auth.password_repeat'), p2),
    h('button', { class: 'btn primary block', type: 'submit' }, t('auth.create_admin')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (p.value !== p2.value) { showFormError(form, { field: 'password2', message: t('auth.mismatch') }); return; }
    try {
      await api('POST', '/api/setup', { username: u.value, password: p.value });
      await loadSession();
      location.hash = '#/';
      render();
    } catch (err) { showFormError(form, err); }
  });
  authPage(t('auth.setup_title'), t('auth.setup_intro'), form);
}

function renderLogin() {
  const u = h('input', { name: 'username', autocomplete: 'username', required: true });
  const p = h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true });
  const msg = h('div', { class: 'form-error', role: 'alert' });
  const form = h('form', { class: 'form', novalidate: true },
    field(t('auth.username'), u), field(t('auth.password'), p), msg,
    h('button', { class: 'btn primary block', type: 'submit' }, t('auth.sign_in')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    msg.textContent = '';
    try {
      await api('POST', '/api/login', { username: u.value, password: p.value });
      await loadSession();
      render();
    } catch (err) { msg.textContent = err.message; p.value = ''; p.focus(); }
  });
  authPage(t('auth.login_title'), null, form);
}

function connectLive() {
  if (es || !window.EventSource) return;
  es = new EventSource('/api/events');
  const onEvent = (e) => {
    let d = {};
    try { d = JSON.parse(e.data); } catch (x) { /* 忽略坏数据 */ }
    scheduleRefresh(e.type !== 'monitor' || d.changed ? 300 : 3000);
  };
  for (const type of ['monitor', 'incident', 'config']) es.addEventListener(type, onEvent);
  es.onopen = () => setLive(true);
  es.onerror = () => setLive(false);
}

function disconnectLive() {
  if (es) { es.close(); es = null; }
}

function setLive(on) {
  const el = document.getElementById('live-indicator');
  if (!el) return;
  el.className = 'live ' + (on ? 'on' : 'off');
  el.textContent = on ? t('live.on') : t('live.off');
}

// 合并密集的实时事件：状态变化尽快刷新，普通结果最多每 3 秒刷新一次。
function scheduleRefresh(delay) {
  if (!view || !view.refresh) return;
  const due = Math.max(delay, 0);
  if (refreshTimer) {
    if (delay > 500) return;
    clearTimeout(refreshTimer);
  }
  const wait = Math.max(due, 1000 - (Date.now() - lastRefresh));
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    lastRefresh = Date.now();
    if (document.hidden || document.querySelector('dialog[open]')) return;
    try { if (view && view.refresh) await view.refresh(); } catch (e) { /* 下次事件再试 */ }
  }, wait);
}

async function logout() {
  try { await api('POST', '/api/logout'); } catch (e) { /* 即使失败也回到登录页 */ }
  disconnectLive();
  session.user = null;
  session.csrf = '';
  location.hash = '#/';
  await loadSession().catch(() => {});
  render();
}

function shell(activeKey) {
  clear(root);
  root.className = 'shell';
  const path = location.hash.replace(/^#/, '') || '/';
  const nav = h('nav', { class: 'nav', 'aria-label': t('nav.main') });
  for (const [href, key, role] of NAV) {
    if (role === 'admin' && !can.admin()) continue;
    nav.appendChild(h('a', { href: '#' + href, class: key === activeKey ? 'active' : '',
      'aria-current': key === activeKey ? 'page' : null }, t(key)));
  }
  if (session.info.statusPageEnabled) {
    nav.appendChild(h('a', { href: '/status', target: '_blank', rel: 'noopener', class: 'ext' }, t('nav.status_page')));
  }
  const side = h('aside', { class: 'side', id: 'side' },
    h('a', { class: 'brand', href: '#/' }, h('img', { src: '/favicon.svg', alt: '', width: 28, height: 28 }),
      h('span', null, session.info.instanceName || 'PulseWatch')),
    nav,
    h('div', { class: 'side-foot' }, h('span', { id: 'live-indicator', class: 'live off' }, t('live.off')),
      h('span', { class: 'ver' }, 'v' + (session.info.version || ''))));
  const menuBtn = h('button', { class: 'btn icon menu-btn', type: 'button', 'aria-label': t('nav.menu'), 'aria-expanded': 'false',
    onclick: () => { const open = root.classList.toggle('nav-open'); menuBtn.setAttribute('aria-expanded', String(open)); } }, '☰');
  const top = h('header', { class: 'top' }, menuBtn, h('div', { class: 'top-spacer' }), langSelect(),
    h('a', { class: 'user-chip', href: '#/account', title: t('nav.account') },
      h('span', { class: 'user-name' }, session.user.username), h('span', { class: 'role-tag' }, t('role.' + session.user.role))),
    h('button', { class: 'btn', type: 'button', id: 'logout-btn', onclick: logout }, t('auth.sign_out')));
  const mainEl = h('main', { class: 'content', id: 'main', tabindex: '-1' });
  root.append(side, h('div', { class: 'main-col' }, top, mainEl));
  if (es) setLive(es.readyState === 1);
  void path;
  return mainEl;
}

async function render() {
  if (view && view.destroy) view.destroy();
  view = null;
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  document.getElementById('skip-link').textContent = t('common.skip');
  if (session.info.setupRequired) { disconnectLive(); renderSetup(); return; }
  if (!session.user) { disconnectLive(); renderLogin(); return; }
  connectLive();
  const path = (location.hash.replace(/^#/, '') || '/').split('?')[0];
  for (const [re, fn, key] of ROUTES) {
    const m = re.exec(path);
    if (!m) continue;
    const el = shell(key);
    document.title = t(key) + ' · PulseWatch';
    try {
      view = await fn(el, m.slice(1)) || null;
    } catch (err) {
      if (err.status === 401) return;
      clear(el).appendChild(h('div', { class: 'empty' }, h('h1', null, err.status === 404 ? t('common.not_found') : t('common.load_failed')),
        h('p', null, err.message || ''), h('a', { class: 'btn', href: '#/' }, t('nav.dashboard'))));
    }
    return;
  }
  const el = shell('');
  el.appendChild(h('div', { class: 'empty' }, h('h1', null, t('common.not_found')), h('a', { class: 'btn', href: '#/' }, t('nav.dashboard'))));
}

setUnauthorizedHandler(() => {
  if (!session.user) return;
  session.user = null;
  session.csrf = '';
  disconnectLive();
  toast(t('auth.session_expired'), 'error');
  loadSession().catch(() => {}).then(render);
});

window.addEventListener('hashchange', render);
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleRefresh(300); });

(async () => {
  try {
    await setLang(detectLang());
    await loadSession();
    await render();
  } catch (e) {
    clear(root).appendChild(h('div', { class: 'empty' }, h('h1', null, 'PulseWatch'), h('p', null, String(e.message || e))));
  }
})();

'use strict';
/* 启动流程、登录 / 初始化、导航与路由、账号设置。 */

const App = (() => {
  const NAV = [
    { route: 'dashboards', key: 'nav.dashboards' },
    { route: 'datasets', key: 'nav.datasets' },
    { route: 'explore', key: 'nav.explore' },
    { route: 'sql', key: 'nav.sql', role: 'editor' },
    { route: 'automation', key: 'nav.automation', role: 'editor' },
    { route: 'admin', key: 'nav.admin', role: 'admin' },
  ];
  const RANK = { viewer: 1, editor: 2, admin: 3 };
  let cleanup = null;   // 当前视图注册的清理函数（定时器等）
  let navSeq = 0;

  function parseHash() {
    const raw = location.hash.replace(/^#\/?/, '');
    const [path, qs] = raw.split('?');
    const parts = path.split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
    const query = {};
    new URLSearchParams(qs || '').forEach((v, k) => { query[k] = v; });
    return { name: parts[0] || 'dashboards', args: parts.slice(1), query };
  }
  function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }

  function renderNav(active) {
    const nav = clear($('#nav'));
    NAV.forEach((item) => {
      if (item.role && RANK[session.user.role] < RANK[item.role]) return;
      put(nav, h('a', { href: '#/' + item.route, class: item.route === active ? 'active' : '', 'aria-current': item.route === active ? 'page' : null }, t(item.key)));
    });
    $('#user-link').textContent = session.user.display_name + ' · ' + t('role.' + session.user.role);
    $('#user-link').title = t('nav.account');
    $('#brand').textContent = session.settings.site_name || 'InsightDesk';
    document.title = session.settings.site_name || 'InsightDesk';
  }

  async function route() {
    if (!session.user) return;
    const seq = ++navSeq;
    if (cleanup) { try { cleanup(); } catch { /* 忽略 */ } cleanup = null; }
    Charts.hideTip();
    const { name, args, query } = parseHash();
    // 每次导航都换一个全新的容器：上一个视图如果还在等接口返回，它之后写入的是已经脱离页面的旧容器，
    // 不会和新视图的内容混在一起（快速连续切换页面 / 切换语言时会遇到）
    const view = h('div', { class: 'route' });
    clear($('#view')).append(view);
    const fn = Views[name];
    const item = NAV.find((n) => n.route === name);
    renderNav(name);
    $('#nav').classList.remove('open');
    $('#nav-toggle').setAttribute('aria-expanded', 'false');
    if (!fn || (item && item.role && RANK[session.user.role] < RANK[item.role])) {
      put(view, h('div', { class: 'card' }, h('h1', null, t('error.page_not_found')), h('p', null, h('a', { href: '#/dashboards' }, t('nav.dashboards')))));
      return;
    }
    try {
      const c = await fn(view, args, query);
      if (seq !== navSeq) { if (typeof c === 'function') c(); return; }   // 渲染期间用户又切走了
      cleanup = typeof c === 'function' ? c : null;
    } catch (err) {
      if (seq !== navSeq || err.sessionExpired) return;
      put(clear(view), h('div', { class: 'card error-card', role: 'alert' }, h('h1', null, t('error.load_failed')), h('p', null, err.message),
        h('button', { type: 'button', class: 'btn', onclick: route }, t('action.retry'))));
    }
  }

  function langSelect(id) {
    const sel = h('select', { class: 'lang-select', id, 'aria-label': t('lang.label') },
      I18N.LANGS.map((l) => h('option', { value: l }, I18N.NAMES[l])));
    sel.value = I18N.lang;
    return sel;
  }
  async function changeLang(lang) {
    if (!I18N.setLang(lang)) return;
    if (session.user) {
      try { await api('PATCH', '/api/me', { lang }); session.user.lang = lang; } catch { /* 语言偏好保存失败不影响使用 */ }
      route();
    } else {
      showAuth(authMode);
    }
  }

  // ---------- 登录 / 初始化 ----------
  let authMode = 'login';
  let authNotice = '';
  function showAuth(mode, notice) {
    authMode = mode;
    if (notice !== undefined) authNotice = notice;
    $('#boot').classList.add('hidden');
    $('#shell').classList.add('hidden');
    const root = clear($('#auth'));
    root.classList.remove('hidden');
    const setup = mode === 'setup';
    const user = h('input', { type: 'text', name: 'username', autocomplete: 'username', required: true, maxLength: 64, autocapitalize: 'none', spellcheck: false });
    const pass = h('input', { type: 'password', name: 'password', autocomplete: setup ? 'new-password' : 'current-password', required: true, maxLength: 256 });
    const display = h('input', { type: 'text', name: 'display_name', maxLength: 80, autocomplete: 'name' });
    const msg = h('p', { class: 'form-error', role: 'alert' });
    const submit = h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, t(setup ? 'auth.create_admin' : 'auth.sign_in'));
    const ls = langSelect('lang-auth');
    ls.addEventListener('change', () => changeLang(ls.value));
    const form = h('form', { class: 'card auth-card', onsubmit: async (e) => {
      e.preventDefault();
      msg.textContent = '';
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        const body = { username: user.value.trim(), password: pass.value };
        if (setup) { body.display_name = display.value.trim(); body.lang = I18N.lang; }
        const res = await api('POST', setup ? '/api/setup' : '/api/login', body);
        session.csrf = res.csrf;
        authNotice = '';
        await enter();
      } catch (err) {
        msg.textContent = err.message;
        pass.value = '';
        pass.focus();
      } finally { submit.disabled = false; }
    } },
    h('div', { class: 'auth-head' }, h('h1', null, 'InsightDesk'), field(t('lang.label'), ls)),
    h('p', { class: 'muted' }, t(setup ? 'auth.setup_intro' : 'auth.tagline')),
    authNotice ? h('p', { class: 'notice', role: 'status' }, authNotice) : null,
    field(t('auth.username'), user),
    setup ? field(t('auth.display_name'), display) : null,
    field(t('auth.password'), pass, setup ? t('auth.password_hint') : null),
    msg, submit);
    put(root, form);
    document.title = 'InsightDesk';
    document.documentElement.lang = LOCALES[I18N.lang];
    user.focus();
  }

  async function enter() {
    const me = await api('GET', '/api/me');
    Object.assign(session, { user: me.user, csrf: me.csrf, settings: me.settings, limits: me.limits, version: me.version });
    $('#auth').classList.add('hidden');
    $('#boot').classList.add('hidden');
    $('#shell').classList.remove('hidden');
    I18N.applyStatic();
    route();
  }

  function signedOut(notice) {
    session.user = null;
    session.csrf = '';
    if (cleanup) { try { cleanup(); } catch { /* 忽略 */ } cleanup = null; }
    clear($('#modal-root'));
    clear($('#view'));
    showAuth('login', notice || '');
  }

  async function boot() {
    try { await I18N.load(); } catch { $('#boot').textContent = 'Failed to load language files.'; return; }
    hooks.onUnauthorized = () => signedOut(t('auth.expired'));
    const top = $('#lang-top');
    I18N.LANGS.forEach((l) => put(top, h('option', { value: l }, I18N.NAMES[l])));
    top.value = I18N.lang;
    top.addEventListener('change', () => changeLang(top.value));
    $('#logout').addEventListener('click', async () => {
      try { await api('POST', '/api/logout', {}); } catch { /* 无论如何都回到登录页 */ }
      signedOut('');
    });
    $('#nav-toggle').addEventListener('click', () => {
      const open = $('#nav').classList.toggle('open');
      $('#nav-toggle').setAttribute('aria-expanded', String(open));
    });
    window.addEventListener('hashchange', route);
    window.addEventListener('offline', () => $('#offline').classList.remove('hidden'));
    window.addEventListener('online', () => $('#offline').classList.add('hidden'));
    I18N.applyStatic();
    let status;
    try { status = await api('GET', '/api/status'); } catch (err) { $('#boot').textContent = err.message; return; }
    if (status.setup_required) { showAuth('setup', ''); return; }
    if (!status.authenticated) { showAuth('login', ''); return; }
    try { await enter(); } catch (err) {
      if (err.status === 401) showAuth('login', ''); else $('#boot').textContent = err.message;
    }
  }

  // ---------- 账号设置 ----------
  Views.account = async (view) => {
    const name = h('input', { type: 'text', value: session.user.display_name, maxLength: 80, required: true });
    const cur = h('input', { type: 'password', autocomplete: 'current-password', required: true, maxLength: 256 });
    const next = h('input', { type: 'password', autocomplete: 'new-password', required: true, minLength: 10, maxLength: 256 });
    const again = h('input', { type: 'password', autocomplete: 'new-password', required: true, maxLength: 256 });
    put(view, pageHeader(t('nav.account')),
      h('form', { class: 'card form-narrow', onsubmit: (e) => { e.preventDefault(); busy(e.submitter, async () => {
        const res = await api('PATCH', '/api/me', { display_name: name.value.trim() });
        session.user = res.user; renderNav('account'); toast(t('common.saved'));
      }); } },
      h('h2', null, t('account.profile')),
      field(t('auth.username'), h('input', { type: 'text', value: session.user.username, disabled: true })),
      field(t('auth.display_name'), name),
      h('button', { type: 'submit', class: 'btn btn-primary' }, t('action.save'))),
      h('form', { class: 'card form-narrow', onsubmit: (e) => { e.preventDefault(); busy(e.submitter, async () => {
        if (next.value !== again.value) throw new Error(t('account.mismatch'));
        await api('POST', '/api/me/password', { current_password: cur.value, new_password: next.value });
        cur.value = ''; next.value = ''; again.value = '';
        toast(t('account.password_changed'));
      }); } },
      h('h2', null, t('account.change_password')),
      field(t('account.current_password'), cur),
      field(t('account.new_password'), next, t('auth.password_hint')),
      field(t('account.repeat_password'), again),
      h('button', { type: 'submit', class: 'btn btn-primary' }, t('account.change_password'))),
      h('p', { class: 'muted' }, 'InsightDesk ' + session.version));
  };

  return { boot, go, route, parseHash };
})();

document.addEventListener('DOMContentLoaded', App.boot);

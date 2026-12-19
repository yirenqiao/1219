// 管理页面：用户、API 令牌、审计日志、设置（含公开状态页配置）、个人账号。
import { t, LANGS, lang } from './i18n.js';
import { h, clear, toast, modal, fmtTime, field, showFormError, emptyState } from './dom.js';
import { api, session, can } from './api.js';
import { pageHead } from './views-main.js';
import { formModal, simpleTable, removeItem } from './views-ops.js';

function adminOnly(el) {
  if (can.admin()) return false;
  el.appendChild(emptyState(t('common.forbidden')));
  return true;
}

function roleSelect(cur) {
  return h('select', { name: 'role' }, ['viewer', 'editor', 'admin'].map((r) => h('option', { value: r, selected: cur === r }, t('role.' + r))));
}

export async function users(el) {
  if (adminOnly(el)) return null;
  const body = h('div');
  el.append(pageHead(t('nav.users'), h('button', { class: 'btn primary', type: 'button', id: 'add-user', onclick: () => edit(null) }, t('user.add'))),
    h('p', { class: 'hint' }, t('user.roles_hint')), body);

  function edit(u) {
    const name = h('input', { name: 'username', required: true, maxlength: 32, value: u ? u.username : '', disabled: !!u, autocomplete: 'off' });
    const pw = h('input', { name: 'password', type: 'password', autocomplete: 'new-password', minlength: 10 });
    const role = roleSelect(u ? u.role : 'viewer');
    const dis = h('input', { type: 'checkbox', name: 'disabled', checked: u ? u.disabled : false });
    const form = h('form', { class: 'form', novalidate: true }, field(t('auth.username'), name, u ? null : t('auth.username_hint')),
      field(u ? t('user.new_password') : t('auth.password'), pw, u ? t('user.password_keep') : t('auth.password_hint')), field(t('user.role'), role),
      u ? h('label', { class: 'check' }, dis, t('user.disabled')) : null);
    formModal(u ? t('user.edit') : t('user.add'), form, async () => {
      if (u) {
        const b = { role: role.value, disabled: dis.checked };
        if (pw.value) b.password = pw.value;
        await api('PUT', '/api/users/' + u.id, b);
      } else {
        await api('POST', '/api/users', { username: name.value, password: pw.value, role: role.value });
      }
      await refresh();
    });
  }

  async function refresh() {
    const d = await api('GET', '/api/users');
    clear(body).appendChild(simpleTable([t('auth.username'), t('user.role'), t('common.state'), t('user.last_login'), ''], d.users.map((u) => h('tr', null,
      h('td', { 'data-label': t('auth.username') }, u.username), h('td', { 'data-label': t('user.role') }, t('role.' + u.role)),
      h('td', { 'data-label': t('common.state') }, u.disabled ? t('common.disabled') : t('common.enabled')),
      h('td', { 'data-label': t('user.last_login') }, u.lastLoginAt ? fmtTime(u.lastLoginAt) : '—'),
      h('td', { class: 'row-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => edit(u) }, t('common.edit')),
        u.username !== session.user.username ? h('button', { class: 'btn danger', type: 'button', onclick: () => removeItem('/api/users/' + u.id, u.username, refresh) }, t('common.delete')) : null)))));
  }
  await refresh();
  return null;
}

export async function tokens(el) {
  if (adminOnly(el)) return null;
  const body = h('div');
  el.append(pageHead(t('nav.tokens'), h('button', { class: 'btn primary', type: 'button', id: 'add-token', onclick: create }, t('token.add'))),
    h('p', { class: 'hint' }, t('token.intro')), body);

  function create() {
    const name = h('input', { name: 'name', required: true, maxlength: 60 });
    const role = roleSelect('viewer');
    const form = h('form', { class: 'form', novalidate: true }, field(t('mon.name'), name), field(t('user.role'), role));
    let created = null;
    const m = formModal(t('token.add'), form, async () => {
      created = await api('POST', '/api/tokens', { name: name.value, role: role.value });
      await refresh();
    });
    m.el.addEventListener('close', () => {
      if (!created) return;
      const code = h('code', { class: 'mono wrap', id: 'new-token' }, created.token);
      modal(t('token.created'), h('div', null, h('p', null, t('token.copy_now')), h('div', { class: 'copy-row' }, code,
        h('button', { class: 'btn', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(created.token); toast(t('common.copied'), 'ok'); } catch (e) { toast(t('common.copy_failed'), 'error'); } } }, t('common.copy')))),
        [{ label: t('common.close'), kind: 'primary', action: (c) => c() }]);
    });
  }

  async function refresh() {
    const d = await api('GET', '/api/tokens');
    clear(body).appendChild(d.tokens.length ? simpleTable([t('mon.name'), t('token.prefix'), t('user.role'), t('token.created_at'), t('token.last_used'), ''], d.tokens.map((x) => h('tr', null,
      h('td', { 'data-label': t('mon.name') }, x.name), h('td', { 'data-label': t('token.prefix'), class: 'mono' }, x.prefix + '…'),
      h('td', { 'data-label': t('user.role') }, t('role.' + x.role)), h('td', { 'data-label': t('token.created_at') }, fmtTime(x.createdAt)),
      h('td', { 'data-label': t('token.last_used') }, x.lastUsedAt ? fmtTime(x.lastUsedAt) : t('token.never')),
      h('td', { class: 'row-actions' }, h('button', { class: 'btn danger', type: 'button', onclick: () => removeItem('/api/tokens/' + x.id, x.name, refresh) }, t('token.revoke')))))) : emptyState(t('token.empty')));
  }
  await refresh();
  return null;
}

export async function audit(el) {
  if (adminOnly(el)) return null;
  const body = h('div');
  el.append(pageHead(t('nav.audit'), h('button', { class: 'btn', type: 'button', onclick: () => refresh() }, t('common.refresh'))), body);
  async function refresh() {
    const d = await api('GET', '/api/audit?limit=300');
    clear(body).appendChild(d.entries.length ? simpleTable([t('det.time'), t('audit.user'), t('audit.action'), t('audit.target'), t('audit.detail'), 'IP'], d.entries.map((e) => h('tr', null,
      h('td', { 'data-label': t('det.time') }, fmtTime(e.at)), h('td', { 'data-label': t('audit.user') }, e.user), h('td', { 'data-label': t('audit.action'), class: 'mono' }, e.action),
      h('td', { 'data-label': t('audit.target'), class: 'wrap' }, e.target || ''), h('td', { 'data-label': t('audit.detail'), class: 'wrap' }, e.detail || ''),
      h('td', { 'data-label': 'IP', class: 'mono' }, e.ip || '')))) : emptyState(t('audit.empty')));
  }
  await refresh();
  return null;
}

function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}

export async function settings(el) {
  if (adminOnly(el)) return null;
  const [d, m] = await Promise.all([api('GET', '/api/settings'), api('GET', '/api/monitors')]);
  const s = d.settings, sp = s.statusPage || { sections: [] };
  const num = (name, min, max) => h('input', { name, type: 'number', min, max, value: s[name] });
  const inst = h('input', { name: 'instanceName', required: true, maxlength: 60, value: s.instanceName });
  const nl = h('select', { name: 'notifyLang' }, LANGS.map(([c, n]) => h('option', { value: c, selected: s.notifyLang === c }, n)));
  const general = h('form', { class: 'form card', novalidate: true, id: 'settings-form' },
    h('h2', null, t('set.general')),
    h('div', { class: 'grid2' }, field(t('set.instance_name'), inst), field(t('set.notify_lang'), nl, t('set.notify_lang_hint'))),
    h('h3', null, t('set.retention')),
    h('div', { class: 'grid3' }, field(t('set.raw_days'), num('rawDays', 1, 90)), field(t('set.m1_days'), num('m1Days', 1, 365)), field(t('set.h1_days'), num('h1Days', 30, 1825))),
    h('h3', null, t('set.flapping')),
    h('div', { class: 'grid2' }, field(t('set.flap_threshold'), num('flapThreshold', 0, 50), t('set.flap_threshold_hint')), field(t('set.flap_window'), num('flapWindowSec', 60, 86400))),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn primary', type: 'submit' }, t('common.save'))));
  general.addEventListener('submit', async (e) => {
    e.preventDefault();
    const b = { instanceName: inst.value, notifyLang: nl.value };
    for (const k of ['rawDays', 'm1Days', 'h1Days', 'flapThreshold', 'flapWindowSec']) b[k] = Number(general.querySelector('[name=' + k + ']').value);
    try { await api('PUT', '/api/settings', b); session.info.instanceName = inst.value; toast(t('common.saved'), 'ok'); } catch (err) { showFormError(general, err); }
  });

  // 公开状态页
  const spOn = h('input', { type: 'checkbox', name: 'enabled', checked: !!sp.enabled, id: 'sp-enabled' });
  const spTitle = h('input', { name: 'title', required: true, maxlength: 80, value: sp.title || '' });
  const spDesc = h('textarea', { name: 'description', rows: 2, maxlength: 500 });
  spDesc.value = sp.description || '';
  const secBox = h('div', { class: 'sections' });
  function addSection(sec) {
    const picked = new Set(sec.monitorIds || []);
    const name = h('input', { value: sec.name || '', maxlength: 60, 'aria-label': t('sp.section_name'), placeholder: t('sp.section_name'), class: 'sec-name' });
    const box = h('div', { class: 'checklist', role: 'group', 'aria-label': t('scope.pick_monitors') }, m.monitors.map((x) =>
      h('label', { class: 'check' }, h('input', { type: 'checkbox', value: x.id, checked: picked.has(x.id) }), x.name)));
    const row = h('div', { class: 'section-edit' }, h('div', { class: 'copy-row' }, name,
      h('button', { class: 'btn danger', type: 'button', onclick: () => row.remove() }, t('common.remove'))), box);
    secBox.appendChild(row);
  }
  (sp.sections || []).forEach(addSection);
  const spForm = h('form', { class: 'form card', novalidate: true, id: 'statuspage-form' },
    h('h2', null, t('sp.config_title')), h('p', { class: 'hint' }, t('sp.config_hint')),
    h('label', { class: 'check' }, spOn, t('sp.enable')),
    field(t('sp.title'), spTitle), field(t('sp.description'), spDesc),
    h('h3', null, t('sp.sections')), secBox,
    h('div', null, h('button', { class: 'btn', type: 'button', id: 'add-section', onclick: () => addSection({}) }, t('sp.add_section'))),
    h('div', { class: 'form-actions' }, h('a', { class: 'btn', href: '/status', target: '_blank', rel: 'noopener' }, t('sp.open')),
      h('button', { class: 'btn primary', type: 'submit' }, t('common.save'))));
  spForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sections = [...secBox.children].map((row) => ({ name: row.querySelector('.sec-name').value,
      monitorIds: [...row.querySelectorAll('input[type=checkbox]:checked')].map((x) => Number(x.value)) }));
    try {
      await api('PUT', '/api/settings', { statusPage: { enabled: spOn.checked, title: spTitle.value, description: spDesc.value, sections } });
      session.info.statusPageEnabled = spOn.checked;
      toast(t('common.saved'), 'ok');
    } catch (err) { showFormError(spForm, err); }
  });

  // 数据：导出 / 导入 / 备份
  const file = h('input', { type: 'file', accept: 'application/json,.json', 'aria-label': t('set.import') });
  const applySet = h('input', { type: 'checkbox' });
  const dataCard = h('div', { class: 'card' }, h('h2', null, t('set.data')),
    h('div', { class: 'toolbar' },
      h('button', { class: 'btn', type: 'button', onclick: async () => {
        try { const doc = await api('GET', '/api/export'); download('pulsewatch-export.json', new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' })); } catch (e) { toast(e.message, 'error'); }
      } }, t('set.export')),
      h('button', { class: 'btn', type: 'button', onclick: async () => {
        try {
          const res = await fetch('/api/admin/backup', { credentials: 'same-origin', headers: { 'Accept-Language': lang() } });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          download('pulsewatch-backup.zip', await res.blob());
        } catch (e) { toast(e.message, 'error'); }
      } }, t('set.backup'))),
    h('p', { class: 'hint' }, t('set.export_hint')),
    h('h3', null, t('set.import')), h('div', { class: 'toolbar' }, file, h('label', { class: 'check' }, applySet, t('set.import_settings')),
      h('button', { class: 'btn', type: 'button', onclick: async () => {
        if (!file.files.length) { toast(t('set.import_pick'), 'error'); return; }
        try {
          const doc = JSON.parse(await file.files[0].text());
          const r = await api('POST', '/api/import' + (applySet.checked ? '?applySettings=1' : ''), doc);
          toast(t('set.import_done', { added: r.monitors.added, skipped: r.monitors.skipped }), 'ok');
        } catch (e) { toast(e instanceof SyntaxError ? t('set.import_bad') : e.message, 'error'); }
      } }, t('set.import_run'))));

  const st = d.storage, rt = d.runtime;
  const infoCard = h('div', { class: 'card' }, h('h2', null, t('set.system')), h('dl', { class: 'kv' },
    h('dt', null, t('set.version')), h('dd', null, rt.version + ' (Java ' + rt.java + ')'),
    h('dt', null, t('set.listen')), h('dd', { class: 'mono' }, rt.host + ':' + rt.port),
    h('dt', null, t('set.data_dir')), h('dd', { class: 'mono wrap' }, rt.dataDir),
    h('dt', null, t('set.private_targets')), h('dd', null, rt.denyPrivateTargets ? t('set.denied') : t('set.allowed')),
    h('dt', null, t('set.concurrency')), h('dd', null, rt.maxConcurrency),
    h('dt', null, t('set.storage_raw')), h('dd', null, fmtBytes(st.rawBytes) + ' · ' + t('set.records', { n: st.rawRecords })),
    h('dt', null, t('set.storage_rollup')), h('dd', null, fmtBytes(st.m1Bytes + st.h1Bytes)),
    h('dt', null, t('set.recovered')), h('dd', null, t('set.recovered_text', { t: st.truncatedBytes, c: st.corruptBytes }))),
    h('p', { class: 'hint' }, t('set.runtime_hint')));
  el.append(pageHead(t('nav.settings')), general, spForm, dataCard, infoCard);
  return null;
}

function download(name, blob) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function account(el) {
  const cur = h('input', { name: 'current', type: 'password', autocomplete: 'current-password', required: true });
  const pw = h('input', { name: 'password', type: 'password', autocomplete: 'new-password', required: true, minlength: 10 });
  const pw2 = h('input', { name: 'password2', type: 'password', autocomplete: 'new-password', required: true });
  const form = h('form', { class: 'form card narrow', novalidate: true }, h('h2', null, t('acct.change_password')),
    field(t('acct.current'), cur), field(t('user.new_password'), pw, t('auth.password_hint')), field(t('auth.password_repeat'), pw2),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn primary', type: 'submit' }, t('common.save'))));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (pw.value !== pw2.value) { showFormError(form, { field: 'password2', message: t('auth.mismatch') }); return; }
    try {
      await api('PUT', '/api/account/password', { current: cur.value, password: pw.value });
      form.reset();
      showFormError(form, {});
      toast(t('acct.changed'), 'ok');
    } catch (err) { if (err.field) showFormError(form, err); else toast(err.message, 'error'); }
  });
  el.append(pageHead(t('nav.account')), h('dl', { class: 'kv card narrow' }, h('dt', null, t('auth.username')), h('dd', null, session.user.username),
    h('dt', null, t('user.role')), h('dd', null, t('role.' + session.user.role))), form);
  return null;
}

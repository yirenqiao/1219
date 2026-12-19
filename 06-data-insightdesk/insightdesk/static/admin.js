'use strict';
/* 管理：用户、审计日志、存储与备份、系统设置、Webhook 投递记录。 */

(() => {
  const ROLES = ['viewer', 'editor', 'admin'];
  const TABS = ['users', 'audit', 'storage', 'settings', 'deliveries'];

  function showTemp(username, password) {
    const input = h('input', { type: 'text', readOnly: true, value: password, id: 'temp-password', 'aria-label': t('admin.temp_password') });
    modal(t('admin.temp_password'), [h('p', null, t('admin.temp_password_hint', { name: username })), input], [{ label: t('action.close'), primary: true }]);
  }

  async function users(box) {
    const { users: list } = await api('GET', '/api/admin/users');
    const reload = () => App.route();
    const add = () => {
      const username = h('input', { type: 'text', maxLength: 64, required: true, autocapitalize: 'none', spellcheck: false });
      const display = h('input', { type: 'text', maxLength: 80 });
      const role = select(ROLES.map((r) => ({ value: r, label: t('role.' + r) })), 'viewer');
      modal(t('admin.add_user'), [field(t('auth.username'), username), field(t('auth.display_name'), display), field(t('admin.role'), role, t('admin.role_hint'))], [
        { label: t('action.cancel') },
        { label: t('action.create'), primary: true, run: async () => {
          const res = await api('POST', '/api/admin/users', { username: username.value.trim(), display_name: display.value.trim(), role: role.value });
          reload();
          setTimeout(() => showTemp(res.user.username, res.temp_password), 50);
        } }]);
    };
    put(box, h('div', { class: 'page-head' }, h('h2', null, t('admin.tab_users')), h('button', { type: 'button', class: 'btn btn-primary', id: 'add-user', onclick: add }, t('admin.add_user'))),
      h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
        h('thead', null, h('tr', null, ['auth.username', 'auth.display_name', 'admin.role', 'admin.status', 'admin.last_login', 'common.actions'].map((k) => h('th', { scope: 'col' }, t(k))))),
        h('tbody', null, list.map((u) => {
          const role = select(ROLES.map((r) => ({ value: r, label: t('role.' + r) })), u.role, { 'aria-label': t('admin.role') });
          role.addEventListener('change', async () => {
            try { await api('PATCH', '/api/admin/users/' + u.id, { role: role.value }); toast(t('common.saved')); u.role = role.value; } catch (err) { role.value = u.role; report(err); }
          });
          return h('tr', null, h('td', null, u.username, u.id === session.user.id ? [' ', badge(t('admin.you'))] : null), h('td', null, u.display_name), h('td', null, role),
            h('td', null, badge(t(u.active ? 'admin.active' : 'admin.inactive'), u.active ? 'good' : 'bad')), h('td', null, u.last_login_at ? fmtTime(u.last_login_at) : '–'),
            h('td', { class: 'row-actions' },
              h('button', { type: 'button', class: 'btn btn-small', onclick: (e) => busy(e.currentTarget, async () => { await api('PATCH', '/api/admin/users/' + u.id, { active: !u.active }); reload(); }) }, t(u.active ? 'admin.deactivate' : 'admin.activate')),
              h('button', { type: 'button', class: 'btn btn-small', onclick: async (e) => {
                if (!await confirmBox(t('admin.reset_confirm', { name: u.username }), t('admin.reset_password'))) return;
                busy(e.currentTarget, async () => { const r = await api('POST', `/api/admin/users/${u.id}/reset-password`, {}); showTemp(u.username, r.temp_password); });
              } }, t('admin.reset_password'))));
        })))));
  }

  async function audit(box) {
    const st = { offset: 0, limit: 50 };
    const body = h('div');
    put(box, h('h2', null, t('admin.tab_audit')), body);
    async function load() {
      put(clear(body), loading());
      const res = await api('GET', `/api/admin/audit?limit=${st.limit}&offset=${st.offset}`);
      put(clear(body), h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
        h('thead', null, h('tr', null, ['admin.audit_time', 'admin.audit_user', 'admin.audit_action', 'admin.audit_target', 'admin.audit_detail', 'admin.audit_ip'].map((k) => h('th', { scope: 'col' }, t(k))))),
        h('tbody', null, res.entries.map((e) => h('tr', null, h('td', null, fmtTime(e.ts)), h('td', null, e.username || '–'), h('td', null, h('code', null, e.action)), h('td', null, e.target || ''),
          h('td', { class: 'detail' }, Object.keys(e.detail || {}).length ? JSON.stringify(e.detail) : ''), h('td', null, e.ip || '')))))),
      h('div', { class: 'pager' },
        h('button', { type: 'button', class: 'btn btn-small', disabled: st.offset === 0, onclick: () => { st.offset = Math.max(0, st.offset - st.limit); load().catch(report); } }, t('common.prev')),
        h('span', null, t('common.row_range_total', { from: fmtNum(res.entries.length ? st.offset + 1 : 0), to: fmtNum(st.offset + res.entries.length), total: fmtNum(res.total) })),
        h('button', { type: 'button', class: 'btn btn-small', disabled: st.offset + res.entries.length >= res.total, onclick: () => { st.offset += st.limit; load().catch(report); } }, t('common.next'))));
    }
    await load();
  }

  async function storage(box) {
    const s = await api('GET', '/api/admin/storage');
    const file = h('input', { type: 'file', accept: '.zip', id: 'restore-file' });
    put(box, h('h2', null, t('admin.tab_storage')),
      h('div', { class: 'kpis' },
        h('div', { class: 'kpi' }, h('span', null, t('admin.size_data')), h('strong', null, fmtBytes(s.data_bytes))),
        h('div', { class: 'kpi' }, h('span', null, t('admin.size_meta')), h('strong', null, fmtBytes(s.meta_bytes))),
        h('div', { class: 'kpi' }, h('span', null, t('admin.size_uploads')), h('strong', null, fmtBytes(s.uploads_bytes))),
        h('div', { class: 'kpi' }, h('span', null, t('admin.size_reports')), h('strong', null, fmtBytes(s.reports_bytes)))),
      h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
        h('thead', null, h('tr', null, h('th', { scope: 'col' }, t('datasets.col_name')), h('th', { scope: 'col', class: 'num' }, t('datasets.col_rows')), h('th', { scope: 'col', class: 'num' }, t('admin.size')))),
        h('tbody', null, s.datasets.map((d) => h('tr', null, h('td', null, h('a', { href: '#/datasets/' + d.id }, d.name)), h('td', { class: 'num' }, d.kind === 'view' ? '–' : fmtNum(d.row_count)), h('td', { class: 'num' }, d.bytes == null ? '–' : fmtBytes(d.bytes))))))),
      h('h2', null, t('admin.backup')), h('p', { class: 'hint' }, t('admin.backup_hint')),
      h('button', { type: 'button', class: 'btn btn-primary', id: 'backup-btn', onclick: (e) => busy(e.currentTarget, () => apiDownload('POST', '/api/admin/backup', {}, 'insightdesk-backup.zip')) }, t('admin.backup_download')),
      h('h2', null, t('admin.restore')), h('p', { class: 'hint' }, t('admin.restore_hint')),
      h('div', { class: 'filter-row' }, file, h('button', { type: 'button', class: 'btn btn-danger', id: 'restore-btn', onclick: async (e) => {
        const f = file.files[0];
        if (!f) { toast(t('admin.restore_pick'), 'error'); return; }
        if (!await confirmBox(t('admin.restore_confirm'), t('admin.restore'), true)) return;
        busy(e.currentTarget, async () => {
          const res = await apiRaw('POST', '/api/admin/restore', f, true);
          if (!res.ok) throw await failFrom(res);
          toast(t('admin.restored'));
          setTimeout(() => location.reload(), 800);
        });
      } }, t('admin.restore'))));
  }

  async function settings(box) {
    const { settings: s } = await api('GET', '/api/admin/settings');
    const site = h('input', { type: 'text', value: s.site_name, maxLength: 60, required: true });
    const lang = select(I18N.LANGS.map((l) => ({ value: l, label: I18N.NAMES[l] })), s.default_lang);
    const tz = h('input', { type: 'text', value: s.default_timezone, maxLength: 64, required: true, list: 'tz-all' });
    const week = select([{ value: 'monday', label: t('weekday.0') }, { value: 'sunday', label: t('weekday.6') }], s.week_start);
    let zones = [];
    try { zones = Intl.supportedValuesOf('timeZone'); } catch { zones = []; }
    put(box, h('h2', null, t('admin.tab_settings')), h('form', { class: 'form-narrow', onsubmit: (e) => { e.preventDefault(); busy(e.submitter, async () => {
      const res = await api('PUT', '/api/admin/settings', { site_name: site.value.trim(), default_lang: lang.value, default_timezone: tz.value.trim(), week_start: week.value });
      session.settings.site_name = res.settings.site_name; session.settings.default_timezone = res.settings.default_timezone;
      toast(t('common.saved'));
      App.route();
    }); } },
    field(t('admin.site_name'), site), field(t('admin.default_lang'), lang, t('admin.default_lang_hint')),
    field(t('admin.default_timezone'), tz, t('admin.default_timezone_hint')), h('datalist', { id: 'tz-all' }, zones.map((z) => h('option', { value: z }))),
    field(t('admin.week_start'), week),
    h('button', { type: 'submit', class: 'btn btn-primary' }, t('action.save'))));
  }

  async function deliveries(box) {
    const { deliveries: list } = await api('GET', '/api/admin/deliveries');
    put(box, h('h2', null, t('admin.tab_deliveries')), h('p', { class: 'hint' }, t('admin.deliveries_hint')),
      list.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
        h('thead', null, h('tr', null, ['admin.audit_time', 'admin.delivery_kind', 'admin.delivery_target', 'admin.delivery_attempt', 'admin.status', 'admin.delivery_error'].map((k) => h('th', { scope: 'col' }, t(k))))),
        h('tbody', null, list.map((d) => h('tr', null, h('td', null, fmtTime(d.ts)), h('td', null, d.kind + (d.ref_id ? ' #' + d.ref_id : '')), h('td', null, d.target), h('td', { class: 'num' }, String(d.attempt)),
          h('td', null, badge(d.ok ? 'OK' : (d.status_code ? String(d.status_code) : '✕'), d.ok ? 'good' : 'bad')), h('td', null, d.error || ''))))))
        : h('p', { class: 'empty' }, t('admin.no_deliveries')));
  }

  const RENDER = { users, audit, storage, settings, deliveries };
  Views.admin = async (view, args) => {
    const cur = TABS.includes(args[0]) ? args[0] : 'users';
    put(view, pageHeader(t('nav.admin')),
      h('div', { class: 'tabs', role: 'tablist' }, TABS.map((name) => h('a', { href: '#/admin/' + name, role: 'tab', class: name === cur ? 'active' : '', 'aria-selected': String(name === cur) }, t('admin.tab_' + name)))));
    const box = h('div', { class: 'card tab-body' }, loading());
    put(view, box);
    const inner = h('div');
    await RENDER[cur](inner);
    put(clear(box), inner);
  };
})();

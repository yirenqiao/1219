'use strict';
/* 数据集：列表、数据预览、数据画像、设置。 */

(() => {
  const TYPES = ['integer', 'real', 'boolean', 'date', 'datetime', 'text'];

  async function loadSamples(btn) {
    await busy(btn, async () => {
      const res = await api('POST', '/api/samples', { lang: I18N.lang });
      toast(t('datasets.samples_loaded'));
      App.go('#/dashboards/' + res.dashboard_id);
    });
  }

  async function list(view) {
    put(view, loading());
    const { datasets } = await api('GET', '/api/datasets');
    clear(view);
    const actions = [];
    if (canEdit()) {
      actions.push(h('button', { type: 'button', class: 'btn', onclick: (e) => loadSamples(e.currentTarget) }, t('datasets.load_samples')),
        h('a', { class: 'btn btn-primary', href: '#/import' }, t('datasets.import')));
    }
    put(view, pageHeader(t('nav.datasets'), ...actions));
    if (!datasets.length) {
      put(view, h('div', { class: 'card empty-state' }, h('h2', null, t('datasets.empty_title')),
        h('p', null, t(canEdit() ? 'datasets.empty_editor' : 'datasets.empty_viewer'))));
      return;
    }
    const rows = datasets.map((d) => h('tr', null,
      h('td', null, h('a', { href: '#/datasets/' + d.id }, d.name), d.kind === 'view' ? [' ', badge(t('datasets.view'))] : null),
      h('td', null, h('code', null, d.table_name)),
      h('td', { class: 'num' }, d.kind === 'view' ? '–' : fmtNum(d.row_count)),
      h('td', { class: 'num' }, fmtNum(d.columns.length)),
      h('td', null, t('vis.' + d.visibility)),
      h('td', null, d.owner || '–'),
      h('td', null, fmtTime(d.updated_at))));
    put(view, h('div', { class: 'card table-wrap' }, h('table', { class: 'data' },
      h('thead', null, h('tr', null, ['datasets.col_name', 'datasets.col_table', 'datasets.col_rows', 'datasets.col_columns', 'common.visibility', 'common.owner', 'common.updated']
        .map((k, i) => h('th', { scope: 'col', class: i === 2 || i === 3 ? 'num' : '' }, t(k))))),
      h('tbody', null, rows))));
  }

  // ---------- 预览 ----------
  async function previewTab(box, ds) {
    const state = { offset: 0, sort: null, desc: false, limit: 100 };
    async function load() {
      put(clear(box), loading());
      const qs = new URLSearchParams({ limit: state.limit, offset: state.offset });
      if (state.sort != null) { qs.set('sort', state.sort); if (state.desc) qs.set('dir', 'desc'); }
      let data;
      try { data = await api('GET', `/api/datasets/${ds.id}/rows?${qs}`); } catch (err) { put(clear(box), h('p', { class: 'form-error', role: 'alert' }, err.message)); return; }
      clear(box);
      const cols = data.columns.map((c) => ({ label: c.name, type: c.type, name: c.name }));
      put(box, dataTable(cols, data.rows, {
        onSort: (i) => { const n = cols[i].name; if (state.sort === n) state.desc = !state.desc; else { state.sort = n; state.desc = false; } state.offset = 0; load(); },
        sorted: state.sort == null ? null : { index: cols.findIndex((c) => c.name === state.sort), desc: state.desc },
      }));
      put(box, h('div', { class: 'pager' },
        h('button', { type: 'button', class: 'btn btn-small', disabled: state.offset === 0, onclick: () => { state.offset = Math.max(0, state.offset - state.limit); load(); } }, t('common.prev')),
        h('span', null, t('common.row_range', { from: fmtNum(data.rows.length ? state.offset + 1 : 0), to: fmtNum(state.offset + data.rows.length) })),
        h('button', { type: 'button', class: 'btn btn-small', disabled: !data.has_more, onclick: () => { state.offset += state.limit; load(); } }, t('common.next'))));
    }
    await load();
  }

  // ---------- 画像 ----------
  function miniHistogram(bins) {
    const w = 220; const hgt = 56;
    const max = Math.max(1, ...bins.map((b) => b.count));
    const bw = w / bins.length;
    const els = bins.map((b, i) => ({ k: 'rect', x: i * bw + 0.5, y: hgt - (b.count / max) * (hgt - 2), w: Math.max(bw - 1, 0.5), h: (b.count / max) * (hgt - 2), fill: '#257de0', tip: `${fmtNum(b.x0)} – ${fmtNum(b.x1)}\n${t('profile.count')}: ${fmtNum(b.count)}` }));
    const box = h('div', { class: 'mini-hist' });
    Charts.render(box, { w, h: hgt, els, desc: t('profile.histogram') }, '');
    return box;
  }
  function warningText(w) { return t('quality.' + w.code, { count: fmtNum(w.count || 0), pct: w.pct == null ? '' : w.pct }); }
  function statRow(label, value, wide) { return value == null || value === '' ? null : h('div', { class: wide ? 'stat wide' : 'stat' }, h('span', null, label), h('strong', null, value)); }

  function columnCard(c, rowCount) {
    const isNum = ['integer', 'real', 'boolean'].includes(c.type);
    const stats = h('div', { class: 'stats' },
      statRow(t('profile.missing'), `${fmtNum(c.missing)} (${fmtPct(c.missing_pct)})`),
      statRow(t('profile.distinct'), fmtNum(c.distinct)),
      c.min != null ? statRow(t('profile.min'), isNum ? fmtNum(c.min) : String(c.min)) : null,
      c.max != null ? statRow(t('profile.max'), isNum ? fmtNum(c.max) : String(c.max)) : null,
      isNum && c.mean != null ? statRow(t('profile.mean'), fmtNum(c.mean)) : null,
      isNum && c.median != null ? statRow(t('profile.median'), fmtNum(c.median)) : null,
      isNum && c.stddev != null ? statRow(t('profile.stddev'), fmtNum(c.stddev)) : null,
      isNum && c.q1 != null ? statRow(t('profile.quartiles'), `${fmtNum(c.q1)} / ${fmtNum(c.q3)}`, true) : null,
      isNum && c.outliers != null ? statRow(t('profile.outliers'), fmtNum(c.outliers)) : null,
      c.avg_length != null ? statRow(t('profile.length'), `${fmtNum(c.min_length)} – ${fmtNum(c.max_length)}`) : null);
    const top = h('ol', { class: 'top-values' }, (c.top || []).slice(0, 8).map((v) => {
      const share = rowCount ? v.count / rowCount : 0;
      const bar = h('span', { class: 'bar' });
      bar.style.width = Math.max(2, Math.round(share * 100)) + '%';
      return h('li', null, h('span', { class: 'tv-label', title: String(v.value) }, c.type === 'boolean' ? (v.value === 1 ? t('common.yes') : t('common.no')) : String(v.value)),
        h('span', { class: 'tv-bar' }, bar), h('span', { class: 'tv-count' }, fmtNum(v.count)));
    }));
    return h('section', { class: 'card col-card' },
      h('header', null, h('h3', { title: c.name }, c.name), badge(t('type.' + c.type))),
      (c.warnings || []).length ? h('ul', { class: 'warnings' }, c.warnings.map((w) => h('li', null, warningText(w)))) : null,
      stats,
      isNum && c.histogram && c.histogram.length > 1 ? miniHistogram(c.histogram) : null,
      (c.top || []).length ? h('h4', null, t('profile.top_values')) : null, top);
  }

  async function profileTab(box, ds, force) {
    put(clear(box), loading());
    const bar = h('div', { class: 'progress hidden', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' }, h('span'));
    put(box, bar);
    let res;
    try {
      res = await api('GET', `/api/datasets/${ds.id}/profile${force ? '?refresh=1' : ''}`);
    } catch (err) { put(clear(box), h('p', { class: 'form-error', role: 'alert' }, err.message)); return; }
    let p = res.profile;
    if (!p) {
      bar.classList.remove('hidden');
      try {
        p = await pollJob(res.job, (j) => { bar.firstChild.style.width = Math.round(j.progress * 100) + '%'; bar.setAttribute('aria-valuenow', String(Math.round(j.progress * 100))); });
      } catch (err) { put(clear(box), h('p', { class: 'form-error', role: 'alert' }, err.message)); return; }
    }
    if (!box.isConnected) return;
    clear(box);
    put(box, h('div', { class: 'kpis' },
      h('div', { class: 'kpi' }, h('span', null, t('profile.rows')), h('strong', null, fmtNum(p.row_count))),
      h('div', { class: 'kpi' }, h('span', null, t('profile.columns')), h('strong', null, fmtNum(p.column_count))),
      h('div', { class: 'kpi' }, h('span', null, t('profile.duplicates')), h('strong', null, p.duplicates == null ? '–' : fmtNum(p.duplicates))),
      h('div', { class: 'kpi' }, h('span', null, t('profile.warnings')), h('strong', null, fmtNum(p.warnings.length + p.columns.reduce((n, c) => n + c.warnings.length, 0))))),
    h('p', { class: 'muted' }, t('profile.computed', { time: fmtTime(p.computed_at), ms: fmtNum(p.elapsed_ms) }), ' ',
      h('button', { type: 'button', class: 'btn btn-small', onclick: () => profileTab(box, ds, true) }, t('profile.recompute'))),
    p.warnings.length ? h('ul', { class: 'warnings card' }, p.warnings.map((w) => h('li', null, warningText(w)))) : null,
    h('div', { class: 'col-grid' }, p.columns.map((c) => columnCard(c, p.row_count))));
  }

  // ---------- 设置 ----------
  function settingsTab(box, ds) {
    clear(box);
    if (!ds.can_edit) {
      put(box, h('div', { class: 'card' }, h('p', null, ds.description || t('datasets.no_description')), h('p', { class: 'muted' }, t('datasets.readonly'))));
      return;
    }
    const name = h('input', { type: 'text', value: ds.name, maxLength: 120, required: true });
    const tname = h('input', { type: 'text', value: ds.table_name, maxLength: 60, required: true, disabled: ds.kind === 'view', spellcheck: false });
    const desc = h('textarea', { rows: 3, maxLength: 2000 }, ds.description || '');
    const vis = visibilitySelect(ds.visibility);
    const sql = ds.kind === 'view' ? h('textarea', { rows: 8, class: 'code', spellcheck: false }, ds.sql || '') : null;
    put(box, h('form', { class: 'card form-narrow', onsubmit: (e) => { e.preventDefault(); busy(e.submitter, async () => {
      if (ds.kind === 'view') {
        await api('PUT', '/api/views/' + ds.id, { name: name.value.trim(), description: desc.value, visibility: vis.value, sql: sql.value });
      } else {
        await api('PATCH', '/api/datasets/' + ds.id, { name: name.value.trim(), description: desc.value, visibility: vis.value, table_name: tname.value.trim() });
      }
      toast(t('common.saved'));
      App.route();
    }); } },
    field(t('common.name'), name),
    field(t('datasets.col_table'), tname, t('datasets.table_hint')),
    field(t('common.description'), desc),
    field(t('common.visibility'), vis, t('vis.hint')),
    sql ? field(t('datasets.view_sql'), sql) : null,
    h('button', { type: 'submit', class: 'btn btn-primary' }, t('action.save'))));
    const info = ds.import_info || {};
    if (info.at) {
      put(box, h('div', { class: 'card form-narrow' }, h('h3', null, t('datasets.last_import')),
        h('p', null, t('datasets.last_import_info', { file: ds.source_name || '–', time: fmtTime(info.at), rows: fmtNum(info.rows || 0), errors: fmtNum(info.errors_total || 0) }))));
    }
    put(box, h('div', { class: 'card form-narrow danger-zone' }, h('h3', null, t('datasets.delete_title')), h('p', null, t('datasets.delete_hint')),
      h('button', { type: 'button', class: 'btn btn-danger', onclick: async (e) => {
        if (!await confirmBox(t('datasets.delete_confirm', { name: ds.name }), t('action.delete'), true)) return;
        busy(e.currentTarget, async () => { await api('DELETE', '/api/datasets/' + ds.id); toast(t('common.deleted')); App.go('#/datasets'); });
      } }, t('action.delete'))));
  }

  async function detail(view, id, tab) {
    put(view, loading());
    const { dataset: ds } = await api('GET', '/api/datasets/' + encodeURIComponent(id));
    clear(view);
    const exportBtn = (fmt) => h('button', { type: 'button', class: 'btn btn-small', onclick: (e) => busy(e.currentTarget, async () => {
      const r = await apiDownload('GET', `/api/datasets/${ds.id}/export?format=${fmt}`, undefined, ds.name + '.' + fmt);
      if (r.truncated) toast(t('export.truncated'));
    }) }, fmt.toUpperCase());
    const actions = [h('a', { class: 'btn', href: '#/explore?dataset=' + ds.id }, t('nav.explore'))];
    if (ds.can_edit && ds.kind === 'table') actions.push(h('a', { class: 'btn', href: '#/import?dataset=' + ds.id }, t('datasets.add_data')));
    put(view, h('p', { class: 'crumbs' }, h('a', { href: '#/datasets' }, t('nav.datasets'))),
      pageHeader(ds.name, ...actions),
      h('p', { class: 'muted' }, h('code', null, ds.table_name), ' · ', ds.kind === 'view' ? t('datasets.view') : t('datasets.rows_n', { n: fmtNum(ds.row_count) }),
        ' · ', t('datasets.columns_n', { n: fmtNum(ds.columns.length) }), ' · ', t('vis.' + ds.visibility), ' · ', t('common.owner'), ': ', ds.owner || '–'),
      ds.description ? h('p', null, ds.description) : null,
      h('div', { class: 'export-row' }, h('span', { class: 'muted' }, t('export.label')), exportBtn('csv'), exportBtn('xlsx'), exportBtn('json')));
    const tabs = ['preview', 'profile', 'columns', 'settings'];
    const cur = tabs.includes(tab) ? tab : 'preview';
    put(view, h('div', { class: 'tabs', role: 'tablist' }, tabs.map((name) => h('a', { href: `#/datasets/${ds.id}/${name}`, role: 'tab', class: name === cur ? 'active' : '', 'aria-selected': String(name === cur) }, t('datasets.tab_' + name)))));
    const box = h('div', { class: 'tab-body' });
    put(view, box);
    if (cur === 'preview') await previewTab(box, ds);
    else if (cur === 'profile') await profileTab(box, ds, false);
    else if (cur === 'columns') {
      put(box, h('div', { class: 'card table-wrap' }, h('table', { class: 'data' },
        h('thead', null, h('tr', null, h('th', { scope: 'col' }, '#'), h('th', { scope: 'col' }, t('datasets.col_name')), h('th', { scope: 'col' }, t('common.type')))),
        h('tbody', null, ds.columns.map((c, i) => h('tr', null, h('td', null, String(i + 1)), h('td', null, h('code', null, c.name)), h('td', null, t('type.' + c.type))))))));
    } else settingsTab(box, ds);
  }

  Views.datasets = (view, args) => (args[0] ? detail(view, args[0], args[1]) : list(view));
  window.DatasetTypes = TYPES;
})();

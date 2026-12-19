'use strict';
/* SQL 工作台：结构浏览、编辑与执行、分页、参数、历史、保存的查询、执行计划、导出、存为视图。 */

(() => {
  const PAGE = 200;

  /** 找出 SQL 里的 :name 形式的参数（先去掉字符串和注释，避免误判）。 */
  function findParams(sql) {
    const stripped = sql.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""').replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
    const out = [];
    const re = /(^|[^:\w]):([A-Za-z_]\w*)/g;
    let m;
    while ((m = re.exec(stripped))) if (!out.includes(m[2])) out.push(m[2]);
    return out;
  }

  Views.sql = async (view, _args, query) => {
    const [dsRes, qRes] = await Promise.all([api('GET', '/api/datasets'), api('GET', '/api/queries')]);
    const st = { queryId: null, name: '', description: '', visibility: 'private', defs: [], values: {}, offset: 0, lastSql: '', lastParams: null, canEdit: true };
    let alive = true;
    const editor = h('textarea', { class: 'code sql-editor', id: 'sql-editor', spellcheck: false, rows: 10, 'aria-label': t('sql.editor'), placeholder: t('sql.placeholder') });
    const paramsBox = h('div', { class: 'row sql-params' });
    const msg = h('div', { class: 'sql-msg', role: 'status' });
    const resultBox = h('div', { class: 'card result-card' }, h('p', { class: 'empty' }, t('sql.no_result')));
    const titleEl = h('span', { class: 'muted' });
    const sideSaved = h('div');
    const sideHistory = h('div');

    function insert(text) {
      const s = editor.selectionStart; const e = editor.selectionEnd;
      editor.setRangeText(text, s, e, 'end');
      editor.focus();
      syncParams();
    }
    const quoteIdent = (name) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : '"' + name.replace(/"/g, '""') + '"');

    function paramValues() {
      const names = findParams(editor.value);
      const out = {};
      names.forEach((n) => {
        const def = st.defs.find((d) => d.name === n);
        let v = st.values[n];
        if (v === undefined || v === '') v = def && def.default != null ? def.default : null;
        if (typeof v === 'string' && (!def || def.type === 'number') && /^-?\d+(\.\d+)?$/.test(v.trim()) && !(def && def.type === 'text')) v = Number(v);
        out[n] = v;
      });
      return names.length ? out : null;
    }
    function syncParams() {
      const names = findParams(editor.value);
      const have = Array.from(paramsBox.querySelectorAll('input')).map((i) => i.dataset.name);
      if (names.join('\n') === have.join('\n')) return;
      clear(paramsBox);
      names.forEach((n) => {
        const def = st.defs.find((d) => d.name === n);
        const input = h('input', { type: def && def.type === 'date' ? 'date' : 'text', value: st.values[n] != null ? st.values[n] : (def && def.default != null ? def.default : ''), dataset: { name: n } });
        input.addEventListener('input', () => { st.values[n] = input.value; });
        put(paramsBox, field(':' + n, input));
      });
    }
    editor.addEventListener('input', debounce(syncParams, 250));

    function showResult(res) {
      clear(resultBox);
      const cols = res.columns.map((c) => ({ label: c.name, type: c.type }));
      put(resultBox, h('p', { class: 'muted result-meta' }, t('sql.result_meta', { rows: fmtNum(res.rows.length), ms: fmtNum(res.elapsed_ms) }),
        res.truncated ? ' · ' + t('sql.truncated') : ''),
      dataTable(cols, res.rows),
      h('div', { class: 'pager' },
        h('button', { type: 'button', class: 'btn btn-small', disabled: res.offset === 0, onclick: (e) => busy(e.currentTarget, () => exec(Math.max(0, res.offset - PAGE))) }, t('common.prev')),
        h('span', null, t('common.row_range', { from: fmtNum(res.rows.length ? res.offset + 1 : 0), to: fmtNum(res.offset + res.rows.length) })),
        h('button', { type: 'button', class: 'btn btn-small', id: 'sql-next', disabled: !res.has_more, onclick: (e) => busy(e.currentTarget, () => exec(res.offset + PAGE)) }, t('common.next'))));
    }
    async function exec(offset) {
      const fresh = offset === undefined;
      if (fresh) { st.lastSql = editor.value; st.lastParams = paramValues(); }
      clear(msg);
      try {
        const res = await api('POST', '/api/sql/run', { sql: st.lastSql, params: st.lastParams, limit: PAGE, offset: fresh ? 0 : offset });
        if (!alive) return;
        showResult(res);
      } catch (err) {
        if (err.sessionExpired) return;
        put(clear(resultBox), h('p', { class: 'form-error', role: 'alert', id: 'sql-error' }, err.message));
      }
      if (fresh) loadHistory();
    }
    async function explain() {
      const res = await api('POST', '/api/sql/explain', { sql: editor.value, params: paramValues() });
      put(clear(resultBox), h('h3', null, t('sql.plan')), dataTable(res.columns.map((c) => ({ label: c })), res.rows));
    }

    function renderSaved() {
      clear(sideSaved);
      if (!qRes.queries.length) { put(sideSaved, h('p', { class: 'muted' }, t('sql.no_saved'))); return; }
      put(sideSaved, h('ul', { class: 'side-list' }, qRes.queries.map((q) => h('li', null,
        h('button', { type: 'button', class: 'link-btn', onclick: () => openQuery(q) }, q.name)))));
    }
    function openQuery(q) {
      st.queryId = q.id; st.name = q.name; st.description = q.description || ''; st.visibility = q.visibility; st.defs = q.params || []; st.values = {}; st.canEdit = q.can_edit;
      editor.value = q.sql;
      titleEl.textContent = q.name;
      clear(paramsBox);
      syncParams();
      history.replaceState(null, '', '#/sql?query=' + q.id);
    }
    async function loadHistory() {
      let res;
      try { res = await api('GET', '/api/sql/history'); } catch { return; }
      if (!alive) return;
      clear(sideHistory);
      if (!res.history.length) { put(sideHistory, h('p', { class: 'muted' }, t('sql.no_history'))); return; }
      put(sideHistory, h('ul', { class: 'side-list' }, res.history.slice(0, 30).map((it) => h('li', null,
        h('button', { type: 'button', class: 'link-btn mono', title: fmtTime(it.ts) + (it.error ? ' · ' + it.error : ''), onclick: () => { editor.value = it.sql; syncParams(); editor.focus(); } },
          (it.error ? '⚠ ' : '') + it.sql.replace(/\s+/g, ' ').slice(0, 70))))),
      h('button', { type: 'button', class: 'btn btn-small', onclick: async () => { await api('DELETE', '/api/sql/history'); loadHistory(); } }, t('sql.clear_history')));
    }

    function saveDialog() {
      const names = findParams(editor.value);
      const name = h('input', { type: 'text', value: st.name, maxLength: 120, required: true });
      const desc = h('input', { type: 'text', value: st.description, maxLength: 2000 });
      const vis = visibilitySelect(st.visibility);
      const defs = names.map((n) => {
        const old = st.defs.find((d) => d.name === n) || {};
        const type = select(['text', 'number', 'date'].map((x) => ({ value: x, label: t('sql.ptype_' + x) })), old.type || 'text', { 'aria-label': t('common.type') });
        const def = h('input', { type: 'text', value: old.default != null ? old.default : (st.values[n] || ''), 'aria-label': t('sql.param_default') });
        return { n, type, def, row: h('div', { class: 'filter-row' }, h('code', null, ':' + n), type, def) };
      });
      const save = async (asNew) => {
        const body = { name: name.value.trim(), description: desc.value, visibility: vis.value, sql: editor.value,
          params: defs.map((d) => ({ name: d.n, type: d.type.value, default: d.def.value === '' ? null : (d.type.value === 'number' && !Number.isNaN(Number(d.def.value)) ? Number(d.def.value) : d.def.value) })) };
        const res = st.queryId && !asNew && st.canEdit ? await api('PUT', '/api/queries/' + st.queryId, body) : await api('POST', '/api/queries', body);
        const i = qRes.queries.findIndex((q) => q.id === res.query.id);
        if (i >= 0) qRes.queries[i] = res.query; else qRes.queries.push(res.query);
        openQuery(res.query);
        renderSaved();
        toast(t('common.saved'));
      };
      const actions = [{ label: t('action.cancel') }];
      if (st.queryId && st.canEdit) actions.push({ label: t('explore.save_as_new'), run: () => save(true) });
      actions.push({ label: t('action.save'), primary: true, run: () => save(false) });
      modal(t('sql.save_query'), [field(t('common.name'), name), field(t('common.description'), desc), field(t('common.visibility'), vis),
        defs.length ? h('fieldset', { class: 'group' }, h('legend', null, t('sql.params')), h('p', { class: 'hint' }, t('sql.params_hint')), defs.map((d) => d.row)) : null], actions);
    }
    function viewDialog() {
      const name = h('input', { type: 'text', maxLength: 120, required: true, value: st.name });
      const vis = visibilitySelect('private');
      modal(t('sql.save_view'), [h('p', { class: 'hint' }, t('sql.view_hint')), field(t('common.name'), name), field(t('common.visibility'), vis)], [
        { label: t('action.cancel') },
        { label: t('action.save'), primary: true, run: async () => {
          const res = await api('POST', '/api/views', { name: name.value.trim(), visibility: vis.value, sql: editor.value });
          toast(t('sql.view_created'));
          App.go('#/datasets/' + res.dataset.id);
        } }]);
    }
    async function deleteQuery(btn) {
      if (!await confirmBox(t('sql.delete_confirm', { name: st.name }), t('action.delete'), true)) return;
      busy(btn, async () => { await api('DELETE', '/api/queries/' + st.queryId); toast(t('common.deleted')); App.go('#/sql'); if (!query.query) App.route(); });
    }
    const exportBtn = (fmt) => h('button', { type: 'button', class: 'btn btn-small', onclick: (e) => busy(e.currentTarget, async () => {
      const r = await apiDownload('POST', '/api/sql/export', { sql: editor.value, params: paramValues(), format: fmt, name: st.name || 'query' }, 'query.' + fmt);
      if (r.truncated) toast(t('export.truncated'));
    }) }, fmt.toUpperCase());

    const schema = h('div', { class: 'schema' }, dsRes.datasets.length ? dsRes.datasets.map((d) => h('details', null,
      h('summary', null, h('span', { class: 'schema-name' }, d.table_name), d.kind === 'view' ? badge(t('datasets.view')) : null),
      h('ul', null, [h('li', null, h('button', { type: 'button', class: 'link-btn', onclick: () => insert(quoteIdent(d.table_name)) }, t('sql.insert_table')))]
        .concat(d.columns.map((c) => h('li', null, h('button', { type: 'button', class: 'link-btn mono', onclick: () => insert(quoteIdent(c.name)) }, c.name), ' ', h('span', { class: 'muted' }, t('type.' + c.type)))))))) : h('p', { class: 'muted' }, t('datasets.empty_title')));

    const runBtn = h('button', { type: 'button', class: 'btn btn-primary', id: 'sql-run', onclick: (e) => busy(e.currentTarget, () => exec()) }, t('sql.run'));
    editor.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runBtn.click(); }
    });
    put(view, pageHeader(t('nav.sql'), titleEl),
      h('div', { class: 'sql-layout' },
        h('aside', { class: 'card sql-side' },
          h('h2', null, t('sql.schema')), schema,
          h('h2', null, t('sql.saved')), sideSaved,
          h('h2', null, t('sql.history')), sideHistory,
          h('details', { class: 'sandbox-note' }, h('summary', null, t('sql.sandbox_title')), h('p', null, t('sql.sandbox_text')))),
        h('div', { class: 'sql-main' },
          h('div', { class: 'card' }, editor, paramsBox,
            h('div', { class: 'form-actions' }, runBtn,
              h('button', { type: 'button', class: 'btn', id: 'sql-explain', onclick: (e) => busy(e.currentTarget, explain) }, t('sql.explain')),
              h('button', { type: 'button', class: 'btn', id: 'sql-save', onclick: saveDialog }, t('sql.save_query')),
              h('button', { type: 'button', class: 'btn', id: 'sql-view', onclick: viewDialog }, t('sql.save_view')),
              h('button', { type: 'button', class: 'btn', id: 'sql-chart', onclick: () => {
                sessionStorage.setItem('insightdesk.explore.sql', JSON.stringify({ sql: editor.value, params: paramValues() }));
                App.go('#/explore?sql=1');
              } }, t('sql.to_chart')),
              h('button', { type: 'button', class: 'btn btn-danger', id: 'sql-delete', onclick: (e) => { if (st.queryId && st.canEdit) deleteQuery(e.currentTarget); else toast(t('sql.nothing_to_delete')); } }, t('action.delete')),
              h('span', { class: 'spacer' }), h('span', { class: 'muted' }, t('export.label')), exportBtn('csv'), exportBtn('xlsx'), exportBtn('json')),
            h('p', { class: 'hint' }, t('sql.shortcut'))),
          msg, resultBox)));
    renderSaved();
    loadHistory();
    if (query.query) {
      const q = qRes.queries.find((x) => String(x.id) === String(query.query));
      if (q) openQuery(q);
    } else if (query.table) {
      editor.value = 'SELECT *\nFROM ' + quoteIdent(query.table) + '\nLIMIT 100';
    }
    return () => { alive = false; };
  };
})();

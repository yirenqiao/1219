'use strict';
/* 导入向导：选择文件 → 预览（改列名 / 类型 / 解析选项）→ 导入 → 结果与错误行报告。 */

(() => {
  const ENCODINGS = ['utf-8', 'gbk', 'shift_jis', 'euc-jp', 'big5', 'euc-kr', 'utf-16', 'latin-1'];
  const DELIMS = [[',', 'comma'], ['\t', 'tab'], [';', 'semicolon'], ['|', 'pipe']];

  function upload(file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/uploads?filename=' + encodeURIComponent(file.name));
      const hd = apiHeaders(false);
      Object.keys(hd).forEach((k) => xhr.setRequestHeader(k, hd[k]));
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.onerror = () => reject(new Error(t('error.network')));
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch { data = null; }
        if (xhr.status >= 200 && xhr.status < 300 && data) resolve(data);
        else reject(Object.assign(new Error((data && data.error) || t('error.request', { status: xhr.status })), { status: xhr.status }));
      };
      xhr.send(file);
    });
  }

  Views.import = async (view, _args, query) => {
    if (!canEdit()) { put(view, h('div', { class: 'card' }, t('error.forbidden'))); return undefined; }
    const { datasets } = await api('GET', '/api/datasets');
    const targets = datasets.filter((d) => d.can_edit && d.kind === 'table');
    const preset = targets.find((d) => String(d.id) === String(query.dataset));
    const state = { upload: null, preview: null, options: {}, mode: preset ? 'append' : 'create', target: preset ? preset.id : null };
    let alive = true;
    put(view, h('p', { class: 'crumbs' }, h('a', { href: '#/datasets' }, t('nav.datasets'))), pageHeader(t('import.title')));
    const body = h('div');
    put(view, body);

    function pick() {
      clear(body);
      const input = h('input', { type: 'file', id: 'import-file', accept: '.csv,.tsv,.tab,.txt,.json,.jsonl,.ndjson,.xlsx,.xlsm' });
      const bar = h('div', { class: 'progress hidden', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' }, h('span'));
      const msg = h('p', { class: 'form-error', role: 'alert' });
      const start = async (file) => {
        if (!file) return;
        msg.textContent = '';
        if (file.size > session.limits.max_upload_mb * 1024 * 1024) { msg.textContent = t('import.too_large', { max: fmtNum(session.limits.max_upload_mb) }); return; }
        if (file.size === 0) { msg.textContent = t('import.empty_file'); return; }
        bar.classList.remove('hidden');
        input.disabled = true;
        try {
          state.upload = await upload(file, (p) => { bar.firstChild.style.width = Math.round(p * 100) + '%'; bar.setAttribute('aria-valuenow', String(Math.round(p * 100))); });
          state.options = {};
          await loadPreview();
        } catch (err) { msg.textContent = err.message; bar.classList.add('hidden'); input.disabled = false; input.value = ''; }
      };
      input.addEventListener('change', () => start(input.files[0]));
      const zone = h('div', { class: 'card dropzone' },
        h('h2', null, t('import.choose')), h('p', { class: 'muted' }, t('import.formats', { max: fmtNum(session.limits.max_upload_mb) })),
        h('label', { class: 'btn btn-primary', for: 'import-file' }, t('import.browse')), input, bar, msg);
      zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('drag'); });
      zone.addEventListener('dragleave', () => zone.classList.remove('drag'));
      zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('drag'); start(e.dataTransfer.files[0]); });
      put(body, zone);
    }

    async function loadPreview() {
      const p = await api('POST', `/api/uploads/${state.upload.upload_id}/preview`, { options: state.options });
      if (!alive) return;
      state.preview = p;
      showPreview();
    }

    function optionControls(p) {
      const out = [];
      const reload = async (key, value) => {
        if (value === '') delete state.options[key]; else state.options[key] = value;
        try { await loadPreview(); } catch (err) { report(err); }
      };
      const headerSel = select([{ value: 'true', label: t('import.header_yes') }, { value: 'false', label: t('import.header_no') }], String(p.options.header));
      headerSel.addEventListener('change', () => reload('header', headerSel.value === 'true'));
      if (p.format === 'csv') {
        const enc = select(ENCODINGS.map((e) => ({ value: e, label: e })), p.options.encoding);
        enc.addEventListener('change', () => reload('encoding', enc.value));
        const del = select(DELIMS.map(([v, k]) => ({ value: v, label: t('import.delim_' + k) })), p.options.delimiter);
        del.addEventListener('change', () => reload('delimiter', del.value));
        out.push(field(t('import.encoding'), enc), field(t('import.delimiter'), del), field(t('import.header'), headerSel));
      } else if (p.format === 'xlsx') {
        const sheet = select((p.sheets || []).map((s) => ({ value: s, label: s })), p.options.sheet);
        sheet.addEventListener('change', () => reload('sheet', sheet.value));
        out.push(field(t('import.sheet'), sheet), field(t('import.header'), headerSel));
      } else {
        out.push(h('p', { class: 'muted' }, t('import.json_mode_' + (p.options.json_mode || 'array'))));
      }
      return out;
    }

    function showPreview() {
      const p = state.preview;
      clear(body);
      const stem = p.filename.replace(/\.[^.]+$/, '') || 'dataset';
      const name = h('input', { type: 'text', value: stem, maxLength: 120, required: true });
      const vis = visibilitySelect('private');
      const modeSel = select([{ value: 'create', label: t('import.mode_create') }].concat(targets.length ? [{ value: 'append', label: t('import.mode_append') }, { value: 'replace', label: t('import.mode_replace') }] : []), state.mode);
      const targetSel = select(targets.map((d) => ({ value: d.id, label: `${d.name} (${d.table_name})` })), state.target);
      const newBox = h('div', { class: 'row' }, field(t('import.dataset_name'), name), field(t('common.visibility'), vis));
      const oldBox = h('div', { class: 'row' }, field(t('import.target'), targetSel));
      const modeHint = h('p', { class: 'hint' });
      const syncMode = () => {
        state.mode = modeSel.value;
        newBox.classList.toggle('hidden', state.mode !== 'create');
        oldBox.classList.toggle('hidden', state.mode === 'create');
        modeHint.textContent = t('import.hint_' + state.mode);
      };
      modeSel.addEventListener('change', syncMode);
      const colRows = p.columns.map((c) => {
        const inc = h('input', { type: 'checkbox', checked: true, 'aria-label': t('import.include') });
        const nm = h('input', { type: 'text', value: c.name, maxLength: 100, 'aria-label': t('import.col_name') });
        const ty = select(DatasetTypes.map((x) => ({ value: x, label: t('type.' + x) })), c.type, { 'aria-label': t('common.type') });
        c._inc = inc; c._name = nm; c._type = ty;
        return h('tr', null, h('td', null, inc), h('td', { class: 'muted' }, c.source_name || '–'), h('td', null, nm), h('td', null, ty),
          h('td', { class: 'samples' }, c.samples.join(' · ')));
      });
      const go = h('button', { type: 'submit', class: 'btn btn-primary' }, t('import.start'));
      const form = h('form', { onsubmit: (e) => { e.preventDefault(); busy(go, async () => {
        const spec = { mode: state.mode, options: p.options,
          columns: p.columns.map((c) => ({ index: c.index, name: c._name.value, type: c._type.value, include: c._inc.checked, date_order: c.date_order })) };
        if (state.mode === 'create') { spec.name = name.value.trim(); spec.visibility = vis.value; } else spec.dataset_id = Number(targetSel.value);
        if (state.mode === 'replace' && !await confirmBox(t('import.replace_confirm'), t('import.mode_replace'), true)) return;
        const res = await api('POST', `/api/uploads/${state.upload.upload_id}/commit`, spec);
        running(res.job);
      }); } },
      h('div', { class: 'card' }, h('h2', null, t('import.step_options')),
        h('p', { class: 'muted' }, t('import.file_info', { name: p.filename, size: fmtBytes(p.size), format: p.format.toUpperCase() })),
        h('div', { class: 'row' }, optionControls(p))),
      h('div', { class: 'card' }, h('h2', null, t('import.step_target')), h('div', { class: 'row' }, field(t('import.mode'), modeSel)), modeHint, newBox, oldBox),
      h('div', { class: 'card' }, h('h2', null, t('import.step_columns')), h('p', { class: 'muted' }, t('import.columns_hint', { n: fmtNum(p.sampled_rows) })),
        h('div', { class: 'table-wrap tall' }, h('table', { class: 'data import-cols' },
          h('thead', null, h('tr', null, ['import.include', 'import.source_col', 'import.col_name', 'common.type', 'import.samples'].map((k) => h('th', { scope: 'col' }, t(k))))),
          h('tbody', null, colRows)))),
      h('div', { class: 'card' }, h('h2', null, t('import.step_preview')),
        dataTable(p.columns.map((c) => ({ label: c.name, type: 'text' })), p.rows)),
      h('div', { class: 'form-actions' }, go, h('button', { type: 'button', class: 'btn', onclick: async () => {
        try { await api('DELETE', '/api/uploads/' + state.upload.upload_id); } catch { /* 过期文件会被自动清理 */ }
        pick();
      } }, t('import.other_file'))));
      put(body, form);
      syncMode();
    }

    async function running(job) {
      clear(body);
      const bar = h('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' }, h('span'));
      const count = h('p', { class: 'muted', role: 'status' });
      put(body, h('div', { class: 'card' }, h('h2', null, t('import.running')), bar, count));
      try {
        const res = await pollJob(job, (j) => {
          bar.firstChild.style.width = Math.max(3, Math.round(j.progress * 100)) + '%';
          count.textContent = t('import.rows_done', { n: fmtNum(j.rows) });
        });
        if (alive) done(res);
      } catch (err) {
        if (!alive) return;
        put(clear(body), h('div', { class: 'card error-card', role: 'alert' }, h('h2', null, t('import.failed')), h('p', null, err.message),
          h('button', { type: 'button', class: 'btn', onclick: showPreview }, t('import.back'))));
      }
    }

    function done(res) {
      clear(body);
      const e = res.errors;
      const problems = e.total + e.short_rows + e.long_rows;
      const card = h('div', { class: 'card' }, h('h2', null, t('import.done')),
        h('p', null, t('import.done_summary', { rows: fmtNum(res.rows), name: res.name, total: fmtNum(res.row_count) })),
        h('p', null, h('a', { class: 'btn btn-primary', href: '#/datasets/' + res.dataset_id }, t('import.open_dataset')), ' ',
          h('a', { class: 'btn', href: '#/explore?dataset=' + res.dataset_id }, t('nav.explore'))));
      put(body, card);
      (res.warnings || []).forEach((w) => put(card, h('p', { class: 'notice' }, t('import.warn_' + w.code, { names: (w.names || []).join(', ') }))));
      if (problems) {
        const rows = e.samples.map((s) => [s.line, s.column || '', s.kind === 'bad_value' ? s.value : '',
          s.kind === 'bad_value' ? t('import.err_bad_value', { type: t('type.' + s.type) }) : t('import.err_' + s.kind, { got: s.got, expected: s.expected })]);
        put(body, h('div', { class: 'card' }, h('h2', null, t('import.errors_title')),
          h('p', null, t('import.errors_summary', { cells: fmtNum(e.total), short: fmtNum(e.short_rows), long: fmtNum(e.long_rows) })),
          Object.keys(e.by_column).length ? h('p', { class: 'muted' }, t('import.errors_by_column') + ' ' + Object.entries(e.by_column).map(([k, v]) => `${k} (${fmtNum(v)})`).join(', ')) : null,
          dataTable([{ label: t('import.err_line'), type: 'integer' }, { label: t('import.col_name') }, { label: t('import.err_value') }, { label: t('import.err_problem') }], rows),
          problems > e.samples.length ? h('p', { class: 'note' }, t('import.errors_more', { n: fmtNum(e.samples.length) })) : null));
      } else {
        put(card, h('p', { class: 'ok' }, t('import.no_errors')));
      }
    }

    pick();
    return () => { alive = false; };
  };
})();

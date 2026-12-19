'use strict';
/* 探索器：不写代码地选维度、度量、筛选、分组与图表类型，实时预览并保存为图表。 */

(() => {
  const TYPES = ['bar', 'line', 'area', 'pie', 'donut', 'scatter', 'histogram', 'heatmap', 'kpi', 'table', 'pivot'];
  const AGGS = ['count', 'count_distinct', 'sum', 'avg', 'min', 'max', 'median', 'p25', 'p75', 'p90', 'p95', 'p99', 'stddev'];
  const BUCKETS = ['day', 'week', 'month', 'quarter', 'year'];
  const UNITS = ['day', 'week', 'month', 'quarter', 'year'];
  const NUMERIC = ['integer', 'real', 'boolean'];
  const OPS = {
    number: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'is_null', 'not_null'],
    text: ['eq', 'ne', 'contains', 'not_contains', 'starts_with', 'ends_with', 'in', 'is_null', 'not_null'],
    date: ['relative', 'eq', 'gte', 'lte', 'between', 'is_null', 'not_null'],
    boolean: ['is_true', 'is_false', 'is_null', 'not_null'],
  };
  const NO_VALUE = ['is_null', 'not_null', 'is_true', 'is_false'];
  const kindOf = (type) => (type === 'boolean' ? 'boolean' : NUMERIC.includes(type) ? 'number' : (type === 'date' || type === 'datetime') ? 'date' : 'text');

  Views.explore = async (view, _args, query) => {
    const [dsRes, qRes, cRes] = await Promise.all([api('GET', '/api/datasets'), api('GET', '/api/queries'), api('GET', '/api/charts')]);
    const st = {
      chartId: null, name: '', visibility: 'private', canEdit: true,
      source: null, columns: [], type: 'bar',
      dims: [], measures: [{ agg: 'count', column: '' }], filters: [],
      sortBy: '', sortDir: 'desc', limit: '', topN: '', topOther: true,
      stacked: false, horizontal: false, x: '', y: '', color: '', column: '', bins: '',
      compare: false, cmpDate: '', cmpMode: 'last', cmpN: 30, cmpUnit: 'day', cmpAnchor: 'latest', format: '',
    };
    let alive = true;
    let runSeq = 0;
    let adhoc = null;
    if (query.sql) { try { adhoc = JSON.parse(sessionStorage.getItem('insightdesk.explore.sql') || 'null'); } catch { adhoc = null; } }

    const sourceKey = (s) => (s ? (s.type === 'sql' ? 'sql' : s.type + ':' + s.id) : '');
    function col(name) { return st.columns.find((c) => c.name === name); }
    const colsOf = (kinds) => st.columns.filter((c) => !kinds || kinds.includes(kindOf(c.type)));
    const colOptions = (kinds, blank) => (blank ? [{ value: '', label: blank }] : []).concat(colsOf(kinds).map((c) => ({ value: c.name, label: c.name })));

    async function setSource(src) {
      st.source = src;
      st.columns = [];
      if (!src) return;
      if (src.type === 'dataset') {
        const d = dsRes.datasets.find((x) => x.id === src.id);
        st.columns = d ? d.columns : [];
      } else {
        st.columns = (await api('POST', '/api/explore/columns', { source: src })).columns;
      }
    }

    function loadSpec(spec) {
      const q = spec.query || {}; const c = spec.chart || {};
      st.type = TYPES.includes(c.type) ? c.type : 'bar';
      st.dims = (q.dimensions || []).map((d) => (typeof d === 'string' ? { column: d, bucket: '' } : { column: d.column, bucket: d.bucket || '' }));
      st.measures = (q.measures || []).map((m) => ({ agg: m.agg, column: m.column || '' }));
      st.filters = (q.filters || []).map((f) => {
        const out = { column: f.column, op: f.op, value: '', value2: '', mode: 'last', n: 7, unit: 'day' };
        if (f.op === 'relative' && f.value) Object.assign(out, { mode: f.value.mode || 'last', n: f.value.n || 1, unit: f.value.unit || 'day' });
        else if (f.op === 'between' && Array.isArray(f.value)) { out.value = f.value[0] == null ? '' : f.value[0]; out.value2 = f.value[1] == null ? '' : f.value[1]; }
        else if (Array.isArray(f.value)) out.value = f.value.join(', ');
        else if (f.value != null) out.value = f.value;
        return out;
      });
      st.sortBy = q.sort ? q.sort.by : ''; st.sortDir = q.sort ? q.sort.dir || 'asc' : 'desc';
      st.limit = q.limit || ''; st.topN = q.top_n ? q.top_n.n : ''; st.topOther = q.top_n ? !!q.top_n.other : true;
      st.stacked = !!c.stacked; st.horizontal = !!c.horizontal;
      st.x = c.x || ''; st.y = c.y || ''; st.color = c.color || ''; st.column = c.column || ''; st.bins = c.bins || '';
      st.format = c.format || '';
      st.compare = !!c.compare;
      if (c.compare) Object.assign(st, { cmpDate: c.compare.date_column || '', cmpMode: c.compare.mode || 'last', cmpN: c.compare.n || 30, cmpUnit: c.compare.unit || 'day', cmpAnchor: c.compare.anchor || 'today' });
    }

    function filterValue(f) {
      const c = col(f.column);
      const kind = c ? kindOf(c.type) : 'text';
      const conv = (v) => (kind === 'number' && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : v);
      if (NO_VALUE.includes(f.op)) return undefined;
      if (f.op === 'relative') return { mode: f.mode, n: Math.max(1, parseInt(f.n, 10) || 1), unit: f.unit };
      if (f.op === 'between') return [f.value === '' ? null : conv(f.value), f.value2 === '' ? null : conv(f.value2)];
      if (f.op === 'in') return String(f.value).split(',').map((s) => s.trim()).filter((s) => s !== '');
      return conv(f.value);
    }
    function toSpec() {
      const q = { filters: st.filters.filter((f) => f.column && (NO_VALUE.includes(f.op) || f.op === 'relative' || f.op === 'between' || String(f.value) !== ''))
        .map((f) => { const o = { column: f.column, op: f.op }; const v = filterValue(f); if (v !== undefined) o.value = v; return o; }) };
      const chart = { type: st.type };
      if (st.type === 'scatter') Object.assign(chart, { x: st.x, y: st.y, color: st.color || undefined });
      else if (st.type === 'histogram') Object.assign(chart, { column: st.column, bins: parseInt(st.bins, 10) || undefined });
      else {
        q.measures = st.measures.filter((m) => m.agg === 'count' || m.column).map((m) => ({ agg: m.agg, column: m.column || undefined }));
        if (st.type === 'kpi') {
          q.measures = q.measures.slice(0, 1);
          if (st.format) chart.format = st.format;
          if (st.compare && st.cmpDate) chart.compare = { date_column: st.cmpDate, mode: st.cmpMode, n: Math.max(1, parseInt(st.cmpN, 10) || 1), unit: st.cmpUnit, anchor: st.cmpAnchor };
        } else {
          q.dimensions = st.dims.filter((d) => d.column).map((d) => (d.bucket ? { column: d.column, bucket: d.bucket } : { column: d.column }));
          if (st.sortBy) q.sort = { by: st.sortBy, dir: st.sortDir };
          if (parseInt(st.limit, 10) > 0) q.limit = parseInt(st.limit, 10);
          if (parseInt(st.topN, 10) > 0 && q.dimensions.length) q.top_n = { n: parseInt(st.topN, 10), other: st.topOther };
          if (st.type === 'bar') { chart.stacked = st.stacked; chart.horizontal = st.horizontal; }
          if (st.type === 'area') chart.stacked = st.stacked;
        }
      }
      return { source: st.source, query: q, chart };
    }

    // ---------- 布局 ----------
    const panel = h('div', { class: 'explore-panel card' });
    const result = h('div', { class: 'explore-result' });
    const chartBox = h('div', { class: 'card result-card' });
    const sqlBox = h('details', { class: 'card sql-details hidden' }, h('summary', null, t('explore.generated_sql')), h('pre', { class: 'code' }));
    put(result, chartBox, sqlBox);
    put(view, pageHeader(t('nav.explore')), h('div', { class: 'explore' }, panel, result));

    const run = debounce(async () => {
      if (!alive) return;
      const seq = ++runSeq;
      if (!st.source) { put(clear(chartBox), h('p', { class: 'empty' }, t('explore.pick_source'))); return; }
      const spec = toSpec();
      const width = Math.max(280, Math.min(1400, chartBox.clientWidth - 32));
      chartBox.classList.add('is-loading');
      try {
        const res = await api('POST', '/api/explore', { spec, width, height: st.type === 'kpi' ? 200 : 380 });
        if (seq !== runSeq || !alive) return;
        clear(chartBox);
        const exp = (fmt) => h('button', { type: 'button', class: 'btn btn-small', onclick: (e) => busy(e.currentTarget, () => apiDownload('POST', '/api/explore/export', { spec: toSpec(), format: fmt, name: st.name || 'chart' }, 'chart.' + fmt)) }, fmt.toUpperCase());
        put(chartBox, Charts.panel(res, { title: st.name, tools: [exp('csv'), exp('xlsx')] }));
        sqlBox.classList.toggle('hidden', !res.sql);
        sqlBox.querySelector('pre').textContent = res.sql || '';
      } catch (err) {
        if (seq !== runSeq || !alive || err.sessionExpired) return;
        put(clear(chartBox), h('p', { class: 'form-error', role: 'alert' }, err.message));
        sqlBox.classList.add('hidden');
      } finally { if (seq === runSeq) chartBox.classList.remove('is-loading'); }
    }, 300);

    function bind(el, obj, key, structural) {
      const ev = el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(ev, () => { obj[key] = el.type === 'checkbox' ? el.checked : el.value; if (structural) draw(); run(); });
      return el;
    }
    const sel = (options, obj, key, structural, label) => bind(select(options, obj[key], label ? { 'aria-label': label } : null), obj, key, structural);
    const inp = (obj, key, props) => bind(h('input', Object.assign({ value: obj[key] == null ? '' : obj[key] }, props)), obj, key);
    const chk = (obj, key, label, structural) => h('label', { class: 'check' }, bind(h('input', { type: 'checkbox', checked: !!obj[key] }), obj, key, structural), ' ', label);
    const removeBtn = (list, i) => h('button', { type: 'button', class: 'icon-btn', 'aria-label': t('action.remove'), onclick: () => { list.splice(i, 1); draw(); run(); } }, '×');
    const section = (title, ...nodes) => h('fieldset', { class: 'group' }, h('legend', null, title), nodes);

    function filterRow(f, i) {
      const c = col(f.column);
      const kind = c ? kindOf(c.type) : 'text';
      if (!OPS[kind].includes(f.op)) f.op = OPS[kind][0];
      const row = h('div', { class: 'filter-row flt-row' },
        sel(colOptions(null), f, 'column', true, t('explore.column')),
        sel(OPS[kind].map((o) => ({ value: o, label: t('op.' + o) })), f, 'op', true, t('explore.operator')));
      const itype = kind === 'number' ? 'number' : kind === 'date' ? 'date' : 'text';
      if (f.op === 'relative') {
        put(row, sel(['last', 'this', 'previous'].map((m) => ({ value: m, label: t('relmode.' + m) })), f, 'mode', true, t('explore.rel_mode')));
        if (f.mode !== 'this') put(row, inp(f, 'n', { type: 'number', min: 1, max: 10000, class: 'narrow', 'aria-label': t('explore.rel_n') }));
        put(row, sel(UNITS.map((u) => ({ value: u, label: t('unit.' + u) })), f, 'unit', false, t('explore.rel_unit')));
      } else if (f.op === 'between') {
        put(row, inp(f, 'value', { type: itype, step: 'any', 'aria-label': t('explore.value_from') }), inp(f, 'value2', { type: itype, step: 'any', 'aria-label': t('explore.value_to') }));
      } else if (!NO_VALUE.includes(f.op)) {
        put(row, inp(f, 'value', { type: f.op === 'in' ? 'text' : itype, step: 'any', placeholder: f.op === 'in' ? t('explore.in_hint') : '', 'aria-label': t('explore.value') }));
      }
      put(row, removeBtn(st.filters, i));
      return row;
    }

    function draw() {
      clear(panel);
      // 数据源
      const srcSel = h('select', { 'aria-label': t('explore.source'), id: 'explore-source' },
        h('option', { value: '' }, t('explore.pick_source')),
        adhoc ? h('option', { value: 'sql' }, t('explore.adhoc_sql')) : null,
        h('optgroup', { label: t('nav.datasets') }, dsRes.datasets.map((d) => h('option', { value: 'dataset:' + d.id }, d.name))),
        qRes.queries.length ? h('optgroup', { label: t('sql.saved') }, qRes.queries.map((q) => h('option', { value: 'query:' + q.id }, q.name))) : null);
      srcSel.value = sourceKey(st.source);
      srcSel.addEventListener('change', async () => {
        const v = srcSel.value;
        try {
          await setSource(!v ? null : v === 'sql' ? { type: 'sql', sql: adhoc.sql, params: adhoc.params } : { type: v.split(':')[0], id: Number(v.split(':')[1]) });
        } catch (err) { report(err); }
        st.dims = []; st.measures = [{ agg: 'count', column: '' }]; st.filters = []; st.x = ''; st.y = ''; st.color = ''; st.column = ''; st.cmpDate = ''; st.sortBy = '';
        draw(); run();
      });
      put(panel, section(t('explore.source'), srcSel));
      const typeSel = sel(TYPES.map((x) => ({ value: x, label: t('charttype.' + x) })), st, 'type', true, t('explore.chart_type'));
      typeSel.id = 'chart-type';
      put(panel, section(t('explore.chart_type'), typeSel));
      if (!st.source) return;
      const numCols = colOptions(['number', 'boolean']);
      if (st.type === 'scatter') {
        put(panel, section(t('explore.axes'),
          field(t('explore.x'), Object.assign(sel(colOptions(['number', 'boolean', 'date'], t('explore.choose')), st, 'x'), { id: 'sc-x' })),
          field(t('explore.y'), Object.assign(sel([{ value: '', label: t('explore.choose') }].concat(numCols), st, 'y'), { id: 'sc-y' })),
          field(t('explore.color'), Object.assign(sel(colOptions(null, t('explore.none')), st, 'color'), { id: 'sc-color' }))));
      } else if (st.type === 'histogram') {
        put(panel, section(t('explore.histogram'),
          field(t('explore.column'), Object.assign(sel([{ value: '', label: t('explore.choose') }].concat(numCols), st, 'column'), { id: 'hist-col' })),
          field(t('explore.bins'), inp(st, 'bins', { type: 'number', min: 1, max: 200, placeholder: t('explore.auto') }))));
      } else {
        if (st.type !== 'kpi') {
          const dimRows = st.dims.map((d, i) => {
            const c = col(d.column);
            const isDate = c && kindOf(c.type) === 'date';
            if (!isDate) d.bucket = '';
            return h('div', { class: 'filter-row dim-row' }, sel(colOptions(null, t('explore.choose')), d, 'column', true, t('explore.dimension')),
              isDate ? sel([{ value: '', label: t('explore.no_bucket') }].concat(BUCKETS.map((b) => ({ value: b, label: t('bucket.' + b) }))), d, 'bucket', false, t('explore.bucket')) : null,
              removeBtn(st.dims, i));
          });
          put(panel, section(t('explore.dimensions'), dimRows,
            st.dims.length < 2 ? h('button', { type: 'button', class: 'btn btn-small', id: 'add-dim', onclick: () => { st.dims.push({ column: '', bucket: '' }); draw(); } }, t('explore.add_dimension')) : null));
        }
        const maxMeasures = st.type === 'kpi' || st.type === 'pie' || st.type === 'donut' || st.type === 'heatmap' || st.type === 'pivot' ? 1 : 6;
        if (st.measures.length > maxMeasures) st.measures.length = maxMeasures;
        if (!st.measures.length) st.measures.push({ agg: 'count', column: '' });
        const mRows = st.measures.map((m, i) => {
          const needsNum = !['count', 'count_distinct', 'min', 'max'].includes(m.agg);
          return h('div', { class: 'filter-row measure-row' }, sel(AGGS.map((a) => ({ value: a, label: t('agg.' + a) })), m, 'agg', true, t('explore.aggregate')),
            sel((m.agg === 'count' ? [{ value: '', label: t('explore.all_rows') }] : [{ value: '', label: t('explore.choose') }]).concat(needsNum ? numCols : colOptions(null)), m, 'column', false, t('explore.column')),
            st.measures.length > 1 ? removeBtn(st.measures, i) : null);
        });
        put(panel, section(t('explore.measures'), mRows,
          st.measures.length < maxMeasures && st.dims.length < 2 ? h('button', { type: 'button', class: 'btn btn-small', id: 'add-measure', onclick: () => { st.measures.push({ agg: 'sum', column: '' }); draw(); } }, t('explore.add_measure')) : null));
        if (st.type === 'kpi') {
          const dateCols = colOptions(['date'], t('explore.choose'));
          put(panel, section(t('explore.compare'), chk(st, 'compare', t('explore.compare_enable'), true),
            st.compare ? [field(t('explore.date_column'), sel(dateCols, st, 'cmpDate')),
              h('div', { class: 'filter-row' }, sel(['last', 'this'].map((m) => ({ value: m, label: t('relmode.' + m) })), st, 'cmpMode', true, t('explore.rel_mode')),
                st.cmpMode === 'last' ? inp(st, 'cmpN', { type: 'number', min: 1, max: 10000, class: 'narrow', 'aria-label': t('explore.rel_n') }) : null,
                sel(UNITS.map((u) => ({ value: u, label: t('unit.' + u) })), st, 'cmpUnit', false, t('explore.rel_unit'))),
              field(t('explore.anchor'), sel([{ value: 'latest', label: t('explore.anchor_latest') }, { value: 'today', label: t('explore.anchor_today') }], st, 'cmpAnchor'))] : null,
            field(t('explore.number_format'), sel([{ value: '', label: t('explore.format_number') }, { value: 'percent', label: t('explore.format_percent') }], st, 'format'))));
        } else {
          const sortOpts = [{ value: '', label: t('explore.sort_default') }]
            .concat(st.dims.map((d, i) => ({ value: 'dim:' + i, label: d.column || t('explore.dimension') + ' ' + (i + 1) })))
            .concat(st.measures.map((m, i) => ({ value: 'measure:' + i, label: t('agg.' + m.agg) + (m.column ? ' · ' + m.column : '') })));
          if (!sortOpts.some((o) => o.value === st.sortBy)) st.sortBy = '';
          put(panel, section(t('explore.options'),
            h('div', { class: 'filter-row' }, sel(sortOpts, st, 'sortBy', false, t('explore.sort')), sel([{ value: 'desc', label: t('explore.desc') }, { value: 'asc', label: t('explore.asc') }], st, 'sortDir', false, t('explore.sort_dir'))),
            h('div', { class: 'filter-row' }, field(t('explore.top_n'), inp(st, 'topN', { type: 'number', min: 1, max: 1000, class: 'narrow' })), chk(st, 'topOther', t('explore.top_other'))),
            field(t('explore.limit'), inp(st, 'limit', { type: 'number', min: 1, max: 10000, class: 'narrow', placeholder: '2000' })),
            st.type === 'bar' || st.type === 'area' ? chk(st, 'stacked', t('explore.stacked')) : null,
            st.type === 'bar' ? chk(st, 'horizontal', t('explore.horizontal')) : null));
        }
      }
      put(panel, section(t('explore.filters'), st.filters.map(filterRow),
        h('button', { type: 'button', class: 'btn btn-small', id: 'add-filter', onclick: () => { st.filters.push({ column: st.columns[0] ? st.columns[0].name : '', op: '', value: '', value2: '', mode: 'last', n: 7, unit: 'day' }); draw(); } }, t('explore.add_filter'))));
      if (canEdit()) {
        const nameIn = h('input', { type: 'text', value: st.name, maxLength: 120, placeholder: t('explore.chart_name'), 'aria-label': t('explore.chart_name'), id: 'chart-name' });
        nameIn.addEventListener('input', () => { st.name = nameIn.value; });
        const visSel = visibilitySelect(st.visibility);
        visSel.addEventListener('change', () => { st.visibility = visSel.value; });
        const save = async (asNew) => {
          if (!st.name.trim()) throw new Error(t('explore.name_required'));
          const body = { name: st.name.trim(), visibility: st.visibility, spec: toSpec() };
          const res = st.chartId && !asNew ? await api('PUT', '/api/charts/' + st.chartId, body) : await api('POST', '/api/charts', body);
          st.chartId = res.chart.id; st.canEdit = true;
          // 让“已保存的图表”下拉框立刻反映这次保存
          const known = cRes.charts.find((c) => c.id === res.chart.id);
          if (known) known.name = res.chart.name; else cRes.charts.push({ id: res.chart.id, name: res.chart.name });
          toast(t('explore.saved'));
          history.replaceState(null, '', '#/explore?chart=' + st.chartId);
          draw();
        };
        put(panel, section(t('explore.save'), nameIn, field(t('common.visibility'), visSel),
          h('div', { class: 'form-actions' },
            st.chartId && st.canEdit ? h('button', { type: 'button', class: 'btn btn-primary', id: 'save-chart', onclick: (e) => busy(e.currentTarget, () => save(false)) }, t('action.save')) : null,
            h('button', { type: 'button', class: st.chartId && st.canEdit ? 'btn' : 'btn btn-primary', id: st.chartId && st.canEdit ? 'save-chart-new' : 'save-chart', onclick: (e) => busy(e.currentTarget, () => save(true)) }, t(st.chartId ? 'explore.save_as_new' : 'explore.save_chart')),
            st.chartId && st.canEdit ? h('button', { type: 'button', class: 'btn btn-danger', onclick: async (e) => {
              if (!await confirmBox(t('explore.delete_confirm'), t('action.delete'), true)) return;
              busy(e.currentTarget, async () => { await api('DELETE', '/api/charts/' + st.chartId); toast(t('common.deleted')); App.go('#/explore'); });
            } }, t('action.delete')) : null)));
      }
      if (cRes.charts.length) {
        const open = select([{ value: '', label: t('explore.open_saved') }].concat(cRes.charts.map((c) => ({ value: c.id, label: c.name }))), st.chartId || '', { 'aria-label': t('explore.open_saved') });
        open.addEventListener('change', () => { if (open.value) App.go('#/explore?chart=' + open.value); });
        put(panel, section(t('explore.saved_charts'), open));
      }
    }

    // ---------- 初始状态 ----------
    try {
      if (query.chart) {
        const { chart } = await api('GET', '/api/charts/' + encodeURIComponent(query.chart));
        st.chartId = chart.id; st.name = chart.name; st.visibility = chart.visibility; st.canEdit = chart.can_edit;
        await setSource(chart.spec.source);
        loadSpec(chart.spec);
      } else if (query.sql && adhoc) {
        await setSource({ type: 'sql', sql: adhoc.sql, params: adhoc.params });
        st.type = 'table';
        st.dims = st.columns.slice(0, 1).map((c) => ({ column: c.name, bucket: '' }));
      } else if (query.query) {
        await setSource({ type: 'query', id: Number(query.query) });
      } else if (query.dataset) {
        await setSource({ type: 'dataset', id: Number(query.dataset) });
      }
    } catch (err) { report(err); }
    draw();
    run();
    const onResize = debounce(run, 400);
    window.addEventListener('resize', onResize);
    return () => { alive = false; window.removeEventListener('resize', onResize); };
  };
})();
